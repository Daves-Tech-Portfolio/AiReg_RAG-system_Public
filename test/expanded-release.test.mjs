import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import { buildExpandedPacket, expandedPacketPayload, publishExpandedPacket,
  readExpandedState, rollbackExpandedRelease } from '../lib/expanded-release.js';
import { EMBEDDING_MODEL } from '../lib/embedding.js';

const hash = text => createHash('sha256').update(text).digest('hex');
const migration = await readFile(new URL('../migrations/018_expanded_release.sql', import.meta.url), 'utf8');
const binding = process.env.AIREG_EXPANDED_RELEASE_TEST_DATABASE_URL;
const first = 'a'.repeat(64);
const second = 'b'.repeat(64);
const source = {
  id: 'eu-fixture', title: 'Official test instrument', jurisdiction: 'EU', authority: 'regulation',
  edition: 'Original Official Journal', publishedOn: '2024-07-12',
  canonicalUrl: 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng',
  captureUrl: 'https://publications.europa.eu/resource/cellar/fixture/DOC_1',
  format: 'eu-oj', bytes: 1234, sha256: 'c'.repeat(64), expected: { article: 1 },
};
const merge = number => ({ repositoryId: 123, number, head: String(number % 10).repeat(40),
  login: 'fixture-owner', id: 17 });
const rollback = expectedGeneration => ({ expectedGeneration, operator: 'fixture-owner', rationale: 'Restore audited predecessor' });

test('expanded packet bytes use recursive canonical JSON with an explicit trailing newline', () => {
  assert.equal(expandedPacketPayload({ z: [2, { y: true, a: null }], b: 'value' }),
    '{"b":"value","z":[2,{"a":null,"y":true}]}\n');
  assert.throws(() => expandedPacketPayload({ bad: undefined }), /Non-JSON/);
});

test('expanded release transactions against disposable PostgreSQL', { skip: !binding }, async t => {
  const target = new URL(binding);
  assert.ok(['127.0.0.1', 'localhost'].includes(target.hostname));
  assert.equal(target.pathname, '/expanded_release_test', 'Use only the dedicated disposable test database');
  const client = new pg.Client({ connectionString: binding });
  await client.connect();
  const { rows: [guard] } = await client.query("SELECT to_regclass('public.index_state') AS serving");
  assert.equal(guard.serving, null, 'Never reset a serving database');
  async function reset() {
    await client.query(`
      DROP TABLE IF EXISTS public.expanded_release_events, public.expanded_release_state CASCADE;
      DROP SCHEMA IF EXISTS corpus_stage CASCADE;
      CREATE EXTENSION IF NOT EXISTS vector;
      CREATE OR REPLACE FUNCTION public.index_storage_limit_bytes() RETURNS bigint
        LANGUAGE sql IMMUTABLE AS $$ SELECT 900000000::bigint $$;
      CREATE SCHEMA corpus_stage;
      CREATE TABLE corpus_stage.release (id text PRIMARY KEY, source_manifest jsonb NOT NULL);
      CREATE TABLE corpus_stage.payload (hash text PRIMARY KEY, body text NOT NULL);
      CREATE TABLE corpus_stage.membership (
        release_id text REFERENCES corpus_stage.release, source_id text, locator text, kind text,
        ordinal integer, citation_url text, payload_hash text REFERENCES corpus_stage.payload,
        PRIMARY KEY (release_id,source_id,locator,ordinal));
      CREATE TABLE corpus_stage.vector (payload_hash text REFERENCES corpus_stage.payload,
        model text, embedding vector, PRIMARY KEY(payload_hash,model));
    `);
    await client.query(migration);
  }
  async function stage(id = first, body = 'A precise official provision.') {
    const payloadHash = hash(body);
    await client.query('INSERT INTO corpus_stage.release VALUES ($1,$2)',
      [id, { profile: 'official-text-blocks-v1', purpose: 'Historical fixture', sources: [source] }]);
    await client.query('INSERT INTO corpus_stage.payload VALUES ($1,$2) ON CONFLICT DO NOTHING', [payloadHash, body]);
    await client.query('INSERT INTO corpus_stage.membership VALUES ($1,$2,$3,$4,1,$5,$6)',
      [id, source.id, 'art_4', 'article', source.canonicalUrl + '#art_4', payloadHash]);
    await client.query('INSERT INTO corpus_stage.vector VALUES ($1,$2,$3::vector) ON CONFLICT DO NOTHING',
      [payloadHash, EMBEDDING_MODEL, JSON.stringify([1, ...Array(1535).fill(0)])]);
  }
  try {
    await t.test('exact approval hides text, publishes once, preserves pointer on migration replay', async () => {
      await reset(); await stage();
      const packet = await buildExpandedPacket(client, first);
      assert.equal(packet.expectedGeneration, 0);
      assert.equal(packet.previousReleaseId, null);
      assert.deepEqual(packet.counts, { sources: 1, members: 1, payloads: 1 });
      assert.ok(!expandedPacketPayload(packet).includes('A precise official provision.'));
      const { packetSha256, ...unsigned } = packet;
      assert.equal(packetSha256, hash(expandedPacketPayload(unsigned).trimEnd()));
      assert.deepEqual(await publishExpandedPacket(client, packet, merge(1)),
        { status: 'published', releaseId: first, generation: 1 });
      assert.equal((await publishExpandedPacket(client, packet, merge(1))).status, 'already_published');
      await client.query(migration);
      assert.deepEqual(await readExpandedState(client), { releaseId: first, generation: 1 });
      assert.equal((await client.query('SELECT count(*)::int AS n FROM public.expanded_release_events')).rows[0].n, 1);
      await assert.rejects(client.query('UPDATE public.expanded_release_events SET operator = $1', ['other']), /append-only/);
      await assert.rejects(client.query('DELETE FROM public.expanded_release_events'), /append-only/);
      await assert.rejects(client.query('TRUNCATE public.expanded_release_events'), /append-only/);
    });

    await t.test('packet tampering, same merge rebinding and stale generations fail closed', async () => {
      await reset(); await stage(); await stage(second, 'Second official provision.');
      const packet = await buildExpandedPacket(client, first);
      const stale = await buildExpandedPacket(client, second);
      await assert.rejects(publishExpandedPacket(client, { ...packet, counts: { ...packet.counts, members: 2 } }, merge(1)), /packet changed/);
      await publishExpandedPacket(client, packet, merge(1));
      await assert.rejects(publishExpandedPacket(client, stale, merge(2)), /generation is stale/);
      await assert.rejects(publishExpandedPacket(client, packet, { ...merge(1), id: 99 }), /different packet or owner/);
      assert.deepEqual(await readExpandedState(client), { releaseId: first, generation: 1 });
    });

    await t.test('changed body, citation, manifest and membership are rejected after packet build', async () => {
      for (const mutation of [
        "UPDATE corpus_stage.payload SET body = 'altered body'",
        "UPDATE corpus_stage.membership SET citation_url = 'https://example.test/wrong'",
        "UPDATE corpus_stage.release SET source_manifest = jsonb_set(source_manifest,'{sources,0,sha256}',to_jsonb(repeat('d',64)))",
        "UPDATE corpus_stage.membership SET locator = 'art_5'",
      ]) {
        await reset(); await stage();
        const packet = await buildExpandedPacket(client, first);
        await client.query(mutation);
        await assert.rejects(publishExpandedPacket(client, packet, merge(1)));
        assert.deepEqual(await readExpandedState(client), { releaseId: null, generation: 0 });
      }
    });

    await t.test('missing/incompatible/zero/wrong-dimension vectors and incomplete sections fail', async () => {
      for (const mutation of [
        'DELETE FROM corpus_stage.vector',
        "UPDATE corpus_stage.vector SET model = 'other-model'",
        "UPDATE corpus_stage.vector SET embedding = ('[' || repeat('0,',1535) || '0]')::vector",
        "UPDATE corpus_stage.vector SET embedding = '[1,0]'::vector",
        'UPDATE corpus_stage.membership SET ordinal = 2',
        "UPDATE corpus_stage.membership SET kind = 'recital'",
      ]) {
        await reset(); await stage(); await client.query(mutation);
        await assert.rejects(buildExpandedPacket(client, first));
      }
    });

    await t.test('audit insertion failure rolls back atomically and exact retry succeeds', async () => {
      await reset(); await stage();
      const packet = await buildExpandedPacket(client, first);
      await client.query(`CREATE OR REPLACE FUNCTION public.fail_expanded_fixture() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'fixture audit failure'; END; $$;
        CREATE TRIGGER fail_expanded_fixture BEFORE INSERT ON public.expanded_release_events
          FOR EACH ROW EXECUTE FUNCTION public.fail_expanded_fixture()`);
      await assert.rejects(publishExpandedPacket(client, packet, merge(1)), /fixture audit failure/);
      assert.deepEqual(await readExpandedState(client), { releaseId: null, generation: 0 });
      await client.query('DROP TRIGGER fail_expanded_fixture ON public.expanded_release_events');
      assert.equal((await publishExpandedPacket(client, packet, merge(1))).status, 'published');
    });

    await t.test('storage ceiling rejection and post-write check preserve prior state', async () => {
      for (const failAt of [1, 2]) {
        await reset(); await stage();
        const packet = await buildExpandedPacket(client, first);
        let checks = 0;
        const bounded = { query: (sql, values) => {
          if (sql.includes('pg_database_size') && ++checks === failAt) {
            return Promise.resolve({ rows: [{ bytes: '900000001', limit: '900000000' }] });
          }
          return client.query(sql, values);
        } };
        await assert.rejects(publishExpandedPacket(bounded, packet, merge(1)), /storage ceiling/);
        assert.deepEqual(await readExpandedState(client), { releaseId: null, generation: 0 });
        assert.equal((await client.query('SELECT count(*)::int AS n FROM public.expanded_release_events')).rows[0].n, 0);
      }
    });

    await t.test('rollback restores audited predecessor or null and forbids replay after rollback/supersession', async () => {
      await reset(); await stage(); await stage(second, 'Second official provision.');
      const packet = await buildExpandedPacket(client, first);
      await publishExpandedPacket(client, packet, merge(1));
      const next = await buildExpandedPacket(client, second);
      await publishExpandedPacket(client, next, merge(2));
      await assert.rejects(publishExpandedPacket(client, packet, merge(1)), /superseded/);
      await assert.rejects(rollbackExpandedRelease(client, rollback(1)), /generation changed/);
      assert.deepEqual(await rollbackExpandedRelease(client, rollback(2)),
        { status: 'rolled_back', releaseId: first, generation: 3 });
      await assert.rejects(publishExpandedPacket(client, next, merge(2)), /rolled back/);
      await reset(); await stage();
      const initial = await buildExpandedPacket(client, first);
      await publishExpandedPacket(client, initial, merge(1));
      assert.deepEqual(await rollbackExpandedRelease(client, rollback(1)),
        { status: 'rolled_back', releaseId: null, generation: 2 });
      await assert.rejects(publishExpandedPacket(client, initial, merge(1)), /rolled back/);
    });

    await t.test('rollback refuses altered previous evidence', async () => {
      await reset(); await stage(); await stage(second, 'Second official provision.');
      await publishExpandedPacket(client, await buildExpandedPacket(client, first), merge(1));
      await publishExpandedPacket(client, await buildExpandedPacket(client, second), merge(2));
      await client.query('UPDATE corpus_stage.payload SET body = $1 WHERE hash = $2', ['tampered', hash('A precise official provision.')]);
      await assert.rejects(rollbackExpandedRelease(client, rollback(2)));
      assert.deepEqual(await readExpandedState(client), { releaseId: second, generation: 2 });
    });

    await t.test('scoped release role can validate/publish without modifying staged evidence', async () => {
      await reset(); await stage();
      const role = 'expanded_release_fixture_role';
      await client.query(`CREATE ROLE ${role} NOLOGIN;
        GRANT USAGE ON SCHEMA corpus_stage TO ${role};
        GRANT SELECT ON ALL TABLES IN SCHEMA corpus_stage TO ${role};
        GRANT SELECT ON public.expanded_release_state, public.expanded_release_events TO ${role};
        GRANT UPDATE (release_id,generation,published_at) ON public.expanded_release_state TO ${role};
        GRANT INSERT ON public.expanded_release_events TO ${role}`);
      try {
        await client.query(`SET ROLE ${role}`);
        await assert.rejects(client.query("UPDATE corpus_stage.payload SET body = 'denied'"), /permission denied/);
        await assert.rejects(client.query('DELETE FROM public.expanded_release_events'), /permission denied/);
        const packet = await buildExpandedPacket(client, first);
        assert.equal((await publishExpandedPacket(client, packet, merge(1))).status, 'published');
        assert.equal((await rollbackExpandedRelease(client, rollback(1))).releaseId, null);
      } finally {
        await client.query('RESET ROLE');
        await client.query(`DROP OWNED BY ${role}; DROP ROLE ${role}`);
      }
    });

    await t.test('two concurrent approvals cannot publish from the same expected generation', async () => {
      await reset(); await stage(); await stage(second, 'Second official provision.');
      const one = await buildExpandedPacket(client, first);
      const two = await buildExpandedPacket(client, second);
      const other = new pg.Client({ connectionString: binding }); await other.connect();
      try {
        const result = await Promise.allSettled([
          publishExpandedPacket(client, one, merge(1)), publishExpandedPacket(other, two, merge(2)),
        ]);
        assert.equal(result.filter(value => value.status === 'fulfilled').length, 1);
        assert.equal(result.filter(value => value.status === 'rejected').length, 1);
        assert.equal((await readExpandedState(client)).generation, 1);
      } finally { await other.end(); }
    });
  } finally {
    await client.query('DROP TABLE IF EXISTS public.expanded_release_events, public.expanded_release_state CASCADE');
    await client.query('DROP SCHEMA IF EXISTS corpus_stage CASCADE');
    await client.end();
  }
});
