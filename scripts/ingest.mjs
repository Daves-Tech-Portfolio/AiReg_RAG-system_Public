import { readFile } from 'node:fs/promises';
import assert from 'node:assert/strict';
import pg from 'pg';
import { embed, EMBEDDING_MODEL } from '../lib/embedding.js';
import { candidateScope, verifyOriginalReceipt, verifyStoredCandidate } from '../lib/candidate-manifest.mjs';

const args = process.argv.slice(2);
const embeddingEnabled = args.includes('--embed');
const file = args.find((arg) => arg !== '--embed');
if (!file || args.length !== (embeddingEnabled ? 2 : 1)) {
  throw new Error('Usage: npm run ingest -- <verified-passages.json> [--embed]');
}
const connectionString = process.env.DATABASE_MIGRATION_URL;
if (!connectionString) throw new Error('DATABASE_MIGRATION_URL is required');
const receipt = JSON.parse(await readFile(file, 'utf8'));
const { candidate, passages } = verifyOriginalReceipt(receipt);
const { version, checksum, source } = candidate;

const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
await client.connect();
try {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(21170, 2)');
    const { rows: [document] } = await client.query('SELECT checksum FROM regulatory_documents WHERE version = $1', [version]);
    if (document) {
      await verifyStoredCandidate(client, candidate);
    } else {
      await client.query(`
        INSERT INTO regulatory_documents (version, checksum, jurisdiction, source_title, source_url, publication_date)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [version, checksum, candidateScope.jurisdiction, candidate.documentTitle, source.url, source.publishedOn]);
    }
    const { rows: existing } = await client.query(`
      SELECT provision, title, source_text AS text, source_url AS url,
             applies_from::text AS "appliesFrom", embedding_model AS model
      FROM regulatory_passages WHERE version = $1
    `, [version]);
    const existingById = new Map(existing.map((passage) => [passage.provision, passage]));
    for (const { provision, model, ...stored } of existing) {
      const input = passages.find((passage) => passage.provision === provision);
      assert.ok(input, 'Existing passage cannot be removed from an immutable version');
      assert.deepEqual(stored, { title: input.title, text: input.text, url: input.url, appliesFrom: input.appliesFrom },
        'Existing passage cannot change within an immutable version');
    }
    const needsEmbedding = embeddingEnabled ? passages.filter(
      ({ provision }) => existingById.get(provision)?.model !== EMBEDDING_MODEL,
    ) : [];
    const newPassageBytes = passages
      .filter(({ provision }) => !existingById.has(provision))
      .reduce((bytes, passage) => bytes + Buffer.byteLength(JSON.stringify(passage)), 0);
    if (needsEmbedding.length && (await client.query(
      'SELECT version FROM index_vector_retirements WHERE version = $1', [version],
    )).rowCount) throw new Error('Historical release vectors have been retired');
    if (needsEmbedding.length || newPassageBytes) {
      await client.query('SELECT require_vector_capacity($1, $2)', [needsEmbedding.length, newPassageBytes]);
    }
    const vectors = needsEmbedding.length ? await embed(needsEmbedding.map(
      ({ title, text, provision }) => `${source.title}\n${provision.replace('art_', 'Article ')} — ${title}\n${text}`,
    )) : [];
    const vectorById = new Map(needsEmbedding.map(({ provision }, i) => [provision, vectors[i]]));
    for (const passage of passages) {
      const vector = vectorById.get(passage.provision) ?? null;
      if (existingById.has(passage.provision)) {
        if (vector) {
          await client.query(`
            UPDATE regulatory_passages SET embedding = $3, embedding_model = $4
            WHERE version = $1 AND provision = $2 AND embedding IS NULL
          `, [version, passage.provision, vector, EMBEDDING_MODEL]);
        }
        continue;
      }
      await client.query(`
        INSERT INTO regulatory_passages
          (version, provision, title, source_text, source_url, applies_from, embedding, embedding_model)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
      `, [version, passage.provision, passage.title, passage.text, passage.url, passage.appliesFrom,
        vector, vector ? EMBEDDING_MODEL : null]);
    }
    await verifyStoredCandidate(client, candidate);
    await client.query('SELECT initialize_pinned_index()');
    await client.query('COMMIT');
    console.log(JSON.stringify({ version, passages: passages.length, newlyEmbedded: vectors.length }));
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
} finally {
  await client.end();
}
