import assert from 'node:assert/strict';
import { test } from 'node:test';
import pg from 'pg';
import { namedProvisions, parseSearch, search, searchWithContext } from '../lib/search.js';
import handleSearch from '../api/search.js';

test('parses bounded search parameters and preserves as-of date', () => {
  assert.deepEqual(parseSearch('/api/search?query=Article+4&jurisdiction=eu&asOf=2025-02-02'), {
    query: 'Article 4', jurisdiction: 'EU', asOf: '2025-02-02', mode: 'lexical', limit: 5,
  });
  for (const suffix of ['?query=test&limit=11', '?query=test&mode=unsupported',
    '?query=test&asOf=2025-02-29', '?query=test&asOf=', '?query=', '?query=test&limit=2.5']) {
    assert.equal(parseSearch('/api/search' + suffix), null);
  }
});

test('unsupported jurisdiction short-circuits before database or embedding work', async () => {
  assert.deepEqual(await search({ query: 'UK law', jurisdiction: 'UK', mode: 'vector', limit: 5 }), []);
});

test('search API distinguishes invalid requests from out-of-scope requests', async () => {
  async function invoke(url, method = 'GET') {
    const response = {
      statusCode: 200,
      setHeader() {},
      end(body) { this.body = JSON.parse(body); },
    };
    await handleSearch({ method, url }, response);
    return response;
  }
  const outOfScope = await invoke('/api/search?query=UK+law&jurisdiction=UK');
  assert.equal(outOfScope.statusCode, 200);
  assert.equal(outOfScope.body.status, 'no_evidence');
  assert.deepEqual(outOfScope.body.evidence, []);
  assert.equal((await invoke('/api/search')).statusCode, 400);
  assert.equal((await invoke('/api/search', 'DELETE')).statusCode, 405);
});

test('accepts explicit hybrid retrieval and only its single lexical fallback option', () => {
  const url = '/api/search?query=AI+literacy';
  assert.equal(parseSearch(url + '&mode=hybrid').mode, 'hybrid');
  assert.equal(parseSearch(url + '&mode=hybrid&fallback=lexical').fallback, 'lexical');
  for (const suffix of ['&fallback=lexical', '&mode=vector&fallback=lexical',
    '&mode=hybrid&fallback=vector', '&mode=hybrid&fallback=lexical&fallback=lexical']) {
    assert.equal(parseSearch(url + suffix), null);
  }
});

test('internal exact-vector mode parses bounded nested locators without changing public modes', () => {
  assert.deepEqual(namedProvisions('Compare Articles 26(5)(a), 12(1) and 113(a); then Article 27, paragraph 4.'), [
    'art_26/5/a', 'art_12/1', 'art_113/a', 'art_27/4',
  ]);
  assert.deepEqual(namedProvisions('Article 26(5), point (A), compared with Article 26(5)(a).'),
    ['art_26/5/a']);
  assert.deepEqual(namedProvisions('Article 4 and 2 February 2025'), ['art_4']);
  assert.equal(namedProvisions(`Articles ${Array.from({ length: 12 }, (_, i) => i + 1).join(', ')}`).length, 10);
  assert.equal(parseSearch('/api/search?query=Article+4&mode=exact_vector'), null);
});

const version = '32024R1689-oj-en-2024-07-12';
const datum = (provision, namedAnchor) => ({
  provision, version, indexVersion: version, indexGeneration: 4, ...(namedAnchor && { namedAnchor }),
});

function indexRead({ embeddingFails = false, retired = false, generationChanged = false,
  compatible = true, databaseFails = false, retiredDuringQuery = false } = {}) {
  const calls = [];
  let reads = 0;
  let vectorsQueried = false;
  const client = {
    async query(sql, params) {
      const mark = (stage, rows) => { calls.push({ stage, params }); return { rows }; };
      if (sql.includes('pending_official AS')) {
        return mark('context', [{ generation: 4, resolvedVersion: version }]);
      }
      if (sql.includes('AS compatible')) {
        if (databaseFails) throw new Error('Fixture database unavailable');
        const retiredNow = retiredDuringQuery && vectorsQueried;
        return mark('vector_availability', [{ retired: retired || retiredNow, compatible: compatible && !retiredNow }]);
      }
      if (sql.includes('index_vector_retirements')) return mark('retirement', retired ? [{}] : []);
      if (sql.includes('WITH matched AS')) return mark('exact', [datum('art_26/5', true), datum('art_4', true)]);
      if (sql.includes('embedding <=>')) {
        vectorsQueried = true;
        return mark('vector', retiredDuringQuery ? [] : [datum('art_13/2')]);
      }
      if (sql.includes('WITH terms AS')) return mark('lexical', [datum('art_3/1')]);
      if (sql.includes('p.provision = ANY')) return mark('links', [datum('art_12/1'), datum('art_113/a')]);
      if (sql.includes('SELECT generation FROM index_state')) {
        return mark('check', [{ generation: generationChanged && reads++ === 0 ? 5 : 4 }]);
      }
      assert.fail('Unexpected database query');
    },
  };
  const embed = async (_, config) => {
    calls.push({ stage: 'embed', config });
    if (embeddingFails) throw new Error('Fixture provider unavailable');
    return ['[0.5,0.5]'];
  };
  return { calls, client, embed };
}

const exactInput = {
  query: 'Compare Articles 26(5)(a) and 4.', jurisdiction: 'EU', mode: 'exact_vector', limit: 4, asOf: '2025-03-18',
};

test('anchors lead both rankings, retired vectors fall back, and dependencies use the pinned release', async () => {
  for (const options of [{}, { embeddingFails: true }, { retired: true }]) {
    const { calls, client, embed } = indexRead(options);
    const result = await searchWithContext(exactInput, () => client, embed, { includeDependencies: true });
    assert.equal(result.actualMode, options.embeddingFails || options.retired ? 'lexical' : 'exact_vector');
    assert.deepEqual(result.evidence.slice(0, 2).map(({ provision }) => provision), ['art_26/5', 'art_4']);
    assert.deepEqual(result.generationEvidence.map(({ provision }) => provision),
      ['art_26/5', 'art_4', 'art_12/1', 'art_113/a']);
    assert.equal(result.evidence.some((row) => Object.hasOwn(row, 'namedAnchor')), false);
    assert.deepEqual(calls.find(({ stage }) => stage === 'exact').params, ['EU', 4, ['art_26/5/a', 'art_4'], version, 4]);
    assert.deepEqual(calls.find(({ stage }) => stage === 'links').params, ['EU', 4, ['art_12/1', 'art_113/a', 'art_113/default'], version]);
    assert.deepEqual(calls.find(({ stage }) => stage === 'lexical').params.at(-1),
      options.embeddingFails || options.retired ? ['art_26/5', 'art_4'] : ['art_26/5', 'art_4', 'art_13/2']);
    assert.equal(calls.filter(({ stage }) => stage === 'embed').length, options.retired ? 0 : 1);
  }
});

test('retrying a changed release generation reuses the bounded query embedding', async () => {
  for (const embeddingFails of [false, true]) {
    const { calls, client, embed } = indexRead({ generationChanged: true, embeddingFails });
    const result = await searchWithContext(exactInput, () => client, embed);
    assert.equal(result.generation, 4);
    assert.equal(calls.filter(({ stage }) => stage === 'context').length, 2);
    assert.equal(calls.filter(({ stage }) => stage === 'embed').length, 1);
  }
});

const hybridInput = { ...exactInput, query: 'AI literacy', mode: 'hybrid', fallback: 'lexical', version };

test('opted-in hybrid uses the admitted generation for compatible vector retrieval and all fallback reasons', async () => {
  for (const [scenario, reason, embedCalls] of [
    [{}, undefined, 1],
    [{ embeddingFails: true, generationChanged: true }, 'query_embedding_unavailable', 1],
    [{ retired: true, compatible: false }, 'historical_vectors_retired', 0],
    [{ retiredDuringQuery: true }, 'historical_vectors_retired', 1],
    [{ compatible: false }, 'query_vectors_unavailable', 0],
  ]) {
    const { calls, client, embed } = indexRead(scenario);
    const result = await searchWithContext(hybridInput, () => client, embed);
    assert.equal(result.fallbackReason, reason);
    assert.equal(result.actualMode, reason ? 'lexical' : 'hybrid');
    assert.equal(result.generation, 4);
    assert.deepEqual(result.evidence.map(({ provision, indexGeneration }) => [provision, indexGeneration]),
      [[reason ? 'art_3/1' : 'art_13/2', 4]]);
    assert.deepEqual(calls.find(({ stage }) => stage === 'vector_availability').params,
      ['EU', 4, version, 'text-embedding-3-small']);
    assert.equal(calls.filter(({ stage }) => stage === 'context').length, scenario.generationChanged ? 2 : 1);
    assert.deepEqual(calls.filter(({ stage }) => stage === 'embed').map(({ config }) => config),
      embedCalls ? [{ timeoutMs: 4000 }] : []);
  }
});

test('hybrid propagates database failures and preserves opt-out embedding errors', async () => {
  const databaseFailure = indexRead({ databaseFails: true });
  await assert.rejects(searchWithContext(hybridInput, () => databaseFailure.client, databaseFailure.embed),
    /Fixture database unavailable/);
  assert.deepEqual(databaseFailure.calls.map(({ stage }) => stage), ['context']);
  const optOut = indexRead({ embeddingFails: true });
  await assert.rejects(searchWithContext({ ...hybridInput, fallback: undefined }, () => optOut.client, optOut.embed),
    /Query embedding unavailable/);
  assert.deepEqual(optOut.calls.map(({ stage }) => stage), ['context', 'embed']);
});

test('search API keeps the same paid admission and returns an explicit fallback reason', async t => {
  const env = {
    VERCEL_ENV: 'production',
    INDEX_ADMISSION_SECRET: 'synthetic-secret-for-testing-only-01',
    DATABASE_URL: 'postgres://fixture.invalid',
    INDEX_OTEL_INGEST_TOKEN: '',
  };
  const original = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  t.after(() => {
    for (const [key, value] of Object.entries(original)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  const calls = [];
  let admitted = false;
  const fixture = indexRead({ compatible: false });
  t.mock.method(pg.Pool.prototype, 'query', (sql, params) => {
    if (!sql.includes('admit_index_request')) return fixture.client.query(sql, params);
    calls.push(params);
    return { rows: [{ admitted }] };
  });
  const request = { method: 'GET', url: '/api/search?query=AI+literacy&mode=hybrid&fallback=lexical&asOf=2025-03-18' };
  async function call(headers = {}) {
    const response = {
      setHeader() {},
      end(body) { this.body = JSON.parse(body); },
    };
    await handleSearch({ ...request, headers }, response);
    return response;
  }

  const network = { 'x-vercel-forwarded-for': '192.0.2.30' };
  const production = await call(network);
  assert.equal(production.statusCode, 401);
  assert.equal(production.body.error, 'demo_pass_required');
  process.env.VERCEL_ENV = 'preview';
  const untrustedNetwork = await call();
  assert.equal(untrustedNetwork.statusCode, 503);
  assert.equal(untrustedNetwork.body.error, 'admission_unavailable');
  const limited = await call(network);
  assert.equal(limited.statusCode, 429);
  assert.equal(limited.body.error, 'rate_limited');
  assert.deepEqual(fixture.calls, []);
  admitted = true;

  const response = await call(network);
  assert.equal(response.statusCode, 200);
  assert.deepEqual({
    mode: response.body.mode, requestedMode: response.body.requestedMode, reason: response.body.reason,
  }, { mode: 'lexical', requestedMode: 'hybrid', reason: 'query_vectors_unavailable' });
  assert.deepEqual(response.body.evidence.map(({ indexGeneration }) => indexGeneration), [4]);
  assert.deepEqual(calls.map(([workload, , global, visitor]) => [workload, global, visitor]),
    [['vector', 30, 5], ['vector', 30, 5]]);
});
