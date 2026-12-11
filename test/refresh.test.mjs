import assert from 'node:assert/strict';
import { test } from 'node:test';
import handleRefresh, { refreshConnection } from '../api/refresh.js';
import { runRefresh, scheduledRefreshes } from '../lib/refresh.js';

test('refresh windows remain stable across UTC week and month boundaries', () => {
  assert.deepEqual(scheduledRefreshes(new Date('2026-01-01T00:00:00Z')), [
    ['snapshot', '2026-01-01'], ['discovery', '2025-12-29'], ['reconciliation', '2026-01'],
  ]);
});

test('scheduled and manual refresh authenticate independently and bound work', async () => {
  const env = {
    INDEX_REFRESH_ENABLED: '1', CRON_SECRET: 's'.repeat(32),
    INDEX_REFRESH_OPERATOR_SECRET: 'm'.repeat(32), SOURCE_REVIEW_DATABASE_URL: 'fixture',
  };
  let connections = 0;
  let closed = 0;
  async function invoke(method, authorization, key, expected, override = env) {
    const response = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await handleRefresh({
      method, url: '/api/refresh?kind=discovery', headers: { authorization, 'idempotency-key': key },
    }, response, {
      env: override, now: () => new Date('2026-01-01T00:00:00Z'),
      connect: async () => {
        connections++;
        return { end: async () => { closed++; } };
      },
      run: async (_, windows, options) => {
        assert.deepEqual(windows, expected);
        assert.equal(options.maxJobs, method === 'GET' ? 3 : 1);
        assert.deepEqual(options.onlyWindow, method === 'GET' ? null : windows[0]);
        return { status: 'idle' };
      },
    });
    return response.statusCode;
  }
  assert.equal(await invoke('GET', `Bearer ${env.CRON_SECRET}`, null, null, {}), 503);
  assert.equal(await invoke('POST', `Bearer ${env.CRON_SECRET}`, 'operator-01'), 401);
  assert.equal(await invoke('POST', `Bearer ${env.INDEX_REFRESH_OPERATOR_SECRET}`, 'bad'), 400);
  assert.equal(connections, 0);
  assert.equal(await invoke('POST', `Bearer ${env.INDEX_REFRESH_OPERATOR_SECRET}`, 'operator-01',
    [['discovery', 'manual:operator-01']]), 200);
  assert.equal(await invoke('GET', `Bearer ${env.CRON_SECRET}`, null,
    scheduledRefreshes(new Date('2026-01-01T00:00:00Z'))), 200);
  assert.equal(connections, 2);
  assert.equal(closed, 2);
});

test('Preview scoped refresh derives only the host and database from the integration binding', () => {
  const env = {
    VERCEL_ENV: 'preview',
    DATABASE_URL_UNPOOLED: 'postgresql://owner:owner-secret@db.example.test/index?options=unsafe',
    INDEX_REFRESH_ROLE_PASSWORD: 'a'.repeat(64),
  };
  const scoped = new URL(refreshConnection(env));
  assert.equal(scoped.username, 'aireg_preview_refresh');
  assert.equal(scoped.password, env.INDEX_REFRESH_ROLE_PASSWORD);
  assert.equal(scoped.hostname, 'db.example.test');
  assert.equal(scoped.pathname, '/index');
  assert.equal(scoped.search, '?sslmode=verify-full');
  assert.equal(refreshConnection({ ...env, VERCEL_ENV: 'production' }), undefined);
});

test('a sector publisher failure records partial coverage and preserves other snapshot checks', async () => {
  const id = '11111111-1111-1111-1111-111111111111';
  let claimed = false;
  const recorded = [];
  const client = {
    async query(sql, values) {
      if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
      if (sql.includes('RETURNING id, kind, attempts')) {
        assert.equal(claimed, false);
        claimed = true;
        return { rows: [{ id, kind: 'snapshot', attempts: 1 }] };
      }
      if (sql.includes('INSERT INTO source_snapshot_checks')) recorded.push(values[1]);
      return { rows: [] };
    },
  };
  const upstream = 'https://publications.europa.eu/resource/cellar/';
  const sources = ['baseline', 'sector'].map(name => ({
    id: name, snapshot_url: upstream + name, sha256: 'b'.repeat(64),
    ...(name === 'sector' ? { sectors: ['finance'] } : {}),
  }));
  const request = async url => {
    if (url.endsWith('sector')) return new Response(null, { status: 503 });
    return new Response('<html xmlns="http://www.w3.org/1999/xhtml"><body>Legislation</body></html>', {
      headers: { 'content-type': 'application/xhtml+xml' },
    });
  };
  const result = await runRefresh(client, [['snapshot', '2026-12-11']], { sources: { sources, request } });
  assert.equal(result.jobs[0].status, 'completed');
  assert.equal(result.jobs[0].result.snapshot, 'partial');
  assert.deepEqual(result.jobs[0].result.snapshots, [
    { sourceId: 'baseline', status: 'changed' },
    { sourceId: 'sector', status: 'unavailable' },
  ]);
  assert.deepEqual(recorded.sort(), sources.map(source => source.snapshot_url).sort());
});
