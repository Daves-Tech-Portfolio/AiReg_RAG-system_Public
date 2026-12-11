import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { recordDiscovery, rejectCandidate } from '../lib/source-review.js';

const connectionString = process.env.DATABASE_MIGRATION_URL;
if (!connectionString || !['127.0.0.1', 'localhost'].includes(new URL(connectionString).hostname)) {
  throw new Error('Review storage checks require an isolated local database');
}
const fixture = JSON.parse(await readFile(new URL('../fixtures/cellar-discovery.json', import.meta.url), 'utf8'));
const migration = await readFile(new URL('../migrations/003_source_review.sql', import.meta.url), 'utf8');
const schema = 'review_check_' + randomUUID().replaceAll('-', '');
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
await client.connect();
try {
  await client.query(`CREATE SCHEMA ${schema}`);
  await client.query(`SET search_path TO ${schema}`);
  await client.query(migration);

  const first = await recordDiscovery(client, fixture, 'fixture');
  assert.equal(first.candidates, 1);
  assert.equal(first.duplicates, 1);
  assert.equal(first.newCandidates, 1);
  const { rows: pending } = await client.query('SELECT celex, official_urls, status FROM source_candidates');
  assert.equal(pending.length, 1);
  assert.equal(pending[0].status, 'pending_review');
  assert.equal(pending[0].official_urls.length, 2);
  await rejectCandidate(client, pending[0].celex, 'fixture reviewer', 'Synthetic review decision');
  await assert.rejects(rejectCandidate(client, pending[0].celex, 'fixture reviewer', 'Duplicate decision'), /already reviewed/);
  const replay = await recordDiscovery(client, fixture, 'fixture');
  assert.equal(replay.newCandidates, 0);
  const { rows: after } = await client.query('SELECT status, first_check, last_check FROM source_candidates');
  assert.deepEqual(after, [{ status: 'rejected', first_check: first.id, last_check: replay.id }]);
  const { rows: events } = await client.query('SELECT action, reviewer, reason FROM source_review_events');
  assert.deepEqual(events, [{ action: 'reject', reviewer: 'fixture reviewer', reason: 'Synthetic review decision' }]);
  const conflict = structuredClone(fixture);
  conflict.observations[1].relationship = 'corrects';
  conflict.observations[2].relationship = 'corrects';
  await assert.rejects(recordDiscovery(client, conflict, 'fixture'), /identity changed/);
  const { rows: checks } = await client.query('SELECT status FROM source_checks');
  assert.deepEqual(checks, [{ status: 'completed' }, { status: 'completed' }]);
  assert.equal((await client.query(
    'SELECT count(*)::int AS count FROM public.regulatory_documents WHERE version LIKE $1',
    [pending[0].celex + '%'],
  )).rows[0].count, 0);
  console.log('Discovery dedupe, rejection audit, replay stability and separation from searchable versions passed');
} finally {
  try {
    await client.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  } finally {
    await client.end();
  }
}
