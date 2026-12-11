import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import pg from 'pg';
import { prepareReviewedVectors } from '../lib/approved-vectors.js';
import { currentAmendment, currentOriginal, parseOriginalSnapshot, verifyStoredCandidate } from '../lib/candidate-manifest.mjs';
import { readReviewPackets } from '../lib/review-packets.js';
import { recordDiscovery } from '../lib/source-review.js';
import { buildReadyPacket, readReadyPacket } from './source-pr-packet.mjs';
import { publishMergedPacket } from './source-pr-prepare.mjs';
import { publishVersion } from '../lib/index-releases.js';

const database = process.env.DATABASE_MIGRATION_URL;
const sourceDirectory = process.env.AIREG_OFFICIAL_SOURCE_DIR;
if (!database || !sourceDirectory || !['127.0.0.1', 'localhost'].includes(new URL(database).hostname)) {
  throw new Error('Manifest storage checks require a disposable local database schema and protected source fixture path');
}

const schema = 'candidate_manifest_check_' + randomUUID().replaceAll('-', '');
const target = new URL(database);
target.searchParams.set('options', `-c search_path=${schema},public`);
const client = new pg.Client({ connectionString: database, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
const directory = await mkdtemp(join(tmpdir(), 'aireg-candidate-check-'));
let created = false;
const originalPath = join(sourceDirectory, 'raw/eu-ai-act-oj-eng.html');
const amendmentPack = join(sourceDirectory, 'phase2');
const receiptPath = join(directory, 'original.json');

function run(script, args) {
  const command = spawnSync(process.execPath, [script, ...args], {
    env: { DATABASE_MIGRATION_URL: target.href, SOURCE_REVIEW_DATABASE_URL: target.href },
    encoding: 'utf8',
  });
  if (command.status !== 0) throw new Error(`Isolated CLI check failed: ${script}\n${command.stderr}`);
  return JSON.parse(command.stdout);
}

try {
  await client.connect();
  await client.query(`CREATE SCHEMA ${schema}`);
  created = true;
  await client.query(`SET search_path TO ${schema}, public`);
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of (await readdir(migrations)).filter((name) => /^\d+_.+\.sql$/.test(name) && !name.startsWith('001_')).sort()) {
    await client.query(await readFile(new URL(file, migrations), 'utf8'));
  }
  const receipt = parseOriginalSnapshot(await readFile(originalPath));
  await writeFile(receiptPath, JSON.stringify(receipt), { mode: 0o600 });
  assert.equal(run('scripts/ingest.mjs', [receiptPath]).version, currentOriginal.version);
  assert.equal(run('scripts/ingest.mjs', [receiptPath]).newlyEmbedded, 0);
  await verifyStoredCandidate(client, currentOriginal);
  assert.equal(await readReadyPacket(client), null);
  const { rows: [originalState] } = await client.query('SELECT version, generation FROM index_state');
  assert.deepEqual(originalState, { version: currentOriginal.version, generation: 1 });

  const fixture = JSON.parse(await readFile(new URL('../fixtures/cellar-discovery.json', import.meta.url)));
  await recordDiscovery(client, fixture, 'official');
  assert.equal(await readReadyPacket(client), null, 'An unattached metadata lead cannot create a PR');
  for (let runCount = 0; runCount < 2; runCount++) {
    const staged = run('scripts/stage-amendment.mjs', [originalPath, amendmentPack]);
    assert.deepEqual([staged.version, staged.checksum, staged.effectiveFrom, staged.status], [
      currentAmendment.version, currentAmendment.checksum, currentAmendment.indexEffectiveFrom, 'staged',
    ]);
  }
  const packet = await readReadyPacket(client);
  assert.deepEqual(packet.changes.map(({ provision }) => provision), currentAmendment.discovery.changedProvisions);
  await client.query(`
    UPDATE regulatory_passages SET evidence_title = 'tampered fixture title'
    WHERE version = $1 AND provision = 'art_113/default'
  `, [currentAmendment.version]);
  const comparisonOnly = await readReviewPackets(client, { celex: currentAmendment.source.celex, limit: 1 });
  assert.ok(buildReadyPacket(comparisonOnly), 'The visible changed excerpts alone cannot verify unchanged provenance');
  await assert.rejects(readReadyPacket(client), /Candidate passage text, identity or citation differs/);
  await client.query(`
    UPDATE regulatory_passages SET evidence_title = $2 WHERE version = $1 AND provision = 'art_113/default'
  `, [currentAmendment.version, currentOriginal.source.title]);

  const merge = { login: 'fixture-owner', number: 991, head: 'a'.repeat(40) };
  const vectors = JSON.stringify([1, ...Array(1535).fill(0)]);
  let modelCalls = 0;
  const prepare = (db, input) => prepareReviewedVectors(db, input, {
    embedBatch: async (passages) => {
      modelCalls++;
      return passages.map(() => vectors);
    },
  });
  // Force an actual failure after pointer/first-published writes inside publishVersion.
  await client.query(`
    CREATE FUNCTION fail_fixture_publication() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN RAISE EXCEPTION 'fixture audit insert failure'; END; $$;
    CREATE TRIGGER fail_fixture_publication BEFORE INSERT ON index_release_events
      FOR EACH ROW EXECUTE FUNCTION fail_fixture_publication();
  `);
  await assert.rejects(publishMergedPacket(client, packet, merge, { prepare }), /fixture audit insert failure/);
  assert.deepEqual((await client.query('SELECT version, generation FROM index_state')).rows[0], originalState);
  assert.equal((await client.query('SELECT first_published_at FROM index_releases WHERE version = $1',
    [currentAmendment.version])).rows[0].first_published_at, null);
  await client.query('DROP TRIGGER fail_fixture_publication ON index_release_events');
  const first = await publishMergedPacket(client, packet, merge, { prepare });
  assert.equal(first.status, 'published');
  assert.equal(first.embeddedPassages, 0, 'Retry must retain successfully prepared embeddings');
  const replayed = await publishMergedPacket(client, packet, merge, { prepare });
  assert.equal(replayed.status, 'already_published');
  assert.equal(replayed.embeddedPassages, 0);
  assert.equal(modelCalls, 1);
  const { rows: [prepared] } = await client.query(
    'SELECT first_published_at FROM index_releases WHERE version = $1', [currentAmendment.version],
  );
  assert.ok(prepared.first_published_at);
  assert.deepEqual((await client.query('SELECT version, generation FROM index_state')).rows[0],
    { version: currentAmendment.version, generation: 2 });
  assert.equal((await client.query('SELECT count(*)::int AS count FROM index_release_events')).rows[0].count, 2);
  assert.equal(await readReadyPacket(client), null);
  await publishVersion(client, { version: currentOriginal.version, expectedGeneration: 2, action: 'rollback',
    operator: 'fixture-owner', rationale: 'Isolated rollback simulation' });
  await assert.rejects(publishMergedPacket(client, packet, merge, { prepare }), /superseded or rolled back/);
  assert.equal((await client.query('SELECT version FROM index_state')).rows[0].version, currentOriginal.version);
  console.log('Source-verified automatic publication, failed publication rollback, retry without embeddings, single audit event and rollback replay protection passed');
} finally {
  try {
    if (created) await client.query(`DROP SCHEMA ${schema} CASCADE`);
  } finally {
    await client.end();
    await rm(directory, { recursive: true, force: true });
  }
}
