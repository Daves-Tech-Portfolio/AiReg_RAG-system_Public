import { embed, EMBEDDING_MODEL } from './embedding.js';
import { digest } from './staged-corpus.mjs';
import registry from '../public/source-catalogue.json' with { type: 'json' };
import formats from '../sources/retrieval-formats.json' with { type: 'json' };
const sourceJurisdictions = new Map(registry.sources.map(source => [source.id, source.jurisdiction]));
const sourceFormats = new Map(Object.entries(formats));

export const originalEuAiAct = 'eu-ai-act-32024r1689-oj-en';
export const consolidatedEuAiAct = 'eu-ai-act-02024r1689-20260727-en';
export const consolidatedEuAiActFrom = '2026-07-27';
const euAiActEditions = [originalEuAiAct, consolidatedEuAiAct];

// PostgreSQL's English parser keeps an unspaced Han sentence as one token.
// Literal character overlap adds a bounded lexical signal without translating
// the question, changing source text, or matching single-character particles.
export function hanQueryBigrams(query) {
  const grams = new Set();
  for (const match of query.matchAll(/\p{Script=Han}{2,}/gu)) {
    const characters = Array.from(match[0]);
    for (let i = 0; i < characters.length - 1; i++) {
      grams.add(characters[i] + characters[i + 1]);
      if (grams.size === 64) return [...grams];
    }
  }
  return [...grams];
}

// These are parent locators only: a captured article is not an independently
// captured paragraph. Apply them only after one instrument has been resolved.
export function explicitCorpusLocators(query) {
  const locators = new Set();
  const reference = /\b(articles?|sections?)\s+([1-9]\d{0,3}[a-z]?)\b((?:\s*\(\s*[a-z0-9]+\s*\)){0,3})/gi;
  const continuation = /^\s*(?:,\s*(?:(?:and|or)\s+)?|(?:and|or)\s+)([1-9]\d{0,3}[a-z]?)\b((?:\s*\(\s*[a-z0-9]+\s*\)){0,3})/i;
  for (const match of query.matchAll(reference)) {
    const prefix = match[1].toLowerCase().startsWith('article') ? 'art_' : 'sec_';
    locators.add(prefix + match[2].toUpperCase());
    let offset = match.index + match[0].length;
    if (match[1].toLowerCase().endsWith('s')) {
      let next;
      while (locators.size < 10 && (next = query.slice(offset).match(continuation))) {
        locators.add(prefix + next[1].toUpperCase()); offset += next[0].length;
      }
    }
    if (locators.size >= 10) break;
  }
  return [...locators].slice(0, 10);
}

// Only explicit instrument names enter this filter. General topics still rank across the selected jurisdiction.
const aliases = [
  [/\b(?:fsma|financial services and markets act 2000)\b/i, ['uk-fsma-s19-20261210']],
  [/\b(?:pecr|privacy and electronic communications regulations)\b/i, ['uk-pecr-20261210']],
  [/\b(?:spam act|2003 spam act)\b/i, ['au-spam-act-20160310']],
  [/\b(?:acl|australian consumer law)\b/i, ['au-consumer-law-20261027']],
  [/\belectronic transactions act\b/i, ['au-electronic-transactions-act-20251205']],
  [/\bcommercial bank(?:ing)? law\b|商业银行法/i, ['cn-commercial-bank-law-2015']],
  [/\b(?:e-commerce law of china|china.*e-commerce law)\b|电子商务法/i, ['cn-ecommerce-law-2019']],
  [/\banti-telecom(?: and online)? fraud law\b|反电信网络诈骗法/i, ['cn-anti-telecom-fraud-law-2022']],
  [/\b(?:dora|digital operational resilience act)\b/i, ['eu-dora-32022r2554-oj-en']],
  [/\b(?:ccd2|consumer credit directive|2023\s*\/\s*2225)\b/i, ['eu-ccd2-32023l2225-oj-en']],
  [/\b(?:consumer rights directive|2011\s*\/\s*83\s*\/\s*eu)\b/i, ['eu-crd-02011l0083-20260927-en']],
  [/\b(?:eecc|european electronic communications code)\b/i, ['eu-eecc-32018l1972-oj-en']],
  [/\b(?:dmcca|digital markets,? competition and consumers act)\b/i, ['uk-dmcca-2024-enacted']],
  [/\b(?:regulation b|1002\.9)\b/i, ['us-ecfr-12-1002-9-20261209']],
  [/\b(?:mail,? internet,? or telephone order merchandise rule|435\.2)\b/i, ['us-ecfr-16-435-2-20261209']],
  [/\b64\.1200\b/i, ['us-ecfr-47-64-1200-20261209']],
  [/\b(?:apra cps 230|cps 230)\b/i, ['au-apra-cps230-2026']],
  [/算法推荐管理规定|\balgorithmic recommendation provisions\b/i, ['cn-cac-recommender-2022']],
  [/个人信息保护法|\b(?:china.*personal information protection law|pipl)\b/i, ['cn-pipl-2021']],
  [/金融商品取引法|\bfinancial instruments and exchange act\b/i, ['jp-financial-instruments-exchange-act-20261130']],
  [/特定商取引法|特定商取引に関する法律|\bspecified commercial transactions act\b/i, ['jp-specified-commercial-transactions-act-20260812']],
  [/電気通信事業法|\bjapan.*telecommunications business act\b/i, ['jp-telecommunications-business-act-20260527']],
  [/\b(?:uk|u\.k\.?|united kingdom)\s+(?:gdpr|general data protection regulation)\b|\b(?:data protection act\s*2018|dpa\s*2018)\b/i,
    ['uk-dpa-2018-enacted', 'uk-duaa-2025-enacted']],
  [/\b(?:ai act|artificial intelligence act)\b/i, euAiActEditions],
  [/\b(?:dsa|digital services act)\b/i, ['eu-dsa-32022r2065-oj-en']],
  [/\bdata act\b/i, ['eu-data-act-32023r2854-oj-en']],
  [/\b(?:nis2|network and information systems)\b/i, ['eu-nis2-32022l2555-oj-en']],
  [/\b(?:cra|cyber resilience act)\b/i, ['eu-cra-32024r2847-oj-en']],
  [/\bproduct liability\b/i, ['eu-product-liability-32024l2853-oj-en']],
  [/\b(?:coppa|children.s online privacy protection)\b/i, ['us-coppa-15-usc-6501-2024', 'us-coppa-15-usc-6502-2024']],
  [/\b(?:title vii|employment discrimination)\b/i, ['us-title-vii-42-usc-2000e-2-2024']],
  [/\b(?:duaa|data use and access act)\b/i, ['uk-duaa-2025-enacted']],
  [/\b(?:dpdp|digital personal data protection)\b/i, ['in-dpdp-act-2023-enacted']],
  [/\b(?:singapore.*\bpdpa|personal data protection act.*singapore)\b/i, ['sg-pdpa-2012-2026-10-16']],
  [/\b(?:appi|japan.*personal information)\b/i, ['jp-ppc-appi-tentative-2020']],
  [/\b(?:saudi.*\bpdpl|saudi.*personal data protection)\b/i, ['sa-pdpl-m19-m148-ar']],
  [/\b(?:uae.*\bpdpl|uae.*personal data protection)\b/i, ['ae-pdpl-federal-decree-45-2021']],
  [/\b(?:app 11|oaic|australian privacy principle 11)\b/i, ['au-oaic-app11-guidance-2025']],
  [/\b(?:china.*generative ai|interim measures.*generative)\b/i, ['cn-cac-genai-interim-2023']],
  [/\b(?:fcra|fair credit reporting act)\b/i, ['us-fcra-15-usc-1681m-2024']],
  [/\b(?:ecoa|equal credit opportunity act)\b/i, ['us-ecoa-15-usc-1691-2024']],
  [/\b(?:ftc act|15 u\.s\.c\.\s*§\s*45)\b/i, ['us-ftc-act-15-usc-45-2024']],
  [/\b(?:ai rmf|nist ai 100-1|ai risk management framework)\b/i, ['nist-ai-rmf-1-0-2023']],
  [/\b(?:council of europe framework convention|council of europe ai convention|treaty (?:no\. )?225)\b/i,
    ['intl-coe-ai-convention-225-2024']],
];

function namedInstrumentGroups(query, jurisdiction) {
  const groups = aliases.flatMap(([pattern, sources]) => pattern.test(query) ? [sources] : []);
  if (/\b(?:gdpr|general data protection regulation)\b/i.test(query)) {
    const explicitUk = /\b(?:uk|u\.k\.?|united kingdom)\s+(?:gdpr|general data protection regulation)\b/i.test(query);
    const explicitEu = /\b(?:eu|european union)\s+(?:gdpr|general data protection regulation)\b|\bregulation\s*\(\s*eu\s*\)\s*2016\s*\/\s*679\b/i.test(query);
    if (explicitEu || !explicitUk && jurisdiction !== 'GB') groups.push(['eu-gdpr-32016r0679-oj-en']);
    else if (!explicitUk && !explicitEu) groups.push(['uk-dpa-2018-enacted', 'uk-duaa-2025-enacted']);
  }
  const seen = new Set();
  return groups.filter(group => {
    const key = group.join('|');
    if (seen.has(key)) return false;
    seen.add(key); return true;
  });
}

const scenarioSectors = [
  ['finance', /\b(?:financ\w*|bank(?:ing|s)?|fintech|lending|loan|credit|insurance|manage (?:their |my |your )?spending)\b/i,
    'financial services regulated activity authorisation consumer credit loan bank lending'],
  ['ecommerce', /\b(?:e[ -]?commerce|online (?:shop\w*|store|marketplace|retail\w*)|checkout)\b/i,
    'online consumer sales'],
  ['telecom', /\b(?:telecom\w*|network operator|mobile carrier|phone provider)\b/i,
    'electronic communications marketing messages consent SMS'],
  ['healthcare', /\b(?:health\s?care|clinical|hospital|medical device)\b/i, 'healthcare'],
  ['employment', /\b(?:hiring|recruitment|job applicants?|employee monitoring)\b/i, 'employment'],
  ['public-sector', /\b(?:public sector|public services|government agency|local authority)\b/i,
    'public services'],
];

function scenarioSectorTerms(query) {
  if (!/\b(?:AI|artificial intelligence|machine learning|chatbot)\b/i.test(query)) return [];
  return scenarioSectors.filter(([, pattern]) => pattern.test(query));
}

const eligible = `
  SELECT source->>'id' AS source_id, source->>'title' AS source_title, source->>'edition' AS edition,
    source->>'authority' AS authority, source->>'language' AS language, source->>'translationStatus' AS translation_status,
    source->>'jurisdiction' AS jurisdiction, source->>'region' AS region, source->'entity' AS entity,
    source->>'format' AS source_format, source->'sectors' AS sectors,
    coalesce(source->>'lawsInEffectAsOf', source->>'publishedOn') AS snapshot_date
  FROM corpus_stage.release r
  CROSS JOIN LATERAL jsonb_array_elements(r.source_manifest->'sources') source
  WHERE r.id = $1 AND source->>'jurisdiction' = $2
    AND coalesce(source->>'lawsInEffectAsOf', source->>'publishedOn')::date <= $3::date
    AND CASE source->>'id'
      WHEN '${originalEuAiAct}' THEN $3::date < DATE '${consolidatedEuAiActFrom}'
      WHEN '${consolidatedEuAiAct}' THEN $3::date >= DATE '${consolidatedEuAiActFrom}'
      ELSE true END
    AND ($4::text IS NULL OR source->'entity'->>'id' = $4)
    AND ($5::text IS NULL OR source->>'authority' = $5)
    AND ($9::text IS NULL OR source->>'id' = $9)
    AND (cardinality($13::text[]) = 0 OR source->>'id' = ANY($13::text[]))
`;

export async function retrieveCorpus(client, releaseId, {
  query, semanticQuery, jurisdiction, asOf, entityId = null, authority = null, sourceId = null,
  mode = 'hybrid', limit = 5, fallback,
}, { embedQuery = embed } = {}) {
  const started = performance.now();
  const named = namedInstrumentGroups(query, jurisdiction);
  const local = named.filter(group => group.some(id => sourceJurisdictions.get(id) === jurisdiction));
  const requestedInstruments = local.length ? local : named;
  const conflictingSource = sourceId && requestedInstruments.length &&
    !requestedInstruments.some(group => group.includes(sourceId));
  if (sourceId && !requestedInstruments.some(group => group.includes(sourceId))) requestedInstruments.push([sourceId]);
  const scope = [...new Set(requestedInstruments.flat())];
  let requestedLocators = [], missingLocators = [];
  const boundary = reason => ({ reason, hits: [], requestedInstruments, requestedLocators, missingLocators, actualMode: mode });
  if (!jurisdiction) return boundary('jurisdiction_required');
  if (conflictingSource) return boundary('instrument_outside_scope');
  const supported = await client.query(`
    SELECT 1 FROM corpus_stage.release r
    CROSS JOIN LATERAL jsonb_array_elements(r.source_manifest->'sources') source
    WHERE r.id = $1 AND source->>'jurisdiction' = $2 LIMIT 1
  `, [releaseId, jurisdiction]);
  if (!supported.rowCount) return boundary('unsupported_jurisdiction');
  if (!asOf) return boundary('date_required');
  const date = new Date(asOf);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(asOf) || !Number.isFinite(date.getTime()) ||
      date.toISOString().slice(0, 10) !== asOf) throw new Error('Invalid evidence date');
  const selection = [releaseId, jurisdiction, asOf, entityId, authority];
  const eligibleSources = await client.query(
    eligible.replaceAll('$9', '$6').replaceAll('$13', '$7'), [...selection, sourceId, scope]
  );
  if (!eligibleSources.rowCount) return boundary('no_eligible_sources');
  if (scope.length && !eligibleSources.rows.some(row => scope.includes(row.source_id))) {
    return boundary('instrument_outside_scope');
  }
  if (!scope.length && !sourceId && /^\s*(?:(?:art(?:icle)?\.?|sec(?:tion)?\.?|§)\s*)?\d+[a-z]?(?:\([a-z0-9]+\))*[.?!]?\s*$/i.test(query) &&
      eligibleSources.rowCount > 1) return boundary('instrument_required');
  const oneInstrument = eligibleSources.rows.length === 1 && requestedInstruments.length === 1 &&
    requestedInstruments[0].includes(eligibleSources.rows[0].source_id);
  const format = oneInstrument ? eligibleSources.rows[0].source_format ?? sourceFormats.get(eligibleSources.rows[0].source_id) : null;
  const prefix = ['uk-enacted-xml', 'uk-dated-xml', 'au-legislation-html', 'sg-act-pdf', 'in-dpdp-pdf'].includes(format) ? 'sec_' :
    ['eu-oj', 'eu-consolidated', 'jp-egov-json', 'cn-cac-recommender-html', 'cn-pipl-html', 'cn-cac-html', 'jp-ppc-pdf', 'ae-pdpl-pdf', 'sa-pdpl-pdf', 'coe-treaty-pdf'].includes(format) ? 'art_' : null;
  const locatorRefs = oneInstrument && prefix ? explicitCorpusLocators(query) : [];
  if (locatorRefs.length) {
    requestedLocators = locatorRefs;
    const { rows } = await client.query(`
      SELECT DISTINCT locator FROM corpus_stage.membership
      WHERE release_id = $1 AND source_id = $2 AND locator = ANY($3::text[])
    `, [releaseId, eligibleSources.rows[0].source_id, locatorRefs]);
    const indexed = new Set(rows.map(row => row.locator));
    missingLocators = locatorRefs.filter(locator => !indexed.has(locator));
    if (missingLocators.length === locatorRefs.length) return boundary('locator_not_indexed');
  }
  const embeddingStarted = performance.now();
  let vector = null, actualMode = mode, fallbackReason;
  const allowFallback = mode === 'hybrid' && fallback === 'lexical';
  if (allowFallback) {
    const { rows: [available] } = await client.query(`
      WITH eligible AS (${eligible.replaceAll('$9', '$6').replaceAll('$13', '$7')})
      SELECT EXISTS (SELECT 1 FROM eligible e
        JOIN corpus_stage.membership m ON m.release_id = $1 AND m.source_id = e.source_id
        JOIN corpus_stage.vector v ON v.payload_hash = m.payload_hash AND v.model = $8)
        AND NOT EXISTS (SELECT 1 FROM eligible e
          JOIN corpus_stage.membership m ON m.release_id = $1 AND m.source_id = e.source_id
          LEFT JOIN corpus_stage.vector v ON v.payload_hash = m.payload_hash AND v.model = $8
          WHERE v.payload_hash IS NULL) AS compatible
    `, [...selection, sourceId, scope, EMBEDDING_MODEL]);
    if (!available?.compatible) fallbackReason = 'query_vectors_unavailable';
  }
  if (mode !== 'lexical' && !fallbackReason) {
    try { [vector] = await embedQuery([semanticQuery ?? query], allowFallback ? { timeoutMs: 4000 } : undefined); }
    catch {
      if (!allowFallback) throw new Error('Query embedding unavailable');
      fallbackReason = 'query_embedding_unavailable';
    }
  }
  if (fallbackReason) actualMode = 'lexical';
  const embeddingMs = Math.round(performance.now() - embeddingStarted);
  // Exact and caller-scoped searches keep their existing provision ranking.
  const sectors = !scope.length && !sourceId && !authority && !entityId && !explicitCorpusLocators(query).length
    ? scenarioSectorTerms(query) : [];
  // Broad lending questions use everyday wording for the Annex III use case.
  const creditAssessment = jurisdiction === 'EU' && !explicitCorpusLocators(query).length && (
    /\b(?:creditworthiness|credit scor\w*|credit (?:risk|decisions?))\b/i.test(query)
    || /\b(?:credit|loans?|lending)\b/i.test(query)
      && /\b(?:decid\w*|qualif\w*|eligib\w*|approv\w*|assess\w*|reject\w*)\b/i.test(query)
  );
  const lexicalQuery = query.replace(/\bDPIA\b/gi, '$& data protection impact assessment')
    .replace(/\bFRIA\b/gi, '$& fundamental rights impact assessment');
  const { rows } = await client.query(`
    WITH eligible AS (${eligible}), terms AS (
      SELECT string_agg(quote_literal(term), ' | ')::tsquery AS keywords
      FROM unnest(tsvector_to_array(to_tsvector('english', $8))) AS term
    ), sector_terms AS (
      SELECT string_agg(quote_literal(term), ' | ')::tsquery AS keywords
      FROM unnest(tsvector_to_array(to_tsvector('english', $17))) AS term
    ), scored AS (
      SELECT m.source_id, m.locator, m.kind, m.ordinal, m.citation_url, e.edition, e.source_title,
        e.jurisdiction, e.region, e.entity, e.authority, e.language, e.translation_status, e.snapshot_date,
        p.body, p.hash, v.embedding <=> $7::vector AS distance,
        array_position($15::text[], m.locator) AS locator_position,
        ($18::boolean AND m.source_id IN ('${originalEuAiAct}', '${consolidatedEuAiAct}')
          AND m.locator = 'anx_III' AND p.body ~* '[[:<:]]creditworthiness[[:>:]]') AS activity_match,
        (e.source_title ~* 'artificial intelligence|algorithmic recommendations'
          OR ($8 ~* 'decid|decision|scor|qualif|screen'
            AND p.body ~* 'automat(ed|ic)[ -]+(individual[ -]+)?decision')) AS ai_source,
        coalesce(e.sectors ?| $16::text[], false) AS sector_match,
        coalesce(ts_rank(to_tsvector('english', p.body), sector_terms.keywords, 32), 0) AS sector_score,
        coalesce(ts_rank(to_tsvector('english', p.body), terms.keywords, 32), 0)
          + CASE WHEN cardinality($14::text[]) > 0 THEN
              (SELECT coalesce(avg((strpos(p.body, gram) > 0)::int), 0)::double precision
               FROM unnest($14::text[]) AS query_grams(gram)) ELSE 0 END AS lexical_score
      FROM eligible e
      JOIN corpus_stage.membership m ON m.release_id = $1 AND m.source_id = e.source_id
      JOIN corpus_stage.payload p ON p.hash = m.payload_hash
      LEFT JOIN corpus_stage.vector v ON v.payload_hash = p.hash AND v.model = $6
      CROSS JOIN terms CROSS JOIN sector_terms
    ), vector_best AS (
      SELECT DISTINCT ON (source_id, locator) *
      FROM scored
      WHERE distance IS NOT NULL
      ORDER BY source_id, locator, distance, ordinal
    ), lexical_best AS (
      SELECT DISTINCT ON (source_id, locator) *
      FROM scored
      WHERE activity_match OR lexical_score > 0 OR locator_position IS NOT NULL OR (sector_match AND sector_score > 0)
      ORDER BY source_id, locator, activity_match DESC, lexical_score DESC, ordinal
    ), dense AS (
      SELECT *, row_number() OVER (ORDER BY locator_position NULLS LAST, distance, source_id, locator, ordinal) AS rank
      FROM vector_best
    ), lexical AS (
      SELECT *, row_number() OVER (ORDER BY locator_position NULLS LAST, lexical_score DESC, source_id, locator, ordinal) AS rank
      FROM lexical_best
    ), fused AS (
      -- Both input ranks identify a provision, even when its best matching
      -- chunks differ. Combine those ranks before selecting a representative.
      SELECT DISTINCT ON (s.source_id, s.locator) s.*,
        coalesce(1.0 / (60 + d.rank), 0) + coalesce(1.0 / (60 + l.rank), 0) AS score,
        coalesce(d.rank, l.rank) AS rank
      FROM scored s
      LEFT JOIN dense d USING (source_id, locator)
      LEFT JOIN lexical l USING (source_id, locator)
      WHERE s.ordinal = d.ordinal OR s.ordinal = l.ordinal
      ORDER BY s.source_id, s.locator, s.activity_match DESC, score DESC,
        least(CASE WHEN s.ordinal = d.ordinal THEN d.rank END,
              CASE WHEN s.ordinal = l.ordinal THEN l.rank END), s.ordinal
    ), per_instrument AS (
      SELECT *, row_number() OVER (PARTITION BY source_id ORDER BY score DESC, rank) AS instrument_rank
      FROM fused
    ), hybrid AS (
      SELECT *, row_number() OVER (
        ORDER BY locator_position NULLS LAST,
          (source_id = ANY($12::text[]) AND instrument_rank = 1) DESC,
          score DESC, rank
      ) AS hybrid_rank
      FROM per_instrument
    ), search_ranks AS (
      SELECT 'lexical' AS method, rank AS base_rank, source_id, activity_match, ai_source, sector_match, sector_score,
        lexical_score, to_jsonb(lexical) AS hit FROM lexical WHERE $11 IN ('all', 'lexical')
      UNION ALL
      SELECT 'hybrid', hybrid_rank, source_id, activity_match, ai_source, sector_match, sector_score, lexical_score,
        to_jsonb(hybrid) FROM hybrid WHERE $11 IN ('all', 'hybrid')
    ), category_ranks AS (
      SELECT *,
        row_number() OVER (PARTITION BY method, source_id ORDER BY base_rank) AS source_rank,
        row_number() OVER (PARTITION BY method ORDER BY ai_source DESC, base_rank) AS ai_rank,
        row_number() OVER (PARTITION BY method ORDER BY sector_match DESC, sector_score DESC, base_rank) AS sector_rank
      FROM search_ranks
    ), navigation_rank AS (
      SELECT method, hit, row_number() OVER (PARTITION BY method ORDER BY
        activity_match DESC,
        (cardinality($16::text[]) > 0 AND ai_rank = 1 AND ai_source AND base_rank <= $10) DESC,
        (base_rank <= 2) DESC,
        (sector_rank = 1 AND sector_match AND sector_score > 0) DESC,
        (cardinality($16::text[]) > 0 AND base_rank <= $10 AND source_rank = 1 AND lexical_score > 0) DESC,
        base_rank) AS position
      FROM category_ranks
    )
    SELECT 'dense' AS method, rank AS position, to_jsonb(dense) AS hit FROM dense WHERE rank <= $10 AND $11 IN ('all', 'dense', 'vector')
    UNION ALL
    SELECT method, position, hit FROM navigation_rank WHERE position <= $10
    ORDER BY method, position
  `, [...selection, EMBEDDING_MODEL, vector, lexicalQuery, sourceId, limit, actualMode,
    requestedInstruments.length > 1 ? scope : [], scope, hanQueryBigrams(lexicalQuery), locatorRefs, sectors.map(([sector]) => sector), sectors.map(([, , terms]) => terms).join(' '), creditAssessment]);
  for (const { hit } of rows) {
    if (digest(hit.body) !== hit.hash || !(hit.distance === null && actualMode === 'lexical') && !Number.isFinite(hit.distance)) {
      throw new Error('Retrieved evidence failed vector or text verification');
    }
  }
  return { reason: null, hits: rows, requestedInstruments, requestedLocators, missingLocators, actualMode, fallbackReason,
    embeddingMs, elapsedMs: Math.round(performance.now() - started) };
}
