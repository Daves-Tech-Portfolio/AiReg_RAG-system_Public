import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { refreshKinds, runRefresh, scheduledRefreshes } from '../lib/refresh.js';
import { beginIndexTrace } from '../lib/telemetry.js';
import { monitoredSources } from '../lib/source-registry.js';
import { snapshotAccessAllowed } from '../lib/snapshot-monitor.js';

function hash(input) {
  return createHash('sha256').update(input).digest();
}

export function refreshConnection(env) {
  if (env.SOURCE_REVIEW_DATABASE_URL) return env.SOURCE_REVIEW_DATABASE_URL;
  if (env.VERCEL_ENV !== 'preview' || !env.DATABASE_URL_UNPOOLED ||
      !/^[a-f0-9]{64}$/.test(env.INDEX_REFRESH_ROLE_PASSWORD ?? '')) return undefined;
  const url = new URL(env.DATABASE_URL_UNPOOLED);
  const scoped = new URL(`${url.protocol}//${url.host}${url.pathname}`);
  scoped.username = 'aireg_preview_refresh';
  scoped.password = env.INDEX_REFRESH_ROLE_PASSWORD;
  scoped.searchParams.set('sslmode', 'verify-full');
  return scoped.href;
}

export default async function handleRefresh(request, response, {
  env = process.env, now = () => new Date(), run = runRefresh, registeredSources = monitoredSources,
  connect = async (connectionString) => {
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 5000 });
    await client.connect();
    return client;
  },
} = {}) {
  const requestId = randomUUID();
  function send(status, payload) {
    response.statusCode = status;
    response.setHeader('content-type', 'application/json');
    response.setHeader('cache-control', 'no-store');
    response.end(JSON.stringify({ ...payload, requestId }));
  }
  if (request.method !== 'GET' && request.method !== 'POST') {
    response.setHeader('allow', 'GET, POST');
    return send(405, { error: 'method_not_allowed' });
  }
  const secret = request.method === 'GET' ? env.CRON_SECRET : env.INDEX_REFRESH_OPERATOR_SECRET;
  if (env.INDEX_REFRESH_ENABLED !== '1' || !secret || secret.length < 32) {
    return send(503, { error: 'refresh_disabled' });
  }
  const authorization = request.headers?.authorization;
  if (typeof authorization !== 'string' || authorization.length > 1024 ||
      !timingSafeEqual(hash(authorization), hash(`Bearer ${secret}`))) {
    return send(401, { error: 'unauthorized' });
  }
  const params = new URL(request.url, 'http://localhost').searchParams;
  const scope = params.get('scope');
  if (scope !== null && scope !== 'singapore') return send(400, { error: 'invalid_refresh_request' });
  const singapore = scope === 'singapore';
  const sources = registeredSources.filter(source => (source.format === 'sg-act-pdf') === singapore);
  if (singapore && sources.some(source => !snapshotAccessAllowed(source, now()))) {
    return send(200, { status: 'deferred', reason: 'publisher_window_closed' });
  }
  let windows = singapore ? [['snapshot', `singapore:${now().toISOString().slice(0, 10)}`]] : scheduledRefreshes(now());
  if (request.method === 'POST') {
    const kind = params.get('kind');
    const key = request.headers['idempotency-key'];
    if (!refreshKinds.includes(kind) || singapore && kind !== 'snapshot' ||
        typeof key !== 'string' || !/^[a-zA-Z0-9_-]{8,80}$/.test(key)) {
      return send(400, { error: 'invalid_refresh_request' });
    }
    windows = [[kind, `manual:${singapore ? 'singapore:' : ''}${key}`]];
  }
  const trace = beginIndexTrace('index.refresh', requestId, undefined, request.headers);
  let client;
  try {
    const connection = refreshConnection(env);
    if (!connection) {
      await trace.finish('refresh_disabled');
      return send(503, { error: 'refresh_disabled' });
    }
    client = await connect(connection);
    const result = await trace.stage('index.run_refresh', () => run(client, windows, {
      maxJobs: request.method === 'GET' && !singapore ? 3 : 1,
      onlyWindow: request.method === 'POST' || singapore ? windows[0] : null,
      sources, excludeSingapore: !singapore,
    }));
    const failed = result.jobs?.some(({ status }) => status !== 'completed');
    await trace.finish(failed ? 'refresh_step_failed' : result.status, failed);
    return send(200, result);
  } catch {
    await trace.finish('refresh_unavailable', true);
    return send(503, { error: 'refresh_unavailable' });
  } finally {
    await client?.end().catch(() => console.error('Refresh database disconnect failed'));
  }
}
