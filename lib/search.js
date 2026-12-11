import pg from 'pg';
import { getIndexStatus } from './index-releases.js';
import { evidenceFreshness } from './freshness.js';
import { linkedProvisions, prioritizeLinkedEvidence } from './evidence-links.js';
import { embed, EMBEDDING_MODEL } from './embedding.js';

let pool;
export function database() {
  if (!process.env.DATABASE_URL) throw new Error('Database is not configured');
  if (!pool) {
    pool = new pg.Pool({
      connectionString: process.env.DATABASE_URL,
      max: 2,
      connectionTimeoutMillis: 3000,
      statement_timeout: 5000,
    });
    pool.on('error', logPoolError);
  }
  return pool;
}

function logPoolError() {
  console.error('Index idle database connection failed');
}

export function parseSearch(requestUrl) {
  const params = new URL(requestUrl, 'http://localhost').searchParams;
  const query = params.get('query')?.trim();
  const jurisdiction = params.get('jurisdiction')?.trim().toUpperCase() || 'EU';
  const mode = params.get('mode') || 'lexical';
  const limit = Number(params.get('limit') ?? 5);
  const asOf = params.get('asOf') ?? null;
  const version = params.get('version') ?? null;
  const fallback = params.getAll('fallback');
  if (fallback.length && (fallback.length !== 1 || fallback[0] !== 'lexical' || mode !== 'hybrid')) return null;
  if (version !== null && !/^[a-zA-Z0-9._-]{1,100}$/.test(version)) return null;
  if (!query || query.length > 800 || !/^[A-Z]{2,8}$/.test(jurisdiction) ||
      !['lexical', 'vector', 'hybrid'].includes(mode) || !Number.isInteger(limit) || limit < 1 || limit > 10) {
    return null;
  }
  if (asOf) {
    const date = new Date(asOf);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !Number.isFinite(+date) ||
        date.toISOString().slice(0, 10) !== asOf || asOf.startsWith('0000')) return null;
  } else if (params.has('asOf')) return null;
  return { query, jurisdiction, mode, limit, asOf, ...(version ? { version } : {}),
    ...(fallback.length ? { fallback: 'lexical' } : {}) };
}

const selectEvidence = `
  SELECT p.provision, COALESCE(p.evidence_version, p.version) AS version,
         p.version AS "indexVersion", current.generation AS "indexGeneration", p.source_text AS text, p.title, p.source_url AS url,
         p.applies_from::text AS "appliesFrom", COALESCE(p.evidence_publication_date, d.publication_date)::text AS "publishedOn",
         COALESCE(p.evidence_title, d.source_title) AS "sourceTitle", d.jurisdiction,
`;
const evidenceSource = (versionParameter) => `
  FROM regulatory_passages p
  JOIN regulatory_documents d USING (version)
  CROSS JOIN index_state current
  WHERE d.jurisdiction = $1 AND current.generation = $2 AND p.version = ${versionParameter}
`;
const source = evidenceSource('$6');
const vectorModes = new Set(['vector', 'exact_vector']);

const lexicalTerms = `
  SELECT to_tsquery('english', string_agg(quote_literal(term), ' | ')) AS query
  FROM unnest(tsvector_to_array(to_tsvector('english', $3))) AS terms(term)
`;
const lexicalScore = `
  COALESCE(ts_rank_cd(p.searchable, (SELECT query FROM terms)), 0)
    + CASE WHEN split_part(p.provision, '/', 1) = 'art_' || $4 THEN 1 ELSE 0 END
`;
const lexicalMatch = `
  (p.searchable @@ (SELECT query FROM terms) OR split_part(p.provision, '/', 1) = 'art_' || $4)
`;

export async function historicalVectorsRetired({ version, jurisdiction, asOf }, getDatabase = database) {
  if (!version || jurisdiction !== 'EU') return false;
  const date = asOf ?? new Date().toISOString().slice(0, 10);
  const { rows } = await getDatabase().query(`
    SELECT 1 FROM index_vector_retirements t
    JOIN index_releases r USING (version)
    JOIN regulatory_documents d USING (version)
    WHERE t.version = $1 AND d.jurisdiction = $2 AND r.first_published_at IS NOT NULL
      AND d.publication_date <= $3::date AND r.effective_from <= $3::date
  `, [version, jurisdiction, date]);
  return rows.length > 0;
}

async function hybridFallbackReason(client, { jurisdiction, version, generation }) {
  const { rows: [availability] } = await client.query(`
    SELECT EXISTS (
      SELECT 1 FROM index_vector_retirements WHERE version = $3
    ) AS retired, EXISTS (
      SELECT 1 ${evidenceSource('$3')}
      AND p.embedding IS NOT NULL AND p.embedding_model = $4
    ) AS compatible
  `, [jurisdiction, generation, version, EMBEDDING_MODEL]);
  if (availability.retired) return 'historical_vectors_retired';
  return availability.compatible ? undefined : 'query_vectors_unavailable';
}

export class IndexChangedError extends Error {}
class QueryEmbeddingError extends Error {}

export async function resolveEvidence(input, client, { now = new Date(), requireChecks = true } = {}) {
  const date = input.asOf ?? now.toISOString().slice(0, 10);
  if (input.jurisdiction !== 'EU') {
    return { version: null, generation: null, freshness: { state: 'out_of_scope', currentLawUsable: false, reason: 'out_of_scope', asOf: input.asOf ?? null } };
  }
  const state = await getIndexStatus(client, { date, jurisdiction: input.jurisdiction, version: input.version ?? null });
  const freshness = evidenceFreshness(state, { asOf: date }, { now, requireChecks });
  return { version: state?.resolvedVersion ?? null, generation: state?.generation ?? null, freshness };
}

const provisionRef = String.raw`(\d{1,3})\b((?:\s*\(\s*[0-9]{1,3}\s*\)|\s*\(\s*[a-z]\s*\)){0,3})`;
const appendedPoint = /^\s*,?\s*(?:(?:first|second|third|fourth)\s+)?(?:paragraphs?|points?)\s*(?:\(\s*([a-z]|\d{1,3})\s*\)|(\d{1,3})\b)/i;

export function namedProvisions(query) {
  const result = new Set();
  const ref = new RegExp(String.raw`\b(article|articles)\s+${provisionRef}`, 'gi');
  for (const match of query.matchAll(ref)) {
    const [, prefix, article, parts] = match;
    let offset = match.index + match[0].length;

    function append(number, blocks) {
      const path = [...blocks.matchAll(/\(\s*([a-z]|\d{1,3})\s*\)/gi)].map(([, point]) => point.toLowerCase());
      // "Article 26(5), point (a)" also names a nested locator.
      const labelled = query.slice(offset).match(appendedPoint);
      if (labelled && path.length < 3) {
        path.push((labelled[1] ?? labelled[2]).toLowerCase());
        offset += labelled[0].length;
      }
      result.add([`art_${Number(number)}`, ...path].join('/'));
    }

    append(article, parts);
    if (prefix.toLowerCase() === 'articles') {
      const next = new RegExp(String.raw`^\s*(?:,\s*(?:and\s+)?|(?:and|or)\s+|&\s*)${provisionRef}`, 'i');
      while (result.size < 10) {
        const continuation = query.slice(offset).match(next);
        if (!continuation) break;
        offset += continuation[0].length;
        append(continuation[1], continuation[2]);
      }
    }
    if (result.size >= 10) break;
  }
  return [...result].slice(0, 10);
}

async function exactCandidates({ query, jurisdiction, generation, version, limit }, client) {
  const references = namedProvisions(query);
  if (!references.length) return [];
  const { rows } = await client.query(`
    WITH matched AS (
      SELECT candidate.provision, min(ref.position) AS position, bool_or(candidate.is_exact OR strpos(ref.reference, '/') > 0) AS is_anchor
      FROM unnest($3::text[]) WITH ORDINALITY ref(reference, position)
      CROSS JOIN LATERAL (
        SELECT p.provision, p.provision = ref.reference AS is_exact
        FROM regulatory_passages p
        WHERE p.version = $4 AND (
          p.provision = ref.reference
          OR (strpos(ref.reference, '/') = 0 AND split_part(p.provision, '/', 1) = ref.reference)
          OR (strpos(p.provision, '/') > 0 AND starts_with(ref.reference, p.provision || '/'))
        )
        ORDER BY (p.provision = ref.reference) DESC, length(p.provision) DESC, p.provision
        LIMIT CASE WHEN strpos(ref.reference, '/') = 0 THEN $5 ELSE 1 END
      ) candidate
      GROUP BY candidate.provision
    )
    ${selectEvidence} 1 AS score, (SELECT is_anchor FROM matched WHERE matched.provision = p.provision) AS "namedAnchor"
    ${evidenceSource('$4')} AND p.provision IN (SELECT provision FROM matched)
    ORDER BY (SELECT is_anchor FROM matched WHERE matched.provision = p.provision) DESC,
      (SELECT position FROM matched WHERE matched.provision = p.provision), p.provision LIMIT $5
  `, [jurisdiction, generation, references, version, limit]);
  return rows;
}

async function exactVector(input, client, embedQuery, retired) {
  const anchors = [];
  const evidence = (await exactCandidates(input, client)).map(({ namedAnchor, ...row }) => {
    if (namedAnchor) anchors.push(row);
    return row;
  });
  const exclude = evidence.map(({ provision }) => provision);
  if (evidence.length === input.limit) return { evidence, anchors, actualMode: 'exact_vector' };

  if (!retired) {
    try {
      evidence.push(...await rankEvidence({ ...input, mode: 'vector', limit: input.limit - evidence.length, exclude },
        client, embedQuery));
    } catch (error) {
      if (!(error instanceof QueryEmbeddingError)) throw error;
    }
  }

  const actualMode = evidence.length > exclude.length ? 'exact_vector' : 'lexical';
  if (evidence.length < input.limit) {
    const fallback = await rankEvidence({
      ...input, mode: 'lexical', limit: input.limit - evidence.length,
      exclude: evidence.map(({ provision }) => provision), complete: true,
    }, client, embedQuery);
    evidence.push(...fallback);
  }
  return { evidence, anchors, actualMode };
}

export async function searchWithContext(input, getDatabase = database, embedQuery = embed, options = {}) {
  if (input.jurisdiction !== 'EU') return { ...await resolveEvidence(input), evidence: [], retired: false };
  const client = getDatabase();
  const allowHybridFallback = input.mode === 'hybrid' && input.fallback === 'lexical';
  const embeddingOptions = allowHybridFallback ? { timeoutMs: 4000 } : undefined;
  let embedding;
  const once = (queries) => {
    embedding ??= Promise.resolve().then(() => embedQuery(queries, embeddingOptions)).catch(() => {
      throw new QueryEmbeddingError('Query embedding unavailable');
    });
    return embedding;
  };
  for (let attempt = 0; attempt < 2; attempt++) {
    const context = await resolveEvidence(input, client, options);
    if (!context.version || context.freshness.state === 'withdrawn') return { ...context, evidence: [], retired: false };
    const retired = vectorModes.has(input.mode) && Boolean(input.version || input.mode === 'exact_vector') &&
      await historicalVectorsRetired({ version: context.version, jurisdiction: input.jurisdiction, asOf: context.freshness.asOf }, () => client);
    const rankedInput = { ...input, version: context.version, generation: context.generation };
    let evidence, anchors = [], actualMode = input.mode, fallbackReason;
    if (input.mode === 'exact_vector') {
      ({ evidence, anchors, actualMode } = await exactVector(rankedInput, client, once, retired));
    } else {
      if (allowHybridFallback) fallbackReason = await hybridFallbackReason(client, rankedInput);
      try {
        if (!fallbackReason) {
          evidence = retired ? [] : await rankEvidence({ ...rankedInput, requireSemantic: allowHybridFallback }, client, once);
          if (allowHybridFallback && !evidence.length) {
            fallbackReason = await hybridFallbackReason(client, rankedInput) ?? 'query_vectors_unavailable';
          }
        }
      } catch (error) {
        if (!(error instanceof QueryEmbeddingError) || !(allowHybridFallback || options.lexicalFallback)) throw error;
        fallbackReason = 'query_embedding_unavailable';
      }
      if (fallbackReason) {
        actualMode = 'lexical';
        evidence = await rankEvidence({ ...rankedInput, mode: actualMode }, client, once);
      }
    }
    const dependencies = options.includeDependencies ? linkedProvisions(evidence) : [];
    const linked = dependencies.length ? (await client.query(`
      ${selectEvidence} 0 AS score
      ${evidenceSource('$4')} AND p.provision = ANY($3::text[])
    `, [input.jurisdiction, context.generation, dependencies, context.version])).rows : [];
    const { rows: [current] } = await client.query('SELECT generation FROM index_state WHERE singleton');
    if (current?.generation === context.generation) {
      const prioritized = prioritizeLinkedEvidence(evidence, linked, input.limit);
      const exactIds = new Set(anchors.map(({ provision }) => provision));
      // Reviewed dependencies can precede semantic candidates, but a linked
      // passage cannot displace a separate named locator in this answer.
      const generationEvidence = [...anchors, ...prioritized.filter(({ provision }) => !exactIds.has(provision))]
        .slice(0, input.limit);
      return { ...context, evidence, retired, actualMode, generationEvidence,
        ...(allowHybridFallback && fallbackReason ? { fallbackReason } : {}) };
    }
  }
  throw new IndexChangedError('Index generation changed twice');
}

export async function search(input, getDatabase = database, embedQuery = embed) {
  return (await searchWithContext(input, getDatabase, embedQuery)).evidence;
}

async function rankEvidence({ query, semanticQuery, jurisdiction, mode, limit, generation, version, exclude = [], complete = false, requireSemantic = false }, client, embedQuery) {
  const references = [...new Set([...query.matchAll(/\barticles?\s+(\d{1,3})\b(?:\s*\(([0-9]{1,3}|[a-z])\))?/gi)]
    .map(([, number, point]) => 'art_' + Number(number) + (point ? '/' + point.toLowerCase() : '')))];
  if (references.length && mode === 'lexical' && !complete) {
    const { rows } = await client.query(`
      ${selectEvidence} 1 AS score
      ${evidenceSource('$4')} AND (p.provision = ANY($3::text[])
        OR split_part(p.provision, '/', 1) = ANY($3::text[]))
      ORDER BY COALESCE(array_position($3::text[], p.provision),
        array_position($3::text[], split_part(p.provision, '/', 1))), p.provision LIMIT $5
    `, [jurisdiction, generation, references, version, limit]);
    return rows;
  }
  if (mode === 'vector') {
    const [vector] = await embedQuery([semanticQuery ?? query]);
    const { rows } = await client.query(`
      ${selectEvidence} 1 - (p.embedding <=> $3::vector) AS score
      ${source} AND p.embedding IS NOT NULL AND p.embedding_model = $4 AND p.provision <> ALL($7::text[])
      ORDER BY p.embedding <=> $3::vector, p.provision, p.version LIMIT $5
    `, [jurisdiction, generation, vector, EMBEDDING_MODEL, limit, version, exclude]);
    return rows;
  }
  const article = query.match(/\barticle\s+(\d{1,3})\b/i)?.[1] ?? null;
  if (mode === 'hybrid') {
    const [vector] = await embedQuery([semanticQuery ?? query]);
    // Both rankings share one database snapshot so a release promotion
    // cannot mix evidence from different index generations.
    const { rows } = await client.query(`
      WITH terms AS (${lexicalTerms}),
      lexical AS (
        ${selectEvidence} row_number() OVER (
          ORDER BY ${lexicalScore} DESC, p.provision, p.version
        ) AS rank
        ${source} AND ${lexicalMatch}
        ORDER BY rank LIMIT $5
      ),
      semantic AS (
        ${selectEvidence} row_number() OVER (
          ORDER BY p.embedding <=> $7::vector, p.provision, p.version
        ) AS rank
        ${source} AND p.embedding IS NOT NULL AND p.embedding_model = $8
        ORDER BY rank LIMIT $5
      ),
      candidates AS (
        SELECT *, 1.0 / (60 + rank) AS weight FROM lexical
        UNION ALL
        SELECT *, 1.0 / (60 + rank) AS weight FROM semantic
      )
      SELECT provision, version, "indexVersion", "indexGeneration", text, title, url, "appliesFrom",
        "publishedOn", "sourceTitle", jurisdiction, sum(weight)::double precision AS score
      FROM candidates
      WHERE NOT $10::boolean OR EXISTS (SELECT 1 FROM semantic)
      GROUP BY provision, version, "indexVersion", "indexGeneration", text, title, url, "appliesFrom",
        "publishedOn", "sourceTitle", jurisdiction
      ORDER BY score DESC, provision, version LIMIT $9
    `, [jurisdiction, generation, query, article, 20, version, vector, EMBEDDING_MODEL, limit, requireSemantic]);
    return rows;
  }
  const { rows } = await client.query(`
    WITH terms AS (${lexicalTerms})
    ${selectEvidence} ${lexicalScore} AS score
    ${source} AND ${lexicalMatch} AND p.provision <> ALL($7::text[])
    ORDER BY score DESC, p.provision, p.version LIMIT $5
  `, [jurisdiction, generation, query, article, limit, version, exclude]);
  return rows;
}
