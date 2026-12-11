import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Readable } from 'node:stream';
import pg from 'pg';
import handleSearch from '../api/search.js';
import { searchWithContext } from '../lib/search.js';

const token = 'synthetic-agent-search-token-for-tests-only';
const version = '32024R1689-oj-en-2024-07-12';
const prompt = 'PRIVATE_SCENARIO: How should our support team prepare AI literacy training?';
const query = 'Article 4 AI literacy';
const body = { query, semanticQuery: prompt, jurisdiction: 'EU', mode: 'hybrid',
  fallback: 'lexical', limit: 3, asOf: '2025-02-02', version };
const headers = { authorization: `Bearer ${token}`, 'content-type': 'application/json',
  'x-vercel-forwarded-for': '192.0.2.30' };

function environment(t) {
  const values = { VERCEL_ENV: 'production', INDEX_AGENT_SEARCH_TOKEN: token,
    INDEX_ADMISSION_SECRET: 'synthetic-admission-secret-for-tests-only', DATABASE_URL: 'postgres://fixture.invalid',
    INDEX_OTEL_TRACES_ENDPOINT: '', INDEX_OTEL_INGEST_TOKEN: '', WRANGLEAI_API_KEY: 'synthetic-model-key' };
  const original = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
}

async function invoke(request = {}) {
  const response = { statusCode: 200, headers: {},
    setHeader(key, value) { this.headers[key] = value; },
    end(value) { this.body = JSON.parse(value); } };
  await handleSearch({ method: 'POST', url: '/api/search', headers, body, ...request }, response);
  return response;
}

function storage(t, { compatible = true, admitted = true, databaseError = false } = {}) {
  const calls = [];
  t.mock.method(pg.Pool.prototype, 'query', async (sql, params) => {
    calls.push({ sql, params });
    if (sql.includes('admit_index_request')) return { rows: [{ admitted }] };
    if (databaseError) throw new Error('private database error');
    if (sql.includes('pending_official AS')) return { rows: [{ generation: 8, resolvedVersion: version }] };
    if (sql.includes('AS compatible')) return { rows: [{ retired: false, compatible }] };
    if (sql.includes('index_vector_retirements')) return { rows: [] };
    if (sql.includes('SELECT generation FROM index_state')) return { rows: [{ generation: 8 }] };
    if (sql.includes('WITH terms AS') || sql.includes('embedding <=>') || sql.includes('p.provision = ANY')) return { rows: [{
      provision: 'art_4', version, indexVersion: version, indexGeneration: 8,
      text: 'Official fixture quotation', url: 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng#art_4',
    }] };
    assert.fail('Unexpected fixture query');
  });
  return calls;
}

function provider(t, { fails = false } = {}) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    assert.equal(url, 'https://gateway.wrangleai.com/v1/embeddings');
    requests.push({ url, body: JSON.parse(options.body) });
    if (fails) throw new Error(prompt);
    return new Response(JSON.stringify({ data: [{ index: 0, embedding: [1, ...Array(1535).fill(0)] }] }), {
      headers: { 'content-type': 'application/json' },
    });
  });
  return requests;
}

test('POST requires its dedicated server token before reading the body or accessing storage/provider', async t => {
  environment(t);
  t.mock.method(pg.Pool.prototype, 'query', () => assert.fail('Unauthorized storage access'));
  t.mock.method(globalThis, 'fetch', () => assert.fail('Unauthorized provider access'));
  for (const authorization of [undefined, '', 'Bearer short', `Bearer ${'x'.repeat(513)}`,
    'Basic ' + token, 'Bearer ' + 'x'.repeat(token.length), ['Bearer ' + token]]) {
    const request = { method: 'POST', url: '/api/search', headers: { ...headers, authorization } };
    Object.defineProperty(request, 'body', { enumerable: true, get() { assert.fail('Unauthorized body read'); } });
    const response = { setHeader() {}, end(value) { this.body = JSON.parse(value); } };
    await handleSearch(request, response);
    assert.equal(response.statusCode, 401);
    assert.equal(response.body.error, 'agent_search_unauthorized');
  }
  delete process.env.INDEX_AGENT_SEARCH_TOKEN;
  assert.equal((await invoke()).statusCode, 503);
  process.env.INDEX_AGENT_SEARCH_TOKEN = 'short';
  assert.equal((await invoke()).body.error, 'agent_search_not_configured');
});

test('authorized POST embeds the real prompt, retains canonical lexical SQL and does not echo/log either secret', async t => {
  environment(t);
  const calls = storage(t);
  const requests = provider(t);
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  t.mock.method(console, 'log', (...args) => logs.push(args));
  const response = await invoke();
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.contract, 'index.evidence.v1');
  assert.equal(response.body.mode, 'hybrid');
  assert.equal(response.body.evidence[0].indexGeneration, 8);
  assert.deepEqual(requests.map(value => value.body.input), [[prompt]]);
  assert.equal(requests[0].body.model, 'text-embedding-3-small');
  const ranked = calls.find(value => value.sql.includes('WITH terms AS'));
  assert.equal(ranked.params[2], query);
  assert.equal(JSON.stringify(calls).includes(prompt), false);
  assert.equal(JSON.stringify({ response, logs }).includes(prompt), false);
  assert.equal(JSON.stringify({ response, logs }).includes(token), false);
  assert.deepEqual(calls.filter(value => value.sql.includes('admit_index_request')).map(value =>
    [value.params[0], value.params[2], value.params[3]]), [['vector', 30, 5]]);
});

test('POST lexical mode uses the canonical query with no embedding, and plain vector uses semantic input', async t => {
  environment(t);
  const calls = storage(t);
  const requests = provider(t);
  const lexical = await invoke({ body: { ...body, query: 'training responsibilities', mode: 'lexical', fallback: undefined } });
  assert.equal(lexical.statusCode, 200);
  assert.equal(lexical.body.mode, 'lexical');
  assert.equal(requests.length, 0);
  assert.equal(calls.find(value => value.sql.includes('WITH terms AS')).params[2], 'training responsibilities');
  const vector = await invoke({ body: { ...body, mode: 'vector', fallback: undefined } });
  assert.equal(vector.body.mode, 'vector');
  assert.deepEqual(requests.map(value => value.body.input), [[prompt]]);
});

test('authorized hybrid POST preserves explicit lexical fallback and never logs embedding failure text', async t => {
  environment(t);
  storage(t);
  const requests = provider(t, { fails: true });
  const logs = [];
  t.mock.method(console, 'error', (...args) => logs.push(args));
  const response = await invoke();
  assert.deepEqual([response.statusCode, response.body.mode, response.body.requestedMode, response.body.reason],
    [200, 'lexical', 'hybrid', 'query_embedding_unavailable']);
  assert.equal(requests.length, 1);
  assert.equal(JSON.stringify({ logs, response }).includes(prompt), false);
});

test('authorization never bypasses shared admission and missing vectors fall back without embedding', async t => {
  environment(t);
  const calls = storage(t, { compatible: false, admitted: false });
  t.mock.method(globalThis, 'fetch', () => assert.fail('No provider call should occur'));
  const limited = await invoke();
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.headers['retry-after'], '60');
  assert.equal(calls.length, 1);
  const unavailable = await invoke({ headers: { ...headers, 'x-vercel-forwarded-for': undefined } });
  assert.equal(unavailable.statusCode, 503);
  assert.equal(unavailable.body.error, 'admission_unavailable');
  t.mock.restoreAll();
  const fallbackCalls = storage(t, { compatible: false });
  t.mock.method(globalThis, 'fetch', () => assert.fail('Unavailable vectors must not embed'));
  const fallback = await invoke();
  assert.deepEqual([fallback.body.mode, fallback.body.requestedMode, fallback.body.reason],
    ['lexical', 'hybrid', 'query_vectors_unavailable']);
  assert.equal(fallbackCalls.filter(value => value.sql.includes('admit_index_request')).length, 1);
});

test('POST validates fields, JSON body size and 600 UTF-8 byte prompt limit before any admission', async t => {
  environment(t);
  t.mock.method(pg.Pool.prototype, 'query', () => assert.fail('Invalid body reached storage'));
  const invalid = [null, [], 'not JSON', '{', { ...body, semanticQuery: '' }, { ...body, semanticQuery: '  ' },
    { ...body, semanticQuery: null }, { ...body, semanticQuery: 9 }, { ...body, semanticQuery: 'é'.repeat(301) },
    { ...body, semanticQuery: 'x'.repeat(601) }, { ...body, query: 'x'.repeat(801) },
    { ...body, mode: 'exact_vector' }, { ...body, limit: '3' }, { ...body, limit: 11 },
    { ...body, asOf: '2025-02-29' }, { ...body, unknown: true }, { ...body, query: {} },
    { ...body, padding: 'x'.repeat(9000) }];
  for (const value of invalid) {
    const response = await invoke({ body: value });
    assert.equal(response.statusCode, 400);
    assert.equal(response.body.error, 'invalid_search_parameters');
  }
  assert.equal((await invoke({ headers: { ...headers, 'content-type': 'text/plain' } })).statusCode, 400);
  assert.equal((await invoke({ headers: { ...headers, 'content-length': '8193' } })).statusCode, 400);
  assert.equal((await invoke({ url: '/api/search?semanticQuery=must-be-body-only' })).statusCode, 400);
  const oversizedStream = Readable.from([Buffer.alloc(8193)]);
  Object.assign(oversizedStream, { method: 'POST', url: '/api/search', headers });
  const response = { setHeader() {}, end(value) { this.body = JSON.parse(value); } };
  await handleSearch(oversizedStream, response);
  assert.equal(response.statusCode, 400);
});

test('POST accepts exactly 600 UTF-8 bytes and Node streamed JSON; omitted semantic input embeds canonical query', async t => {
  environment(t);
  storage(t);
  const requests = provider(t);
  const streamed = Readable.from([JSON.stringify({ ...body, semanticQuery: 'é'.repeat(300) })]);
  Object.assign(streamed, { method: 'POST', url: '/api/search', headers });
  const response = { setHeader() {}, end(value) { this.body = JSON.parse(value); } };
  await handleSearch(streamed, response);
  assert.equal(response.statusCode, 200);
  assert.deepEqual(requests[0].body.input, ['é'.repeat(300)]);
  const { semanticQuery, ...canonical } = body;
  assert.equal((await invoke({ body: canonical })).statusCode, 200);
  assert.deepEqual(requests[1].body.input, [query]);
});

test('GET never accepts a semantic override and keeps production demo-pass protection', async t => {
  environment(t);
  t.mock.method(pg.Pool.prototype, 'query', () => assert.fail('Unsigned GET reached storage'));
  const response = await invoke({ method: 'GET', url: '/api/search?query=AI+literacy&mode=hybrid&semanticQuery=ignored' });
  assert.equal(response.statusCode, 401);
  assert.equal(response.body.error, 'demo_pass_required');
});

test('generation retry reuses the same semantic embedding while lexical ranking retains canonical query', async () => {
  const embedded = [], lexical = [];
  let generations = 0;
  const client = { async query(sql, params) {
    if (sql.includes('pending_official AS')) return { rows: [{ generation: 8, resolvedVersion: version }] };
    if (sql.includes('SELECT generation FROM index_state')) return { rows: [{ generation: generations++ ? 8 : 9 }] };
    if (sql.includes('WITH terms AS')) { lexical.push(params[2]); return { rows: [] }; }
    assert.fail('Unexpected fixture query');
  } };
  await searchWithContext({ ...body, fallback: undefined }, () => client, async values => {
    embedded.push(values); return ['[1,0]'];
  });
  assert.deepEqual(embedded, [[prompt]]);
  assert.deepEqual(lexical, [query, query]);
});
