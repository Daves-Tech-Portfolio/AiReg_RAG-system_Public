import { demoCaller, demoEnabled, issueDemo } from '../lib/demo-session.js';

export default async function demoSession(request, response) {
  response.setHeader('content-type', 'application/json');
  response.setHeader('cache-control', 'private, no-store');
  function send(status, value) {
    response.statusCode = status;
    response.end(JSON.stringify(value));
  }
  const enabled = demoEnabled();
  if (request.method === 'GET') return send(200, { enabled, authenticated: Boolean(demoCaller(request)) });
  if (request.method !== 'POST') {
    response.setHeader('allow', 'GET, POST');
    return send(405, { error: 'method_not_allowed' });
  }
  if (!enabled || !/^application\/json(?:;|$)/i.test(request.headers?.['content-type'] ?? '') ||
      request.headers?.origin !== `https://${request.headers?.host}`) return send(401, { error: 'demo_pass_required' });
  let data = request.body;
  try {
    if (data === undefined) {
      let body = '';
      for await (const chunk of request) {
        body += chunk;
        if (Buffer.byteLength(body) > 256) return send(400, { error: 'invalid_demo_pass' });
      }
      data = body;
    }
    if (typeof data === 'string') data = data.length <= 256 ? JSON.parse(data) : null;
  } catch {
    return send(400, { error: 'invalid_demo_pass' });
  }
  const session = typeof data?.pass === 'string' ? issueDemo(request, data.pass) : null;
  if (!session) return send(401, { error: 'demo_pass_required' });
  response.setHeader('set-cookie', session);
  return send(200, { enabled: true, authenticated: true });
}
