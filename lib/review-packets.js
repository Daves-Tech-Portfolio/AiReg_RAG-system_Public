const maxPassageChars = 1800;
const maxPassages = 8;
const maxSourceLinks = 8;

export const reviewReadRole = 'aireg_preview_review_read';
const celexPattern = /^3\d{4}[RL]\d{4}(?:R\(\d{2}\))?$/;

export function parseReviewQuery(url) {
  const params = new URL(url ?? '', 'http://localhost').searchParams;
  if ([...params].some(([key]) => key !== 'celex' && key !== 'limit') ||
      params.getAll('celex').length > 1 || params.getAll('limit').length > 1) return null;
  const celex = params.get('celex');
  const limit = params.get('limit') ?? '5';
  if ((celex !== null && !celexPattern.test(celex)) || !/^(?:[1-9]|10)$/.test(limit)) return null;
  return { celex, limit: Number(limit) };
}

export function reviewConnection(env) {
  if (!env.DATABASE_URL_UNPOOLED || !/^[a-f0-9]{64}$/.test(env.INDEX_REVIEW_READ_PASSWORD ?? '')) return undefined;
  const base = new URL(env.DATABASE_URL_UNPOOLED);
  const local = !env.VERCEL_ENV && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname);
  if ((!local && env.VERCEL_ENV !== 'preview') ||
      (base.protocol !== 'postgresql:' && base.protocol !== 'postgres:')) return undefined;
  const url = new URL(`${base.protocol}//${base.host}${base.pathname}`);
  url.username = reviewReadRole;
  url.password = env.INDEX_REVIEW_READ_PASSWORD;
  url.searchParams.set('sslmode', local ? 'disable' : 'verify-full');
  return url.href;
}

function sourceLink(link) {
  if (typeof link !== 'string' || link.length > 2000) return false;
  try {
    const url = new URL(link);
    return url.protocol === 'https:' && url.hostname === 'publications.europa.eu' &&
      !url.username && !url.password && !url.port && !url.search && !url.hash &&
      url.pathname.startsWith('/resource/');
  } catch {
    return false;
  }
}

function evidenceLink(link) {
  if (sourceLink(link)) return true;
  if (typeof link !== 'string' || link.length > 2000) return false;
  try {
    const url = new URL(link);
    return url.origin === 'https://eur-lex.europa.eu' &&
      !url.username && !url.password && url.pathname.startsWith('/eli/');
  } catch {
    return false;
  }
}

async function currentRelease(client) {
  const { rows: [current] } = await client.query(`
    WITH clock AS (
      SELECT (now() AT TIME ZONE 'UTC')::date AS date
    ), eligible AS (
      SELECT d.version, d.checksum, d.source_url AS "sourceUrl", d.publication_date::text AS "publicationDate",
             r.effective_from::text AS "effectiveFrom", CASE WHEN s.version = r.version THEN 0 ELSE 1 END AS priority
      FROM index_state s CROSS JOIN clock
      LEFT JOIN index_release_events e ON e.generation = s.generation
      JOIN index_releases r ON r.version IN (s.version, e.previous_version)
      JOIN regulatory_documents d ON d.version = r.version
      WHERE s.singleton AND d.jurisdiction = 'EU' AND r.first_published_at IS NOT NULL
        AND r.effective_from <= clock.date AND d.publication_date <= clock.date
        AND NOT EXISTS (
          SELECT 1 FROM index_scope_withdrawals w WHERE w.reversed_at IS NULL AND w.effective_from <= clock.date
        )
      ORDER BY priority LIMIT 1
    )
    SELECT date::text AS "asOf", (SELECT to_jsonb(eligible) - 'priority' FROM eligible) AS "activeVersion",
      (SELECT generation FROM index_state WHERE singleton) AS generation
    FROM clock
  `);
  return current;
}

async function pendingCandidates(client, { celex, limit }) {
  const { rows } = await client.query(`
    SELECT c.celex, c.subject, c.relationship, c.status, c.official_urls[1:$3] AS "officialUrls",
           s.checked_at AS "checkedAt", provenance.entries AS provenance,
           CASE WHEN d.version IS NOT NULL THEN to_jsonb(d) END AS "stagedVersion"
    FROM source_candidates c
    JOIN source_checks s ON s.id = c.last_check
    JOIN LATERAL (
      SELECT jsonb_agg(jsonb_build_object('uri', uri, 'sha256', sha256) ORDER BY uri) AS entries
      FROM (
        SELECT DISTINCT entry->>'uri' AS uri, entry->>'sha256' AS sha256
        FROM jsonb_array_elements(CASE WHEN jsonb_typeof(s.detail->'provenance') = 'array'
          THEN s.detail->'provenance' ELSE '[]'::jsonb END) AS entry
        WHERE entry->>'uri' = ANY(c.official_urls)
          AND entry->>'uri' LIKE 'https://publications.europa.eu/resource/%'
          AND entry->>'sha256' ~ '^[a-f0-9]{64}$'
        ORDER BY uri, sha256 LIMIT $3
      ) verified
    ) provenance ON provenance.entries IS NOT NULL
    LEFT JOIN LATERAL (
      SELECT v.version, v.checksum, v.source_url AS "sourceUrl", v.publication_date::text AS "publicationDate",
             NULL::text AS "effectiveFrom"
      FROM regulatory_documents v
      WHERE v.discovery_celex = c.celex AND v.jurisdiction = 'EU'
        AND NOT EXISTS (SELECT 1 FROM index_releases r WHERE r.version = v.version)
      ORDER BY v.publication_date DESC, v.version LIMIT 1
    ) d ON true
    WHERE c.status = 'pending_review' AND s.status = 'completed' AND s.trigger_kind = 'official'
      AND ($1::text IS NULL OR c.celex = $1)
    ORDER BY s.checked_at DESC, c.celex LIMIT $2
  `, [celex, limit + 1, maxSourceLinks]);
  return rows;
}

async function comparison(client, active, staged) {
  const { rows } = await client.query(`
    WITH current AS (
      SELECT version, provision, title, source_text, source_url, evidence_version, evidence_publication_date, applies_from
      FROM regulatory_passages WHERE version = $1
    ), pending AS (
      SELECT version, provision, title, source_text, source_url, evidence_version, evidence_publication_date, applies_from
      FROM regulatory_passages WHERE version = $2
    )
    SELECT CASE WHEN a.version IS NOT NULL THEN jsonb_build_object(
               'provision', a.provision, 'title', a.title, 'text', left(a.source_text, $3),
               'indexVersion', a.version, 'sourceVersion', COALESCE(a.evidence_version, a.version), 'sourceUrl', a.source_url,
               'publicationDate', COALESCE(a.evidence_publication_date, $4::date),
               'appliesFrom', a.applies_from, 'truncated', length(a.source_text) > $3
             ) END AS before,
           CASE WHEN b.version IS NOT NULL THEN jsonb_build_object(
               'provision', b.provision, 'title', b.title, 'text', left(b.source_text, $3),
               'indexVersion', b.version, 'sourceVersion', COALESCE(b.evidence_version, b.version), 'sourceUrl', b.source_url,
               'publicationDate', COALESCE(b.evidence_publication_date, $5::date),
               'appliesFrom', b.applies_from, 'truncated', length(b.source_text) > $3
             ) END AS after
    FROM current a FULL JOIN pending b USING (provision)
    WHERE (a.title, a.source_text, a.source_url, COALESCE(a.evidence_version, a.version),
           COALESCE(a.evidence_publication_date, $4::date), a.applies_from)
      IS DISTINCT FROM
          (b.title, b.source_text, b.source_url, COALESCE(b.evidence_version, b.version),
           COALESCE(b.evidence_publication_date, $5::date), b.applies_from)
    ORDER BY provision LIMIT $6
  `, [active?.version ?? null, staged.version, maxPassageChars, active?.publicationDate ?? null,
    staged.publicationDate, maxPassages + 1]);
  const visible = rows.slice(0, maxPassages);
  const before = visible.map((row) => row.before).filter((passage) => evidenceLink(passage?.sourceUrl));
  const after = visible.map((row) => row.after).filter((passage) => evidenceLink(passage?.sourceUrl));
  return {
    before,
    after,
    capped: rows.length > maxPassages || visible.some(({ before, after }) => before?.truncated || after?.truncated),
    invalidOrigin: visible.some(
      ({ before, after }) => (before && !evidenceLink(before.sourceUrl)) || (after && !evidenceLink(after.sourceUrl)),
    ),
  };
}

export async function readReviewPackets(client, query) {
  await client.query('BEGIN ISOLATION LEVEL REPEATABLE READ READ ONLY');
  try {
    const { asOf, activeVersion: current, generation } = await currentRelease(client);
    const activeVersion = evidenceLink(current?.sourceUrl) ? current : null;
    const candidates = await pendingCandidates(client, query);
    const packets = [];
    for (const candidate of candidates.slice(0, query.limit)) {
      const provenance = candidate.provenance.filter(({ uri }) => sourceLink(uri));
      if (!provenance.length) continue;
      const officialUrls = [...new Set([...provenance.map(({ uri }) => uri), ...candidate.officialUrls])]
        .filter(sourceLink).slice(0, maxSourceLinks);
      const uncertainty = ['pending_operator_review'];
      let before = [];
      let after = [];
      const stagedVersion = evidenceLink(candidate.stagedVersion?.sourceUrl) ? candidate.stagedVersion : null;
      if (stagedVersion) {
        const extracted = await comparison(client, activeVersion, stagedVersion);
        ({ before, after } = extracted);
        if (!activeVersion) uncertainty.push('no_active_comparison');
        if (extracted.invalidOrigin) uncertainty.push('invalid_evidence_origin');
        if (!after.length && !before.length) uncertainty.push('no_differing_selected_passages');
        if (extracted.capped) uncertainty.push('comparison_capped');
      } else {
        uncertainty.push('no_reviewed_staged_text');
      }
      packets.push({ ...candidate, officialUrls, provenance, stagedVersion, before, after, uncertainty });
    }
    await client.query('COMMIT');
    return { asOf, activeVersion, generation, packets, hasMore: candidates.length > query.limit };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
