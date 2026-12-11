import { randomUUID } from 'node:crypto';
import { ANSWER_CONTRACT, answer } from '../lib/answer.js';
import { parseAnswerContext } from '../lib/answer-context.js';
import { parseSearch } from '../lib/search.js';
import { admit } from '../lib/admission.js';
import { beginIndexTrace } from '../lib/telemetry.js';
import { demoCaller } from '../lib/demo-session.js';

const maxBodyBytes = 4096;

async function readBody(request) {
  if (!String(request.headers?.['content-type'] ?? '').toLowerCase().startsWith('application/json')) {
    return null;
  }
  if (Number(request.headers?.['content-length']) > maxBodyBytes) return null;
  if (request.body !== undefined) {
    const input = typeof request.body === 'string' ? request.body : JSON.stringify(request.body);
    return Buffer.byteLength(input) <= maxBodyBytes ? JSON.parse(input) : null;
  }
  const chunks = [];
  let size = 0;
  for await (const chunk of request) {
    size += Buffer.byteLength(chunk);
    if (size > maxBodyBytes) return null;
    chunks.push(Buffer.from(chunk));
  }
  return JSON.parse(Buffer.concat(chunks));
}

function parseInput(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some((key) => !['query', 'jurisdiction', 'asOf', 'context'].includes(key)) ||
      typeof body.query !== 'string' ||
      (body.jurisdiction !== undefined && typeof body.jurisdiction !== 'string') ||
      (body.asOf != null && typeof body.asOf !== 'string')) return null;
  const params = new URLSearchParams({ query: body.query, jurisdiction: body.jurisdiction ?? 'EU' });
  if (body.asOf != null) params.set('asOf', body.asOf);
  const input = parseSearch('/api/search?' + params);
  if (!input || !Object.hasOwn(body, 'context')) return input;
  const context = parseAnswerContext(body.context);
  return context ? { ...input, context } : null;
}

export async function handleAnswer(request, response, { run = answer, enabled = process.env.INDEX_ANSWERS_ENABLED === '1' } = {}) {
  const requestId = randomUUID();
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-type', 'application/json');
  response.setHeader('x-request-id', requestId);
  function send(code, data) {
    response.statusCode = code;
    response.end(JSON.stringify({ ...data, contract: ANSWER_CONTRACT, requestId }));
  }
  if (request.method !== 'POST') {
    response.setHeader('allow', 'POST');
    return send(405, { error: 'method_not_allowed' });
  }
  if (process.env.VERCEL_ENV === 'production' && (!demoCaller(request) ||
      request.headers?.origin !== `https://${request.headers?.host}`)) {
    return send(401, { error: 'demo_pass_required' });
  }
  if (!enabled) return send(503, { error: 'answers_not_enabled' });
  let input;
  try {
    input = parseInput(await readBody(request));
  } catch {
    return send(400, { error: 'invalid_answer_parameters' });
  }
  if (!input) return send(400, { error: 'invalid_answer_parameters' });
  const admission = await admit(request, 'answer');
  if (admission === 'unavailable') return send(503, { error: 'admission_unavailable' });
  if (admission === 'limited') {
    response.setHeader('retry-after', '60');
    return send(429, { error: 'rate_limited' });
  }
  const trace = beginIndexTrace('index.answer', requestId, undefined, request.headers);
  try {
    const result = await run(input, { stage: trace.stage });
    trace.finish(result.status);
    return send(200, { ...result, traceId: trace.traceId });
  } catch {
    trace.finish('answer_unavailable', true);
    console.error(JSON.stringify({ event: 'index.answer_failed', requestId }));
    return send(503, { error: 'answer_unavailable' });
  }
}

export default function answerRoute(request, response) {
  return handleAnswer(request, response);
}
