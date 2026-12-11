import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { embed, EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from '../lib/embedding.js';
import { digest } from '../lib/staged-corpus.mjs';
import { retrieveCorpus } from '../lib/corpus-retrieval.js';

const [mode, releaseId, casesPath, ...extra] = process.argv.slice(2);
if (!['embed', 'eval'].includes(mode) || !/^[a-f0-9]{64}$/.test(releaseId ?? '') ||
    (mode === 'eval') !== Boolean(casesPath) || extra.length) {
  throw new Error('Usage: node scripts/vector-staged-corpus.mjs embed RELEASE_ID | eval RELEASE_ID CASES_JSON');
}
const binding = process.env.AIREG_CORPUS_STAGE_DATABASE_URL;
const target = binding && new URL(binding);
if (!target || !['postgres:', 'postgresql:'].includes(target.protocol) ||
    !['127.0.0.1', 'localhost'].includes(target.hostname) ||
    target.pathname !== '/aireg_corpus_stage' || target.search || target.hash) {
  throw new Error('Corpus vectors require the dedicated local aireg_corpus_stage database');
}

async function loadVectors(client, count) {
  await client.query(`
    CREATE EXTENSION IF NOT EXISTS vector;
    CREATE TABLE IF NOT EXISTS corpus_stage.vector (
      payload_hash text NOT NULL REFERENCES corpus_stage.payload,
      model text NOT NULL,
      embedding vector(${EMBEDDING_DIMENSIONS}) NOT NULL CHECK (vector_norm(embedding) > 0),
      PRIMARY KEY (payload_hash, model)
    )
  `);
  const { rows: missing } = await client.query(`
    SELECT DISTINCT p.hash, p.body
    FROM corpus_stage.membership m
    JOIN corpus_stage.payload p ON p.hash = m.payload_hash
    LEFT JOIN corpus_stage.vector v ON v.payload_hash = p.hash AND v.model = $2
    WHERE m.release_id = $1 AND v.payload_hash IS NULL
    ORDER BY p.hash
  `, [releaseId, EMBEDDING_MODEL]);
  if (missing.some(({ hash, body }) => digest(body) !== hash)) {
    throw new Error('Staged text failed hash verification');
  }
  const batchSize = 16;
  let inserted = 0;
  let modelCalls = 0;
  for (let offset = 0; offset < missing.length; offset += batchSize) {
    const batch = missing.slice(offset, offset + batchSize);
    const vectors = await embed(batch.map(({ body }) => body));
    modelCalls++;
    const result = await client.query(`
      INSERT INTO corpus_stage.vector (payload_hash, model, embedding)
      SELECT hash, $2, value::vector
      FROM unnest($1::text[], $3::text[]) AS inputs(hash, value)
      ON CONFLICT DO NOTHING
    `, [batch.map(({ hash }) => hash), EMBEDDING_MODEL, vectors]);
    inserted += result.rowCount;
    if (modelCalls % 8 === 0 || offset + batchSize >= missing.length) {
      console.error(`Stored ${inserted}/${missing.length} missing vectors`);
    }
  }
  const { rows: [verified] } = await client.query(`
    SELECT count(*)::int AS passages, count(DISTINCT v.payload_hash)::int AS unique_vectors
    FROM corpus_stage.membership m
    JOIN corpus_stage.vector v ON v.payload_hash = m.payload_hash AND v.model = $2
    WHERE m.release_id = $1
  `, [releaseId, EMBEDDING_MODEL]);
  if (verified.passages !== count) throw new Error('Incomplete release vector coverage');
  return { ...verified, inserted, modelCalls };
}

async function evaluate(client) {
  const fixture = await readFile(casesPath, 'utf8');
  const { items: cases } = JSON.parse(fixture);
  if (!Array.isArray(cases) || !cases.length || cases.some(item =>
    typeof item.query !== 'string' || !item.query.trim() || !Array.isArray(item.expected) ||
    Boolean(item.expected.length) === Boolean(item.expectedReason)
  )) throw new Error('Cases must specify either expected provisions or an expected eligibility reason');
  const results = [];
  for (const item of cases) {
    const { query, jurisdiction, id, expected, expectedReason } = item;
    const { reason, hits: returned, ...timing } = await retrieveCorpus(client, releaseId, { ...item, mode: 'all' });
    const methods = ['dense', 'lexical', 'hybrid'].map(method => {
      const hits = returned.filter(row => row.method === method).map(row => row.hit);
      const ranks = expected.map(({ sourceId, locator }) => {
        const index = hits.findIndex(hit => hit.source_id === sourceId && hit.locator === locator);
        return index === -1 ? null : index + 1;
      });
      return [method, {
        ranks, passed: expectedReason ? reason === expectedReason && hits.length === 0 : ranks.every(Boolean),
        scopePassed: hits.every(hit => hit.jurisdiction === jurisdiction && hit.snapshot_date <= item.asOf &&
          (!item.entityId || hit.entity?.id === item.entityId) && (!item.authority || hit.authority === item.authority)),
        hits: hits.map(hit => ({
          sourceId: hit.source_id, locator: hit.locator, kind: hit.kind, citationUrl: hit.citation_url,
          jurisdiction: hit.jurisdiction, region: hit.region, entity: hit.entity, authority: hit.authority, language: hit.language,
          translationStatus: hit.translation_status, edition: hit.edition, snapshotDate: hit.snapshot_date,
          distance: hit.distance, hash: hit.hash, lexicalScore: hit.lexical_score,
        })),
      }];
    });
    results.push({ id, query, jurisdiction, entityId: item.entityId, authority: item.authority, asOf: item.asOf, expected, expectedReason, reason, ...timing,
      methods: Object.fromEntries(methods) });
  }
  return { fixtureSha256: digest(fixture), cases: results };
}

const client = new pg.Client({ connectionString: binding, connectionTimeoutMillis: 5_000, statement_timeout: 15_000 });
await client.connect();
try {
  await client.query('SELECT pg_advisory_lock(21170, 30)');
  const { rows: [guard] } = await client.query(
    "SELECT current_database() AS name, to_regclass('public.index_state') AS serving"
  );
  if (guard.name !== 'aireg_corpus_stage' || guard.serving) throw new Error('Unsafe corpus staging database');
  const { rows: [{ count }] } = await client.query(
    'SELECT count(*)::int FROM corpus_stage.membership WHERE release_id = $1', [releaseId]
  );
  if (!count) throw new Error('Release has no staged passages');
  if (mode === 'eval') {
    const { rows: [coverage] } = await client.query(`
      SELECT count(*)::int AS passages
      FROM corpus_stage.membership m
      JOIN corpus_stage.vector v ON v.payload_hash = m.payload_hash AND v.model = $2
      WHERE m.release_id = $1
    `, [releaseId, EMBEDDING_MODEL]);
    if (coverage.passages !== count) throw new Error('Complete vector coverage is required before retrieval testing');
  }
  const result = mode === 'embed' ? await loadVectors(client, count) : await evaluate(client);
  console.log(JSON.stringify({ releaseId, model: EMBEDDING_MODEL, dimensions: EMBEDDING_DIMENSIONS, result }, null, 2));
} finally {
  await client.end();
}
