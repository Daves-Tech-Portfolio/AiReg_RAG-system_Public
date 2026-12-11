import { beginIndexTrace } from '../lib/telemetry.js';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import pg from 'pg';
import { parseReviewQuery, readReviewPackets, reviewConnection } from '../lib/review-packets.js';

function hash(value) {
  return createHash('sha256').update(value).digest();
}

export default async function handleReviewPackets(request, response, {
  env = process.env,
  read = readReviewPackets,
  connect = async (connectionString) => {
    const client = new pg.Client({ connectionString, connectionTimeoutMillis: 3000, statement_timeout: 5000 });
    await client.connect();
    return client;
  },
} = {}) {
  const requestId = randomUUID();
  response.setHeader('content-type', 'application/json');
  response.setHeader('cache-control', 'no-store');
  response.setHeader('x-request-id', requestId);

  function send(status, payload) {
    response.statusCode = status;
    response.end(JSON.stringify({ ...payload, requestId }));
  }
  if (request.method !== 'GET') {
    response.setHeader('allow', 'GET');
    return send(405, { error: 'method_not_allowed' });
  }

  const secret = env.INDEX_REVIEW_READ_SECRET;
  if (env.INDEX_REVIEW_READ_ENABLED !== '1' || typeof secret !== 'string' || secret.length < 32) {
    return send(503, { error: 'review_reads_disabled' });
  }
  const authorization = request.headers?.authorization;
  if (typeof authorization !== 'string' || authorization.length > 1024 ||
      !timingSafeEqual(hash(authorization), hash(`Bearer ${secret}`))) {
    return send(401, { error: 'unauthorized' });
  }

  let client;
  const trace = beginIndexTrace('index.review_packets', requestId, undefined, request.headers);
  try {
    const query = parseReviewQuery(request.url);
    if (!query) { await trace.finish('invalid_review_query'); return send(400, { error: 'invalid_review_query' }); }
    const connectionString = reviewConnection(env);
    if (!connectionString) { await trace.finish('review_reads_disabled'); return send(503, { error: 'review_reads_disabled' }); }
    client = await connect(connectionString);
    const packets = await trace.stage('index.read_review_packets', () => read(client, query));
    await trace.finish('ok');
    return send(200, { contract: 'index.review.v1', ...packets });
  } catch {
    await trace.finish('review_packets_unavailable', true);
    console.error(JSON.stringify({ event: 'index.review_packets_failed', requestId }));
    return send(503, { error: 'review_packets_unavailable' });
  } finally {
    await client?.end().catch(() => console.error('Review read database disconnect failed'));
  }
}
