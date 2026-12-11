import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import { IndexChangedError, parseSearch, searchWithContext } from '../lib/search.js';
import { admit } from '../lib/admission.js';
import { beginIndexTrace } from '../lib/telemetry.js';
import { demoCaller } from '../lib/demo-session.js';
import { expandedEvidence, ExpandedPinError, ExpandedUnavailableError } from '../lib/expanded-search.js';

const SEARCH_CONTRACT = 'index.evidence.v1';
const maxBodyBytes = 8192;
const fields = new Set(['query', 'jurisdiction', 'mode', 'limit', 'asOf', 'version', 'fallback', 'semanticQuery',
  'corpus', 'authority', 'entityId', 'sourceId']);

function agentAuthorization(request) {
  const expected = process.env.INDEX_AGENT_SEARCH_TOKEN;
  if (!/^[\x21-\x7e]{32,512}$/.test(expected ?? '')) return 'unconfigured';
  const header = request.headers?.authorization;
  if (typeof header !== 'string' || !/^Bearer [\x21-\x7e]{32,512}$/.test(header)) return 'denied';
  const hash = value => createHash('sha256').update(value).digest();
  return timingSafeEqual(hash(header.slice(7)), hash(expected)) ? 'allowed' : 'denied';
}

async function readSearchBody(request) {
  if (String(request.headers?.['content-type'] ?? '').split(';')[0].trim().toLowerCase() !== 'application/json' ||
      Number(request.headers?.['content-length']) > maxBodyBytes) return null;
  let encoded;
  if (request.body !== undefined) {
    encoded = typeof request.body === 'string' || Buffer.isBuffer(request.body)
      ? request.body : JSON.stringify(request.body);
    if (Buffer.byteLength(encoded) > maxBodyBytes) return null;
  } else {
    const parts = [];
    let bytes = 0;
    for await (const part of request) {
      bytes += Buffer.byteLength(part);
      if (bytes > maxBodyBytes) return null;
      parts.push(Buffer.from(part));
    }
    encoded = Buffer.concat(parts);
  }
  return JSON.parse(encoded);
}

function parseSearchBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).some(key => !fields.has(key))) return null;
  const params = new URLSearchParams();
  const expanded = body.corpus === 'expanded';
  if (Object.hasOwn(body, 'corpus') && !expanded) return null;
  if (expanded && (typeof body.jurisdiction !== 'string' || !body.jurisdiction.trim() ||
      typeof body.asOf !== 'string' || !body.asOf)) return null;
  const filters = {};
  for (const [key, value] of Object.entries(body)) {
    if (key === 'semanticQuery') continue;
    if (key === 'corpus') continue;
    if (['authority', 'entityId', 'sourceId'].includes(key)) {
      if (!expanded || typeof value !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,99}$/.test(value)) return null;
      filters[key] = value;
      continue;
    }
    if (value === null && ['version', 'asOf'].includes(key)) continue;
    if (key === 'limit' ? !Number.isInteger(value) : typeof value !== 'string') return null;
    params.set(key, String(value));
  }
  const input = parseSearch('/api/search?' + params);
  if (!input) return null;
  if (expanded) {
    if (input.version && !/^[a-f0-9]{64}$/.test(input.version)) return null;
    Object.assign(input, { corpus: 'expanded', ...filters });
  }
  if (Object.hasOwn(body, 'semanticQuery')) {
    if (typeof body.semanticQuery !== 'string' || !body.semanticQuery.trim() ||
        Buffer.byteLength(body.semanticQuery, 'utf8') > 600) return null;
    input.semanticQuery = body.semanticQuery;
  }
  return input;
}

export default async function handleSearch(request, response) {
  const requestId = randomUUID();
  response.setHeader('cache-control', 'no-store');
  response.setHeader('content-type', 'application/json');
  response.setHeader('x-request-id', requestId);
  function send(code, data) {
    response.statusCode = code;
    response.end(JSON.stringify({ ...data, contract: SEARCH_CONTRACT, requestId }));
  }
  const agentPost = request.method === 'POST';
  if (request.method !== 'GET' && !agentPost) {
    response.setHeader('allow', 'GET, POST');
    return send(405, { error: 'method_not_allowed' });
  }
  let input;
  if (agentPost) {
    const authorization = agentAuthorization(request);
    if (authorization === 'unconfigured') return send(503, { error: 'agent_search_not_configured' });
    if (authorization !== 'allowed') return send(401, { error: 'agent_search_unauthorized' });
    try {
      if (new URL(request.url, 'http://localhost').search) return send(400, { error: 'invalid_search_parameters' });
      input = parseSearchBody(await readSearchBody(request));
    } catch {
      return send(400, { error: 'invalid_search_parameters' });
    }
  } else input = parseSearch(request.url);
  if (!input) return send(400, { error: 'invalid_search_parameters' });
  if (!agentPost && process.env.VERCEL_ENV === 'production' && input.mode !== 'lexical' && !demoCaller(request)) {
    return send(401, { error: 'demo_pass_required' });
  }
  const admission = await admit(request, input.mode === 'hybrid' ? 'vector' : input.mode);
  if (admission === 'unavailable') return send(503, { error: 'admission_unavailable' });
  if (admission === 'limited') {
    response.setHeader('retry-after', '60');
    return send(429, { error: 'rate_limited' });
  }
  const trace = beginIndexTrace('index.search', requestId, undefined, request.headers);
  try {
    const { evidence, freshness, retired: vectorsRetired, actualMode, fallbackReason, ...expanded } =
      await trace.stage('index.retrieve', () => input.corpus === 'expanded'
        ? expandedEvidence(input) : searchWithContext(input));
    const status = evidence.length ? 'ok' : 'no_evidence';
    trace.finish(status);
    return send(200, { status, mode: actualMode ?? input.mode, evidence, freshness, traceId: trace.traceId,
      ...(input.corpus === 'expanded' ? { releaseId: expanded.releaseId, expandedGeneration: expanded.expandedGeneration,
        historicalEvidenceOnly: true, requestedInstruments: expanded.requestedInstruments,
        requestedLocators: expanded.requestedLocators, missingLocators: expanded.missingLocators,
        ...(expanded.reason ? { reason: expanded.reason } : {}) } : {}),
      ...(fallbackReason ? { requestedMode: input.mode, reason: fallbackReason } : {}),
      ...(vectorsRetired ? { reason: 'historical_vectors_retired', availableMode: 'lexical' } : {}),
    });
  } catch (error) {
    if (error instanceof ExpandedUnavailableError || error instanceof ExpandedPinError) {
      const reason = error instanceof ExpandedPinError ? 'expanded_release_changed' : 'expanded_release_unavailable';
      trace.finish(reason, true);
      return send(error instanceof ExpandedPinError ? 409 : 503, { error: reason });
    }
    if (error instanceof IndexChangedError) {
      trace.finish('index_changed_during_request', true);
      response.setHeader('retry-after', '1');
      return send(503, { error: 'index_changed_during_request' });
    }
    trace.finish('search_unavailable', true);
    console.error(JSON.stringify({ event: 'index.search_failed', requestId, mode: input.mode }));
    return send(503, { error: 'search_unavailable' });
  }
}
