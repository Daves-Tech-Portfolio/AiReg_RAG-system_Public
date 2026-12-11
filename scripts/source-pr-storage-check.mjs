import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import { prepareReviewedVectors, validatePreparedVectors } from '../lib/approved-vectors.js';
import { approveStagedVersion, publishVersion } from '../lib/index-releases.js';
import { checkReleaseAuthority, sourcePrReleaseRole } from './source-pr-prepare.mjs';
import { grantSourcePrRelease } from './source-pr-role.mjs';

const connectionString = process.env.DATABASE_MIGRATION_URL;
if (!connectionString || !['127.0.0.1', 'localhost'].includes(new URL(connectionString).hostname)) {
  throw new Error('Source PR checks require a local isolated database');
}
const schema = 'source_pr_check_' + randomUUID().replaceAll('-', '');
const role = sourcePrReleaseRole;
const target = new URL(connectionString);
target.username = role;
target.password = randomBytes(32).toString('hex');
const owner = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
const scoped = new pg.Client({ connectionString: target.href, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
const staged = 'synthetic-preparation';
const celex = '32099R1700';
const checksum = 'a'.repeat(64);
let createdSchema = false;
let createdRole = false;

await owner.connect();
try {
  await owner.query(`CREATE SCHEMA ${schema}`);
  createdSchema = true;
  await owner.query(`SET search_path TO ${schema}, public`);
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of (await readdir(migrations)).filter((name) => /^\d+_.+\.sql$/.test(name) && !name.startsWith('001_')).sort()) {
    await owner.query(await readFile(new URL(file, migrations), 'utf8'));
  }
  const { rows: [{ create_role }] } = await owner.query(
    "SELECT format('CREATE ROLE %I LOGIN NOINHERIT NOCREATEROLE NOCREATEDB NOREPLICATION PASSWORD %L', $1::text, $2::text) AS create_role",
    [role, target.password],
  );
  await owner.query(create_role);
  createdRole = true;
  await grantSourcePrRelease(owner, schema);
  const check = randomUUID();
  const uri = 'https://publications.europa.eu/resource/celex/' + celex;
  await owner.query("INSERT INTO source_checks (id, trigger_kind, status, detail) VALUES ($1, 'official', 'completed', $2)",
    [check, { provenance: [{ uri, sha256: checksum }] }]);
  await owner.query(`
    INSERT INTO source_candidates (celex, subject, relationship, official_urls, first_check, last_check)
    VALUES ($1, '32024R1689', 'amends', ARRAY[$2], $3, $3)
  `, [celex, uri, check]);
  await owner.query(`
    INSERT INTO regulatory_documents (version, checksum, jurisdiction, source_title, source_url, publication_date, discovery_celex)
    VALUES ($1, $2, 'EU', 'Synthetic fixture', $3, '2026-07-24', $4)
  `, [staged, checksum, uri, celex]);
  await owner.query(`
    INSERT INTO regulatory_passages (version, provision, title, source_text, source_url)
    VALUES ($1, 'art_4', 'Synthetic fixture', 'Synthetic review-only literacy change.', $2)
  `, [staged, uri]);

  await scoped.connect();
  await scoped.query(`SET search_path TO ${schema}, public`);
  await checkReleaseAuthority(scoped);
  for (const forbidden of [
    "UPDATE index_releases SET checksum = repeat('b', 64)",
    'DELETE FROM index_release_events',
    "UPDATE regulatory_passages SET source_text = 'malicious'",
    "UPDATE regulatory_documents SET source_url = 'https://example.test/'",
    'SELECT initialize_pinned_index()',
  ]) await assert.rejects(scoped.query(forbidden), /permission denied/);

  const input = { version: staged, checksum, effectiveFrom: '2026-07-27', operator: 'github:fixture-owner',
    rationale: 'Isolated source PR simulation' };
  await assert.rejects(validatePreparedVectors(scoped, input), /complete compatible embeddings/);
  await assert.rejects(prepareReviewedVectors(scoped, input, {
    embedBatch: async () => { throw new Error('fixture provider unavailable'); },
  }), /fixture provider unavailable/);
  assert.equal((await owner.query('SELECT count(*)::int AS releases FROM index_releases')).rows[0].releases, 0);
  assert.equal((await owner.query('SELECT embedding FROM regulatory_passages')).rows[0].embedding, null);
  const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
  await scoped.query('SELECT pg_advisory_lock(21170, 2)');
  try {
    assert.deepEqual(await prepareReviewedVectors(scoped, input, { embedBatch: async () => [vector] }),
      { version: staged, embeddedPassages: 1, totalPassages: 1 });
    assert.equal((await approveStagedVersion(scoped, input)).status, 'approved');
    assert.deepEqual(await prepareReviewedVectors(scoped, input, {
      embedBatch: async () => assert.fail('An already prepared fixture must not trigger another model call'),
    }), { version: staged, embeddedPassages: 0, totalPassages: 1 });
    await validatePreparedVectors(scoped, input);
    await assert.rejects(publishVersion(scoped, { ...input, action: 'promote', expectedGeneration: 1 }),
      /generation changed/);
    assert.deepEqual((await owner.query('SELECT version, generation FROM index_state')).rows[0],
      { version: null, generation: 0 });
    const published = await publishVersion(scoped, { ...input, action: 'promote', expectedGeneration: 0 });
    assert.equal(published.generation, 1);
  } finally {
    await scoped.query('SELECT pg_advisory_unlock(21170, 2)');
  }
  assert.deepEqual((await owner.query('SELECT version, generation FROM index_state')).rows[0], { version: staged, generation: 1 });
  assert.ok((await owner.query('SELECT first_published_at FROM index_releases')).rows[0].first_published_at);
  assert.equal((await owner.query('SELECT count(*)::int AS events FROM index_release_events')).rows[0].events, 1);
  assert.equal((await owner.query('SELECT status FROM source_candidates')).rows[0].status, 'approved');
  console.log('Scoped release role, failed embedding preservation, complete vector validation and generation-checked publication passed');
} finally {
  await scoped.end().catch(() => {});
  try {
    if (createdSchema) await owner.query(`DROP SCHEMA ${schema} CASCADE`);
    if (createdRole) await owner.query(`DROP ROLE ${role}`);
  } finally {
    await owner.end();
  }
}
