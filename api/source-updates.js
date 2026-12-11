import { database } from '../lib/search.js';
import { listSourceUpdates } from '../lib/source-updates.js';

export default async function sourceUpdates(request, response, read = (page) => listSourceUpdates(database(), page)) {
  response.setHeader('content-type', 'application/json');
  response.setHeader('cache-control', 'no-store');
  function send(status, body) {
    response.statusCode = status;
    response.end(JSON.stringify(body));
  }
  if (request.method !== 'GET') {
    response.setHeader('allow', 'GET');
    return send(405, { error: 'method_not_allowed' });
  }
  const params = new URL(request.url, 'http://localhost').searchParams;
  const limit = params.get('limit') ?? '10';
  const before = params.get('before');
  if (!/^[1-9][0-9]?$/.test(limit) || Number(limit) > 25 ||
      (before !== null && (!/^[1-9][0-9]{0,9}$/.test(before) || Number(before) > 2147483647))) {
    return send(400, { error: 'invalid_source_updates_page' });
  }
  try {
    const result = await read({ limit: Number(limit), before: before === null ? null : Number(before) });
    return send(200, { contract: 'index.source_updates.v1', ...result });
  } catch {
    return send(503, { error: 'source_updates_unavailable' });
  }
}
