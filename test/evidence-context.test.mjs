import assert from 'node:assert/strict';
import { test } from 'node:test';
import { IndexChangedError, searchWithContext } from '../lib/search.js';

const version = '32024R1689-oj-en-2024-07-12';
const input = { query: 'Article 4', jurisdiction: 'EU', mode: 'lexical', limit: 5, asOf: '2025-02-02' };

function dbWithGenerations(observed) {
  let generation = 0;
  const queries = [];
  return { queries, async query(sql, params) {
    queries.push(params);
    if (sql.includes('pending_official')) {
      return { rows: [{ resolvedVersion: version, generation: ++generation }] };
    }
    if (sql.includes('SELECT generation FROM index_state')) {
      return { rows: [{ generation: observed.shift() }] };
    }
    if (sql.includes('p.provision = ANY') && !sql.includes('ORDER BY COALESCE')) {
      assert.deepEqual(params, ['EU', generation, ['art_113/a', 'art_113/default'], version]);
      return { rows: [{ provision: 'art_113/a', version, indexGeneration: generation }] };
    }
    assert.deepEqual(params, ['EU', generation, ['art_4'], version, 5]);
    return { rows: [{ provision: 'art_4', version, indexGeneration: generation }] };
  } };
}

test('exact lookup and dependencies pin the same generation and retry on publication', async () => {
  const db = dbWithGenerations([2, 2]);
  const result = await searchWithContext(input, () => db, async () => assert.fail('Exact lookup must not embed'),
    { includeDependencies: true, now: new Date('2026-12-09') });
  assert.equal(result.generation, 2);
  assert.equal(result.freshness.state, 'historical');
  assert.deepEqual(result.evidence.map((row) => row.provision), ['art_4']);
  assert.deepEqual(result.generationEvidence.map((row) => row.provision), ['art_4', 'art_113/a']);
  assert.ok(result.generationEvidence.every((row) => row.indexGeneration === 2));
});

test('a second publication race returns an explicit retryable error', async () => {
  await assert.rejects(searchWithContext(input, () => dbWithGenerations([2, 3])), IndexChangedError);
});
