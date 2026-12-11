import assert from 'node:assert/strict';
import { test } from 'node:test';
import handleReviewPackets from '../api/review-packets.js';
import { parseReviewQuery, reviewConnection } from '../lib/review-packets.js';

const secret = 'separate-review-token-'.padEnd(36, 'x');
const env = {
  VERCEL_ENV: 'preview', INDEX_REVIEW_READ_ENABLED: '1', INDEX_REVIEW_READ_SECRET: secret,
  INDEX_REVIEW_READ_PASSWORD: 'a'.repeat(64), DATABASE_URL_UNPOOLED: 'postgresql://owner:example@db.example.test/index?options=unsafe',
};

test('review read accepts one bounded CELEX and one bounded limit', () => {
  assert.deepEqual(parseReviewQuery('/api/review-packets'), { celex: null, limit: 5 });
  assert.deepEqual(parseReviewQuery('/api/review-packets?celex=32024R1689R%2801%29&limit=10'),
    { celex: '32024R1689R(01)', limit: 10 });
  for (const query of ['limit=11', 'limit=0', 'limit=01', 'limit=9e0', 'celex=bogus',
    'celex=', 'limit=1&limit=2', 'celex=32024R1689&celex=32026R1744', 'includeRejected=1']) {
    assert.equal(parseReviewQuery(`/api/review-packets?${query}`), null, query);
  }
});

test('preview review reads derive only a dedicated role and trusted direct host binding', () => {
  const scoped = new URL(reviewConnection(env));
  assert.equal(scoped.username, 'aireg_preview_review_read');
  assert.equal(scoped.password, env.INDEX_REVIEW_READ_PASSWORD);
  assert.equal(scoped.host, 'db.example.test');
  assert.equal(scoped.pathname, '/index');
  assert.equal(scoped.search, '?sslmode=verify-full');
  assert.equal(reviewConnection({ ...env, VERCEL_ENV: 'production' }), undefined);
  assert.equal(reviewConnection({ ...env, VERCEL_ENV: undefined }), undefined);
  assert.equal(new URL(reviewConnection({ ...env, VERCEL_ENV: undefined,
    DATABASE_URL_UNPOOLED: 'postgresql://owner:fixture@localhost/index' })).search, '?sslmode=disable');
});

test('only authorized opted-in GET queries reach dedicated storage', async () => {
  let opened = 0;
  let closed = 0;
  async function invoke({ method = 'GET', token = secret, settings = env, url = '/api/review-packets?limit=1', read } = {}) {
    const headers = {};
    const response = { setHeader(key, value) { headers[key] = value; }, end(body) { this.body = JSON.parse(body); } };
    await handleReviewPackets({ method, headers: { authorization: `Bearer ${token}` }, url }, response, {
      env: settings,
      read: read ?? (async (_, query) => {
        assert.deepEqual(query, { celex: null, limit: 1 });
        return { asOf: '2026-12-09', activeVersion: null, packets: [], hasMore: false };
      }),
      connect: async (url) => {
        assert.equal(new URL(url).username, 'aireg_preview_review_read');
        opened++;
        return { end: async () => { closed++; } };
      },
    });
    assert.equal(headers['cache-control'], 'no-store');
    assert.equal(headers['x-request-id'], response.body.requestId);
    return [response.statusCode, response.body, headers];
  }

  assert.equal((await invoke({ method: 'POST' }))[0], 405);
  assert.equal((await invoke({ settings: {} }))[0], 503);
  assert.equal((await invoke({ token: 'refresh-token' }))[0], 401);
  assert.equal((await invoke({ url: '/api/review-packets?limit=999' }))[0], 400);
  assert.equal(opened, 0);
  const [status, payload] = await invoke();
  assert.equal(status, 200);
  assert.equal(payload.contract, 'index.review.v1');
  assert.deepEqual(payload.packets, []);
  assert.equal(opened, 1);
  const [errorStatus, errorResponse] = await invoke({ read: async () => { throw new Error('fixture secret'); } });
  assert.equal(errorStatus, 503);
  assert.equal(errorResponse.error, 'review_packets_unavailable');
  assert.doesNotMatch(JSON.stringify(errorResponse), /fixture secret/);
  assert.equal(opened, 2);
  assert.equal(closed, 2);
});
