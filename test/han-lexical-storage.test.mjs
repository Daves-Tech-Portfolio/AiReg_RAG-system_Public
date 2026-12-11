import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { hanQueryBigrams, retrieveCorpus } from '../lib/corpus-retrieval.js';
import { digest } from '../lib/staged-corpus.mjs';
import { EMBEDDING_MODEL } from '../lib/embedding.js';

const binding = process.env.AIREG_HAN_LEXICAL_TEST_DATABASE_URL;

test('Han query terms are bounded, unique code-point pairs confined to each text run', () => {
  assert.deepEqual(hanQueryBigrams('Personal information 個人情報'), ['個人', '人情', '情報']);
  assert.deepEqual(hanQueryBigrams('个人，信息 个人'), ['个人', '信息']);
  assert.deepEqual(hanQueryBigrams('的 A Article 4'), []);
  assert.deepEqual(hanQueryBigrams('𠀀𠀁𠀂'), ['𠀀𠀁', '𠀁𠀂']);
  assert.equal(hanQueryBigrams(Array.from({ length: 200 }, (_, i) => String.fromCodePoint(0x4e00 + i)).join('')).length, 64);
});

test('native Han lexical queries match words inside paragraphs without embeddings or scope/date leakage', { skip: !binding }, async () => {
  const url = new URL(binding);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.equal(url.pathname, '/expanded_han_test');
  const client = new pg.Client({ connectionString: binding }); await client.connect();
  const release = 'a'.repeat(64);
  const sources = [
    { id: 'cn-synthetic', jurisdiction: 'CN', publishedOn: '2023-01-01', authority: 'administrative_measures' },
    { id: 'cn-future', jurisdiction: 'CN', publishedOn: '2027-01-01', authority: 'administrative_measures' },
    { id: 'eu-synthetic', jurisdiction: 'EU', publishedOn: '2023-01-01', authority: 'regulation' },
  ].map(source => ({ ...source, title: 'Synthetic lexical fixture', edition: 'Synthetic edition' }));
  const rows = [
    ['cn-synthetic', 'art_1', '服务提供者应当依法保护个人信息安全。'],
    ['cn-synthetic', 'art_2', '本条规定公开一般信息。'],
    ['cn-synthetic', 'art_3', 'Accountability records and responsibility.'],
    ['cn-future', 'art_4', '未来版本要求保护个人信息。'],
    ['eu-synthetic', 'art_5', '独立测试保护个人信息的地域边界。'],
  ];
  try {
    assert.equal((await client.query("SELECT to_regclass('public.index_state') AS serving")).rows[0].serving, null);
    await client.query(`CREATE EXTENSION IF NOT EXISTS vector; CREATE SCHEMA corpus_stage;
      CREATE TABLE corpus_stage.release(id text PRIMARY KEY,source_manifest jsonb NOT NULL);
      CREATE TABLE corpus_stage.payload(hash text PRIMARY KEY,body text NOT NULL);
      CREATE TABLE corpus_stage.membership(release_id text,source_id text,locator text,kind text,ordinal int,
        citation_url text,payload_hash text,PRIMARY KEY(release_id,source_id,locator,ordinal));
      CREATE TABLE corpus_stage.vector(payload_hash text,model text,embedding vector(1536),PRIMARY KEY(payload_hash,model));`);
    await client.query('INSERT INTO corpus_stage.release VALUES($1,$2)', [release, { sources }]);
    for (const [source, locator, body] of rows) {
      await client.query('INSERT INTO corpus_stage.payload VALUES($1,$2)', [digest(body), body]);
      await client.query('INSERT INTO corpus_stage.membership VALUES($1,$2,$3,$4,1,$5,$6)',
        [release, source, locator, 'article', 'https://example.test/' + source + '#' + locator, digest(body)]);
    }
    const read = options => retrieveCorpus(client, release, {
      query: '个人信息', jurisdiction: 'CN', asOf: '2025-01-01', mode: 'lexical', limit: 5, ...options,
    }, { embedQuery: () => assert.fail('Lexical retrieval must never embed') });
    const literal = await read();
    assert.equal(literal.hits[0]?.hit.locator, 'art_1');
    assert.ok(literal.hits.every(row => row.hit.source_id === 'cn-synthetic'));
    assert.equal((await read({ query: '如何保护个人信息？' })).hits[0]?.hit.locator, 'art_1');
    assert.deepEqual((await read({ query: '星际航行' })).hits, []);
    assert.deepEqual((await read({ query: '个' })).hits, []);
    assert.deepEqual((await read({ query: 'accountability' })).hits.map(row => row.hit.locator), ['art_3']);
    assert.equal((await read({ asOf: '2020-01-01' })).reason, 'no_eligible_sources');
    assert.equal((await read({ sourceId: 'cn-future' })).reason, 'no_eligible_sources');
    assert.equal((await read({ authority: 'statute' })).reason, 'no_eligible_sources');
    const other = await read({ jurisdiction: 'EU' });
    assert.ok(other.hits.length > 0);
    assert.ok(other.hits.every(row => row.hit.source_id === 'eu-synthetic'));
    assert.ok(literal.hits.every(row => row.hit.hash === digest(row.hit.body)));
    // The same lexical signal is available to Hybrid; vectors and the query
    // embedding below are deterministic fixtures, with no network provider.
    const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
    for (const [, , body] of rows) await client.query('INSERT INTO corpus_stage.vector VALUES($1,$2,$3::vector)',
      [digest(body), EMBEDDING_MODEL, vector]);
    const embedded = [];
    const hybrid = await retrieveCorpus(client, release, {
      query: '个人信息', semanticQuery: '如何保护个人信息？', jurisdiction: 'CN',
      asOf: '2025-01-01', mode: 'hybrid', limit: 5,
    }, { embedQuery: async values => { embedded.push(values); return [vector]; } });
    assert.equal(hybrid.hits[0]?.hit.locator, 'art_1');
    assert.deepEqual(embedded, [['如何保护个人信息？']]);
    assert.ok(hybrid.hits.every(row => row.hit.source_id === 'cn-synthetic'));
  } finally {
    await client.query('DROP SCHEMA IF EXISTS corpus_stage CASCADE'); await client.end();
  }
});
