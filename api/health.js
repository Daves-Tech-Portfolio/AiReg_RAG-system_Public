import { randomUUID } from 'node:crypto';

export default function health(request, response) {
  const requestId = randomUUID();
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-type', 'application/json');
  response.setHeader('x-request-id', requestId);
  if (request.method !== 'GET') {
    response.statusCode = 405;
    response.setHeader('allow', 'GET');
    response.end(JSON.stringify({ error: 'method_not_allowed', requestId }));
    return;
  }
  response.end(JSON.stringify({
    status: 'ok',
    release: process.env.VERCEL_GIT_COMMIT_SHA || 'local',
    requestId,
  }));
}
