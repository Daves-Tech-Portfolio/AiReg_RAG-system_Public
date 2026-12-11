import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import registry from './fixtures/expanded-source-metadata.json' with { type: 'json' };
import { explicitCorpusLocators, retrieveCorpus } from '../lib/corpus-retrieval.js';
import { digest } from '../lib/staged-corpus.mjs';
import { EMBEDDING_MODEL } from '../lib/embedding.js';

const binding = process.env.AIREG_EXACT_LOCATOR_TEST_DATABASE_URL;
test('explicit references retain parent keys, list order and a bounded count', () => {
  assert.deepEqual(explicitCorpusLocators('Articles 28(2), 17 and 31; Section 71A(1).'),
    ['art_28', 'art_17', 'art_31', 'sec_71A']);
  assert.deepEqual(explicitCorpusLocators('2025 safeguards and 99 records'), []);
  assert.equal(explicitCorpusLocators('Articles ' + Array.from({ length: 20 }, (_, index) => index + 1).join(', ')).length, 10);
});
test('unambiguous named locators survive ranked limits without crossing instruments or dates', { skip: !binding }, async () => {
  const url = new URL(binding);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.equal(url.pathname, '/expanded_locator_test');
  const client = new pg.Client({ connectionString: binding }); await client.connect();
  const release = 'a'.repeat(64);
  const ai = 'eu-ai-act-32024r1689-oj-en', gdpr = 'eu-gdpr-32016r0679-oj-en', uk = 'uk-dpa-2018-enacted';
  const vector = (x, y) => JSON.stringify([x, y, ...Array(1534).fill(0)]);
  const rows = [
    [ai, 'art_17', 'An assigned obligation in a synthetic fixture.', vector(0, 1)],
    [ai, 'art_28', 'Another assigned obligation in a synthetic fixture.', vector(0, 1)],
    [gdpr, 'art_17', 'Safeguards safeguards: a different synthetic instrument.', vector(1, 0)],
    [gdpr, 'art_28', 'A distinct data-protection synthetic paragraph.', vector(0, 1)],
    [uk, 'sec_71', 'An assigned UK synthetic obligation.', vector(0, 1)],
    ...Array.from({ length: 6 }, (_, index) => [ai, `art_${index + 80}`,
      `Safeguards safeguards safeguards AI Act Article synthetic distractor ${index}.`, vector(1, 0)]),
  ];
  try {
    assert.equal((await client.query("SELECT to_regclass('public.index_state') AS serving")).rows[0].serving, null);
    await client.query(`CREATE EXTENSION IF NOT EXISTS vector; CREATE SCHEMA corpus_stage;
      CREATE TABLE corpus_stage.release(id text PRIMARY KEY,source_manifest jsonb NOT NULL);
      CREATE TABLE corpus_stage.payload(hash text PRIMARY KEY,body text NOT NULL);
      CREATE TABLE corpus_stage.membership(release_id text,source_id text,locator text,kind text,ordinal int,
        citation_url text,payload_hash text,PRIMARY KEY(release_id,source_id,locator,ordinal));
      CREATE TABLE corpus_stage.vector(payload_hash text,model text,embedding vector(1536),PRIMARY KEY(payload_hash,model));`);
    await client.query('INSERT INTO corpus_stage.release VALUES($1,$2)', [release, {
      sources: [ai, gdpr, uk].map(id => ({ ...registry.sources.find(source => source.id === id),
        title: 'Synthetic routing fixture', edition: 'Synthetic edition' })),
    }]);
    for (const [id, locator, text, embedding] of rows) {
      await client.query('INSERT INTO corpus_stage.payload VALUES($1,$2)', [digest(text), text]);
      await client.query('INSERT INTO corpus_stage.membership VALUES($1,$2,$3,$4,1,$5,$6)',
        [release, id, locator, 'article', 'https://example.test/' + id + '#' + locator, digest(text)]);
      await client.query('INSERT INTO corpus_stage.vector VALUES($1,$2,$3::vector)', [digest(text), EMBEDDING_MODEL, embedding]);
    }
    let embeddingCalls = 0;
    const read = input => retrieveCorpus(client, release,
      { query: 'AI Act Article 17 safeguards', jurisdiction: 'EU', asOf: '2025-01-01', mode: 'lexical', limit: 1, ...input }, {
        embedQuery: async () => { embeddingCalls++; return [vector(1, 0)]; },
      });
    for (const mode of ['lexical', 'hybrid', 'vector']) {
      const result = await read({ mode });
      assert.deepEqual(result.hits.map(row => [row.hit.source_id, row.hit.locator]), [[ai, 'art_17']]);
    }
    assert.equal(embeddingCalls, 2);
    const unindexed = await read({ query: 'AI Act Article 999 safeguards', mode: 'hybrid' });
    assert.equal(unindexed.reason, 'locator_not_indexed');
    assert.deepEqual(unindexed.hits, []);
    assert.deepEqual(unindexed.requestedLocators, ['art_999']);
    assert.deepEqual(unindexed.missingLocators, ['art_999']);
    assert.equal(embeddingCalls, 2);
    const partial = await read({ query: 'AI Act Articles 17 and 999 safeguards', limit: 2 });
    assert.equal(partial.reason, null);
    assert.equal(partial.hits[0].hit.locator, 'art_17');
    assert.deepEqual(partial.requestedLocators, ['art_17', 'art_999']);
    assert.deepEqual(partial.missingLocators, ['art_999']);
    const pair = await read({ query: 'AI Act Articles 28 and 17 safeguards', limit: 2 });
    assert.deepEqual(pair.hits.map(row => row.hit.locator), ['art_28', 'art_17']);
    const ukRead = await read({ query: 'Section 71 safeguards', sourceId: uk, jurisdiction: 'GB' });
    assert.deepEqual(ukRead.hits.map(row => row.hit.locator), ['sec_71']);
    const wrongKind = await read({ query: 'Article 71 safeguards', sourceId: uk, jurisdiction: 'GB' });
    assert.equal(wrongKind.reason, 'locator_not_indexed');
    assert.deepEqual(wrongKind.missingLocators, ['art_71']);
    assert.equal((await read({ asOf: '2020-01-01' })).reason, 'no_eligible_sources');
    assert.equal((await read({ authority: 'statute' })).reason, 'no_eligible_sources');
    const prior = embeddingCalls;
    const conflict = await read({ query: 'GDPR Article 17 safeguards', sourceId: ai, mode: 'hybrid' });
    assert.equal(conflict.reason, 'instrument_outside_scope');
    assert.deepEqual(conflict.hits, []); assert.equal(embeddingCalls, prior);
    const ambiguous = await read({ query: 'AI Act Article 17 and GDPR Article 28 safeguards', limit: 10 });
    assert.ok(ambiguous.hits.every(row => row.hit.locator_position === null));
    assert.deepEqual(ambiguous.requestedLocators, []);
  } finally {
    await client.query('DROP SCHEMA IF EXISTS corpus_stage CASCADE'); await client.end();
  }
});
