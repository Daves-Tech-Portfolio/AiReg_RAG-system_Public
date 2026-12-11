import assert from 'node:assert/strict';
import { test } from 'node:test';
import { admit } from '../lib/admission.js';

const request = { headers: { 'x-vercel-forwarded-for': '192.0.2.30' } };
const env = { VERCEL_ENV: 'preview', INDEX_ADMISSION_SECRET: 'synthetic-secret-for-testing-only-01' };

test('protected preview lexical requests work without paid admission configuration', async () => {
  assert.equal(await admit({}, 'lexical', { env: { VERCEL_ENV: 'preview' } }), 'allowed');
});

test('hosted paid operations fail closed without a trusted address or quota backend', async () => {
  assert.equal(await admit({}, 'vector', { env }), 'unavailable');
  assert.equal(await admit(request, 'vector', { env: { VERCEL_ENV: 'preview' } }), 'unavailable');
  assert.equal(await admit(request, 'answer', { env, getDatabase() { throw new Error('offline'); } }), 'unavailable');
});

test('hashes the visitor key and honours a database denial', async () => {
  const getDatabase = () => ({
    query: async (_, [workload, key, global, visitor]) => {
      assert.equal(workload, 'answer');
      assert.match(key, /^[a-f0-9]{64}$/);
      assert.equal(global, 12);
      assert.equal(visitor, 3);
      return { rows: [{ admitted: false }] };
    },
  });
  assert.equal(await admit(request, 'answer', { env, getDatabase }), 'limited');
});
