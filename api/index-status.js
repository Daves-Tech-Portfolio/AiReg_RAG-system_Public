import { randomUUID } from 'node:crypto';
import { database } from '../lib/search.js';
import { getIndexStatus } from '../lib/index-releases.js';
import { expandedCoverage } from '../lib/expanded-search.js';

export default async function indexStatus(request, response) {
  const requestId = randomUUID();
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-type', 'application/json');
  response.setHeader('x-request-id', requestId);
  if (request.method !== 'GET') {
    response.setHeader('allow', 'GET');
    response.statusCode = 405;
    response.end(JSON.stringify({ error: 'method_not_allowed', requestId }));
    return;
  }
  try {
    const state = await getIndexStatus(database());
    const coverage = await expandedCoverage(database());
    response.end(JSON.stringify({ contract: 'index.status.v1', ...state, expandedCoverage: coverage, requestId }));
  } catch {
    console.error(JSON.stringify({ event: 'index.status_failed', requestId }));
    response.statusCode = 503;
    response.end(JSON.stringify({ error: 'index_unavailable', requestId }));
  }
}
