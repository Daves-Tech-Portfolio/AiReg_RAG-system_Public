import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { consolidatedEuAiAct, retrieveCorpus } from '../lib/corpus-retrieval.js';
import { digest } from '../lib/staged-corpus.mjs';
import { EMBEDDING_MODEL } from '../lib/embedding.js';

const binding = process.env.AIREG_HYBRID_FUSION_TEST_DATABASE_URL;

test('hybrid combines provision ranks and retains sector sources for broad AI scenarios', { skip: !binding }, async () => {
  const url = new URL(binding);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.equal(url.pathname, '/expanded_fusion_test');
  const client = new pg.Client({ connectionString: binding }); await client.connect();
  const release = 'a'.repeat(64);
  const vector = (x, y) => JSON.stringify([x, y, ...Array(1534).fill(0)]);
  const rows = [
    { locator: 'art_1', ordinal: 1, body: 'An unrelated introductory paragraph.', vector: vector(1, 0) },
    { locator: 'art_1', ordinal: 2, body: 'Saffron.', vector: vector(0, 1) },
    { locator: 'art_2', ordinal: 1, body: 'Saffron.', vector: vector(0.8, 0.6) },
  ];
  try {
    assert.equal((await client.query("SELECT to_regclass('public.index_state') AS serving")).rows[0].serving, null);
    await client.query(`CREATE EXTENSION IF NOT EXISTS vector; CREATE SCHEMA corpus_stage;
      CREATE TABLE corpus_stage.release(id text PRIMARY KEY, source_manifest jsonb NOT NULL);
      CREATE TABLE corpus_stage.payload(hash text PRIMARY KEY,body text NOT NULL);
      CREATE TABLE corpus_stage.membership(release_id text,source_id text,locator text,kind text,ordinal int,
        citation_url text,payload_hash text,PRIMARY KEY(release_id,source_id,locator,ordinal));
      CREATE TABLE corpus_stage.vector(payload_hash text,model text,embedding vector(1536),PRIMARY KEY(payload_hash,model));`);
    const fixtureSource = (id, title, jurisdiction, extra = {}) =>
      ({ id, title, jurisdiction, edition: 'Fixture edition', publishedOn: '2024-01-01', ...extra });
    await client.query('INSERT INTO corpus_stage.release VALUES($1,$2)', [release, { sources: [
      fixtureSource('eu-synthetic', 'Synthetic ranking fixture', 'EU'),
      fixtureSource(consolidatedEuAiAct, 'Synthetic Artificial Intelligence Act', 'EU',
        { publishedOn: '2026-07-27', format: 'eu-consolidated' }),
      fixtureSource('au-synthetic-ai', 'Synthetic Artificial Intelligence Act', 'AU'),
      fixtureSource('au-synthetic-telecom', 'Synthetic marketing rules', 'AU', { sectors: ['telecom'] }),
    ] }]);
    // Repeated wording in distinct provisions must still have independent vectors;
    // suffixes distinguish the stored payloads without changing keyword frequency.
    rows[2].body = 'Saffron. A separate provision.';
    rows.push(
      ...['one', 'two', 'three', 'four'].map((word, index) => ({
        source: 'au-synthetic-ai', locator: 'art_' + (index + 1), ordinal: 1,
        body: 'An AI assistant for a telecom network may send marketing texts. Clause ' + word + '.',
        vector: vector(1, 0),
      })),
      { source: consolidatedEuAiAct, locator: 'art_6', ordinal: 1,
        body: 'General AI classification for loan tools and safety components.', vector: vector(1, 0) },
      { source: consolidatedEuAiAct, locator: 'anx_III', ordinal: 1,
        body: 'AI use cases for deciding whether a customer qualifies for a loan.', vector: vector(1, 0) },
      { source: consolidatedEuAiAct, locator: 'anx_III', ordinal: 2,
        body: 'AI used to evaluate the creditworthiness of natural persons.', vector: vector(0, 1) },
      { source: 'au-synthetic-telecom', locator: 'sec_1', ordinal: 1,
        body: 'Commercial electronic messages require consent.', vector: vector(0, 1) },
    );
    for (const row of rows) {
      await client.query('INSERT INTO corpus_stage.payload VALUES($1,$2)', [digest(row.body), row.body]);
      await client.query('INSERT INTO corpus_stage.membership VALUES($1,$2,$3,$4,$5,$6,$7)',
        [release, row.source ?? 'eu-synthetic', row.locator, 'article', row.ordinal,
          'https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng#' + row.locator, digest(row.body)]);
      await client.query('INSERT INTO corpus_stage.vector VALUES($1,$2,$3::vector)',
        [digest(row.body), EMBEDDING_MODEL, row.vector]);
    }
    let embeddings = 0;
    const result = await retrieveCorpus(client, release,
      { query: 'saffron', jurisdiction: 'EU', asOf: '2025-01-01', mode: 'all', limit: 2 }, {
        embedQuery: async () => { embeddings++; return [vector(1, 0)]; },
      });
    const ranked = method => result.hits.filter(row => row.method === method);
    assert.deepEqual(ranked('dense').map(row => [row.hit.locator, row.hit.ordinal]), [['art_1', 1], ['art_2', 1]]);
    assert.deepEqual(ranked('lexical').map(row => [row.hit.locator, row.hit.ordinal]), [['art_1', 2], ['art_2', 1]]);
    assert.deepEqual(ranked('hybrid').map(row => row.hit.locator), ['art_1', 'art_2']);
    assert.ok(Math.abs(ranked('hybrid')[0].hit.score - 2 / 61) < 1e-12);
    assert.ok(Math.abs(ranked('hybrid')[1].hit.score - 2 / 62) < 1e-12);
    assert.equal(embeddings, 1);

    for (const mode of ['lexical', 'hybrid']) {
      const scenario = await retrieveCorpus(client, release, {
        query: 'Our telecom network uses an AI assistant to send marketing texts.',
        jurisdiction: 'AU', asOf: '2025-01-01', mode, limit: 3,
      }, { embedQuery: async () => [vector(1, 0)] });
      assert.deepEqual(scenario.hits.map(row => row.hit.source_id),
        ['au-synthetic-ai', 'au-synthetic-ai', 'au-synthetic-telecom']);

      const loanScenario = { query: 'We use AI to decide who qualifies for a loan in France.',
        jurisdiction: 'EU', asOf: '2026-12-11', mode, limit: 2 };
      const options = { embedQuery: async () => [vector(1, 0)] };
      const { hits: [first] } = await retrieveCorpus(client, release, loanScenario, options);
      assert.equal(first.hit.locator, 'anx_III');
      assert.equal(first.hit.ordinal, 2);

      const exact = await retrieveCorpus(client, release, {
        ...loanScenario, query: 'What does the AI Act Article 6 say about AI loan decisions?',
      }, options);
      assert.equal(exact.hits[0].hit.locator, 'art_6');
    }
  } finally {
    await client.query('DROP SCHEMA IF EXISTS corpus_stage CASCADE'); await client.end();
  }
});
