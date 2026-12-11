import { createHash } from 'node:crypto';
import { EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from './embedding.js';
import { approvedCanonical, approvedCapture } from './global-sources.mjs';
import { passageProfile, usCodeIdentity } from './staged-corpus.mjs';

const sha = value => createHash('sha256').update(value).digest('hex');
const hashPattern = /^[a-f0-9]{64}$/;
const contract = 'index.expanded_release.v1';
const ceiling = 900_000_000;
const sourceFields = new Set(['id', 'title', 'jurisdiction', 'authority', 'edition', 'publishedOn',
  'canonicalUrl', 'captureUrl', 'file', 'format', 'bytes', 'sha256', 'expected', 'region', 'entity',
  'editionDate', 'lawsInEffectAsOf', 'language', 'translationStatus', 'provisions', 'sectors']);
const order = (a, b) => a < b ? -1 : a > b ? 1 : 0;

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key =>
    `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  if (value === undefined || typeof value === 'number' && !Number.isFinite(value)) {
    throw new Error('Non-JSON packet value');
  }
  return JSON.stringify(value);
}

export const expandedPacketPayload = packet => canonical(packet) + '\n';
const digest = value => sha(canonical(value));

function requireHash(value) {
  if (typeof value !== 'string' || !hashPattern.test(value)) throw new Error('Invalid expanded release identity');
}

export async function readExpandedState(client) {
  const { rows: [state] } = await client.query(`
    SELECT release_id AS "releaseId", generation FROM public.expanded_release_state WHERE singleton
  `);
  if (!state || !Number.isSafeInteger(state.generation) || state.generation < 0) {
    throw new Error('Expanded release state unavailable');
  }
  return state;
}

async function transaction(client, work) {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(21170, 30)');
    // Authorized import/vector writers take this same lock. Stay READ COMMITTED:
    // a REPEATABLE READ snapshot acquired while waiting on the lock could be stale.
    // No evidence UPDATE privileges are needed by either review workflow role.
    const value = await work();
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

function official(source) {
  const capture = new URL(source.captureUrl);
  const canonicalUrl = new URL(source.canonicalUrl);
  const safe = url => url.protocol === 'https:' && !url.username && !url.password && !url.port && !url.hash;
  if (!safe(capture) || !safe(canonicalUrl)) return false;
  if (['eu-oj', 'eu-consolidated'].includes(source.format)) return [capture, canonicalUrl].every(url =>
    ['eur-lex.europa.eu', 'publications.europa.eu'].includes(url.hostname) && !url.search);
  if (['uscode-45', 'uscode-section'].includes(source.format)) {
    return Boolean(usCodeIdentity(capture)) && usCodeIdentity(capture) === usCodeIdentity(canonicalUrl);
  }
  return approvedCapture(source.format, capture) && approvedCanonical(source.format, canonicalUrl, capture);
}

function validateSource(source) {
  if (typeof source.id !== 'string' || !/^[a-z0-9][a-z0-9-]*$/.test(source.id) ||
      !hashPattern.test(source.sha256 ?? '') || !Number.isSafeInteger(source.bytes) || source.bytes < 1 ||
      typeof source.title !== 'string' || !source.title.trim() || typeof source.edition !== 'string' ||
      !source.edition.trim() || !source.expected || !official(source) ||
      Object.keys(source).some(key => !sourceFields.has(key)) ||
      (source.sectors !== undefined && (!Array.isArray(source.sectors) || !source.sectors.length ||
        new Set(source.sectors).size !== source.sectors.length ||
        source.sectors.some(sector => !['finance', 'ecommerce', 'telecom', 'healthcare', 'employment',
          'public-sector'].includes(sector))))) {
    throw new Error('Invalid official snapshot metadata');
  }
}

async function boundPacket(client, releaseId) {
  requireHash(releaseId);
  const state = await readExpandedState(client);
  const { rows: [release] } = await client.query(
    'SELECT source_manifest FROM corpus_stage.release WHERE id = $1', [releaseId]);
  const manifest = release?.source_manifest;
  if (manifest?.profile !== passageProfile || !Array.isArray(manifest.sources) || !manifest.sources.length) {
    throw new Error('Expanded manifest unavailable or unsupported');
  }
  const sources = [...manifest.sources].sort((a, b) => order(a.id, b.id));
  const byId = new Map();
  for (const source of sources) {
    validateSource(source);
    if (byId.has(source.id)) throw new Error('Duplicate official snapshot metadata');
    byId.set(source.id, source);
  }
  const { rows } = await client.query(`
    SELECT m.source_id, m.locator, m.kind, m.ordinal, m.citation_url, m.payload_hash,
      p.body, v.model, vector_dims(v.embedding) AS dimensions, vector_norm(v.embedding) AS norm
    FROM corpus_stage.membership m
    LEFT JOIN corpus_stage.payload p ON p.hash = m.payload_hash
    LEFT JOIN corpus_stage.vector v ON v.payload_hash = m.payload_hash AND v.model = $2
    WHERE m.release_id = $1
  `, [releaseId, EMBEDDING_MODEL]);
  rows.sort((a, b) => order(a.source_id, b.source_id) || order(a.locator, b.locator) || a.ordinal - b.ordinal);
  if (!rows.length) throw new Error('Expanded manifest has no members');
  const payloads = new Map();
  const sections = new Map();
  const members = [];
  for (const row of rows) {
    const source = byId.get(row.source_id);
    const citation = new URL(row.citation_url);
    citation.hash = '';
    if (!source || citation.href !== new URL(source.canonicalUrl).href ||
        !row.locator || !row.kind || !Number.isSafeInteger(row.ordinal) || row.ordinal < 1 ||
        !hashPattern.test(row.payload_hash ?? '') || typeof row.body !== 'string' || !row.body.trim() ||
        sha(row.body) !== row.payload_hash || row.model !== EMBEDDING_MODEL ||
        row.dimensions !== EMBEDDING_DIMENSIONS || !Number.isFinite(row.norm) || row.norm <= 0) {
      throw new Error('Expanded member, payload or vector failed validation');
    }
    const sectionKey = canonical([row.source_id, row.locator]);
    const previous = sections.get(sectionKey);
    if (row.ordinal !== (previous?.ordinal ?? 0) + 1 || previous && previous.kind !== row.kind) {
      throw new Error('Expanded member sequence is incomplete or duplicated');
    }
    sections.set(sectionKey, { sourceId: row.source_id, kind: row.kind, ordinal: row.ordinal });
    payloads.set(row.payload_hash, { payloadHash: row.payload_hash, bodySha256: sha(row.body) });
    const { body, model, dimensions, norm, ...member } = row;
    members.push(member);
  }
  for (const source of sources) {
    const counts = {};
    for (const section of sections.values()) if (section.sourceId === source.id) {
      counts[section.kind] = (counts[section.kind] ?? 0) + 1;
    }
    if (!Object.entries(source.expected).every(([kind, count]) =>
      Number.isSafeInteger(count) && count >= 0 && (counts[kind] ?? 0) === count) ||
        Object.keys(counts).some(kind => !Object.hasOwn(source.expected, kind)) || !Object.keys(counts).length) {
      throw new Error('Expanded source section coverage differs from manifest');
    }
  }
  const content = {
    contract, releaseId, manifestSha256: digest({ ...manifest, sources }),
    membershipSha256: digest(members),
    payloadsSha256: digest([...payloads.values()].sort((a, b) => order(a.payloadHash, b.payloadHash))),
    embedding: { model: EMBEDDING_MODEL, dimensions: EMBEDDING_DIMENSIONS },
    counts: { sources: sources.length, members: members.length, payloads: payloads.size }, sources,
  };
  const packet = { ...content, expectedGeneration: state.generation, previousReleaseId: state.releaseId,
    contentSha256: digest(content) };
  return { ...packet, packetSha256: digest(packet) };
}

export async function buildExpandedPacket(client, releaseId) {
  return transaction(client, () => boundPacket(client, releaseId));
}

export async function stageExpandedAdditions(client, { previousReleaseId, expectedGeneration, additions }, embed) {
  if (!additions.length || !Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1) {
    throw new Error('An approved baseline and new sources are required');
  }
  return transaction(client, async () => {
    const base = await boundPacket(client, previousReleaseId);
    if (base.previousReleaseId !== previousReleaseId || base.expectedGeneration !== expectedGeneration) {
      throw new Error('Expanded baseline changed');
    }
    const { rows: [approval] } = await client.query(`
      SELECT packet->>'contentSha256' AS hash FROM public.expanded_release_events
      WHERE action='publish' AND release_id=$1 AND generation <= $2 ORDER BY generation DESC LIMIT 1
    `, [previousReleaseId, expectedGeneration]);
    if (approval?.hash !== base.contentSha256) throw new Error('Expanded baseline approval differs from stored evidence');

    const { rows: [parent] } = await client.query(
      'SELECT source_manifest FROM corpus_stage.release WHERE id=$1', [previousReleaseId]);
    for (const { source } of additions) validateSource(source);
    const sources = [...base.sources, ...additions.map(({ source }) => source)].sort((a, b) => order(a.id, b.id));
    if (new Set(sources.map(({ id }) => id)).size !== sources.length) throw new Error('Source edition already registered');
    const manifest = { ...parent.source_manifest, sources };
    const members = additions.flatMap(addition => addition.members).sort((a, b) =>
      order(a.sourceId, b.sourceId) || order(a.locator, b.locator) || a.ordinal - b.ordinal);
    const identities = members.map(({ text, ...member }) => member);
    const releaseId = digest({ previousReleaseId, manifest, members: identities });
    const payloads = [...new Map(members.map(({ payloadHash, text }) => [payloadHash, { payloadHash, text }])).values()];
    if (!payloads.length || payloads.length > 1200 || payloads.some(({ payloadHash, text }) => sha(text) !== payloadHash)) {
      throw new Error('Invalid or oversized addition batch');
    }

    await storageCheck(client);
    const { rows: [capacity] } = await client.query(`
      SELECT pg_database_size(current_database())::bigint AS used,
        (SELECT count(*) FROM corpus_stage.vector WHERE model=$2) AS "storedVectors",
        (SELECT count(*) FROM unnest($1::text[]) AS u(hash)
          WHERE NOT EXISTS (SELECT 1 FROM corpus_stage.vector WHERE payload_hash=u.hash AND model=$2)) AS missing
    `, [payloads.map(row => row.payloadHash), EMBEDDING_MODEL]);
    const vectorBytes = 4 * EMBEDDING_DIMENSIONS + 8;
    const projectedVectorBytes = (Number(capacity.storedVectors) + Number(capacity.missing)) * vectorBytes;
    const projected = Number(capacity.used) + Number(capacity.missing) * vectorBytes * 3 +
      members.length * 1024 + base.counts.members * 1024 + members.reduce((n, row) => n + Buffer.byteLength(row.text) * 3, 0);
    if (!Number.isSafeInteger(projected) || projected > ceiling || projectedVectorBytes > ceiling) {
      throw new Error('Projected corpus exceeds the storage budget');
    }

    await client.query(`
      INSERT INTO corpus_stage.release (id,source_manifest,staged_at) VALUES ($1,$2::jsonb,now()) ON CONFLICT DO NOTHING
    `, [releaseId, JSON.stringify(manifest)]);
    await client.query(`
      INSERT INTO corpus_stage.payload (hash,body)
      SELECT "payloadHash",text FROM jsonb_to_recordset($1::jsonb) AS p("payloadHash" text,text text)
      ON CONFLICT DO NOTHING
    `, [JSON.stringify(payloads)]);
    const additionsSql = `
      SELECT "sourceId",locator,kind,ordinal,url,"payloadHash"
      FROM jsonb_to_recordset($3::jsonb) AS m("sourceId" text,locator text,kind text,ordinal integer,url text,"payloadHash" text)
    `;
    const expectedSql = `
      SELECT source_id,locator,kind,ordinal,citation_url,payload_hash FROM corpus_stage.membership WHERE release_id=$2
      UNION ALL ${additionsSql}
    `;
    const args = [releaseId, previousReleaseId, JSON.stringify(identities)];
    await client.query(`
      WITH expected AS (${expectedSql})
      INSERT INTO corpus_stage.membership (release_id,source_id,locator,kind,ordinal,citation_url,payload_hash)
      SELECT $1,* FROM expected ON CONFLICT DO NOTHING
    `, args);
    const { rows: [verified] } = await client.query(`
      WITH expected AS (${expectedSql})
      SELECT count(*)::int AS matched,
        (SELECT source_manifest=$4::jsonb FROM corpus_stage.release WHERE id=$1) AS manifest,
        (SELECT count(*)::int FROM corpus_stage.membership WHERE release_id=$1) AS total
      FROM expected e JOIN corpus_stage.membership m
        USING (source_id,locator,kind,ordinal,citation_url,payload_hash) WHERE m.release_id=$1
    `, [...args, JSON.stringify(manifest)]);
    if (!verified.manifest || verified.total !== base.counts.members + identities.length || verified.matched !== verified.total) {
      throw new Error('Staged evidence differs from the pinned batch');
    }
    const { rows: missing } = await client.query(`
      SELECT p.hash,p.body FROM corpus_stage.payload p
      LEFT JOIN corpus_stage.vector v ON p.hash=v.payload_hash AND v.model=$2
      WHERE p.hash=ANY($1::text[]) AND v.payload_hash IS NULL ORDER BY p.hash
    `, [payloads.map(row => row.payloadHash), EMBEDDING_MODEL]);
    if (missing.length !== Number(capacity.missing) || missing.some(({ hash, body }) => sha(body) !== hash)) {
      throw new Error('Staged payloads failed embedding input checks');
    }
    for (let offset = 0; offset < missing.length; offset += 16) {
      const batch = missing.slice(offset, offset + 16);
      const vectors = await embed(batch.map(({ body }) => body));
      await client.query(`
        INSERT INTO corpus_stage.vector (payload_hash,model,embedding)
        SELECT hash,$2,value::vector FROM unnest($1::text[],$3::text[]) AS inputs(hash,value)
      `, [batch.map(({ hash }) => hash), EMBEDDING_MODEL, vectors]);
    }
    await storageCheck(client);
    const packet = await boundPacket(client, releaseId);
    return { packet, newVectors: missing.length, projectedBytes: projected, warning: projected >= 720_000_000 };
  });
}

async function storageCheck(client) {
  const { rows: [size] } = await client.query(`
    SELECT pg_database_size(current_database())::text AS bytes,
      public.index_storage_limit_bytes()::text AS limit
  `);
  if (!size || Number(size.limit) !== ceiling || !Number.isSafeInteger(Number(size.bytes)) ||
      Number(size.bytes) > ceiling) throw new Error('Expanded database storage ceiling exceeded or unavailable');
}

function mergeIdentity(merge) {
  if (!merge || !Number.isSafeInteger(merge.repositoryId) || merge.repositoryId < 1 ||
      !Number.isSafeInteger(merge.number) || merge.number < 1 || !/^[a-f0-9]{40}$/.test(merge.head ?? '') ||
      !Number.isSafeInteger(merge.id) || merge.id < 1 || !/^[A-Za-z0-9-]{1,39}$/.test(merge.login ?? '')) {
    throw new Error('A trust-verified owner merge identity is required');
  }
  if (Object.keys(merge).some(key => !['repositoryId', 'number', 'head', 'id', 'login'].includes(key))) {
    throw new Error('Unexpected verified merge fields');
  }
  return digest({ repositoryId: merge.repositoryId, number: merge.number, head: merge.head });
}

// Caller must verify actual owner authority and exact final-head/merge packet bytes.
// This local core does not accept a GitHub token or make any network request.
export async function publishExpandedPacket(client, packet, verifiedMerge) {
  const identity = mergeIdentity(verifiedMerge);
  requireHash(packet?.releaseId);
  return transaction(client, async () => {
    const state = await readExpandedState(client);
    const { rows: [prior] } = await client.query(`
      SELECT generation, release_id, packet, verified_merge FROM public.expanded_release_events
      WHERE merge_identity = $1
    `, [identity]);
    if (prior) {
      if (canonical(prior.packet) !== canonical(packet) || canonical(prior.verified_merge) !== canonical(verifiedMerge)) {
        throw new Error('Merge identity already binds a different packet or owner');
      }
      if (state.generation !== prior.generation || state.releaseId !== prior.release_id) {
        throw new Error('Expanded approval was superseded or rolled back');
      }
      const fresh = await boundPacket(client, packet.releaseId);
      if (fresh.contentSha256 !== packet.contentSha256) throw new Error('Approved expanded content changed');
      await storageCheck(client);
      return { status: 'already_published', ...state };
    }
    const fresh = await boundPacket(client, packet.releaseId);
    if (canonical(fresh) !== canonical(packet)) throw new Error('Expanded packet changed or generation is stale');
    if (state.releaseId === packet.releaseId) throw new Error('Expanded release is already active');
    await storageCheck(client);
    const generation = state.generation + 1;
    await client.query(`
      INSERT INTO public.expanded_release_events
        (generation, action, previous_release_id, release_id, packet, packet_sha256,
         content_sha256, merge_identity, verified_merge, operator, rationale)
      VALUES ($1, 'publish', $2, $3, $4, $5, $6, $7, $8, $9, $10)
    `, [generation, state.releaseId, packet.releaseId, packet, packet.packetSha256, packet.contentSha256,
      identity, verifiedMerge, `github:${verifiedMerge.login}`, `Source-change PR #${verifiedMerge.number}, head ${verifiedMerge.head}`]);
    await client.query(`
      UPDATE public.expanded_release_state SET release_id = $1, generation = $2, published_at = now() WHERE singleton
    `, [packet.releaseId, generation]);
    await storageCheck(client);
    return { status: 'published', releaseId: packet.releaseId, generation };
  });
}

export async function rollbackExpandedRelease(client, { expectedGeneration, operator, rationale }) {
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration < 1 ||
      typeof operator !== 'string' || !operator.trim() || operator.length > 100 ||
      typeof rationale !== 'string' || !rationale.trim() || rationale.length > 1000) {
    throw new Error('Rollback requires expected generation and explicit operator/rationale');
  }
  return transaction(client, async () => {
    const state = await readExpandedState(client);
    if (state.generation !== expectedGeneration) throw new Error('Expanded rollback generation changed');
    const { rows: [event] } = await client.query(`
      SELECT release_id, previous_release_id FROM public.expanded_release_events WHERE generation = $1
    `, [expectedGeneration]);
    if (!event || event.release_id !== state.releaseId) throw new Error('Expanded rollback has no matching active audit');
    const releaseId = event.previous_release_id;
    if (releaseId !== null) {
      const { rows: [published] } = await client.query(`
        SELECT content_sha256 FROM public.expanded_release_events
        WHERE action = 'publish' AND release_id = $1 ORDER BY generation DESC LIMIT 1
      `, [releaseId]);
      if (!published || (await boundPacket(client, releaseId)).contentSha256 !== published.content_sha256) {
        throw new Error('Rollback target is not intact previously published evidence');
      }
    }
    await storageCheck(client);
    const generation = state.generation + 1;
    await client.query(`
      INSERT INTO public.expanded_release_events
        (generation, action, previous_release_id, release_id, operator, rationale)
      VALUES ($1, 'rollback', $2, $3, $4, $5)
    `, [generation, state.releaseId, releaseId, operator.trim(), rationale.trim()]);
    await client.query(`
      UPDATE public.expanded_release_state SET release_id = $1, generation = $2, published_at = now() WHERE singleton
    `, [releaseId, generation]);
    await storageCheck(client);
    return { status: 'rolled_back', releaseId, generation };
  });
}
