import { AsyncLocalStorage } from 'node:async_hooks';
import { ROOT_CONTEXT, SpanStatusCode, trace } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { resourceFromAttributes } from '@opentelemetry/resources';
import { BatchSpanProcessor, TracerProvider } from '@opentelemetry/sdk-trace';
import { waitUntil } from '@vercel/functions';

let provider;
const activeSpan = new AsyncLocalStorage();

export function modelTraceHeaders() {
  const span = activeSpan.getStore();
  if (!span) return {};
  const { traceId, spanId, traceFlags } = span.spanContext();
  return { traceparent: `00-${traceId}-${spanId}-${(traceFlags & 1).toString(16).padStart(2, '0')}` };
}

export function recordModelUsage(model, usage = {}, operation = 'chat') {
  const span = activeSpan.getStore();
  if (!span) return;
  span.setAttribute('gen_ai.operation.name', operation);
  if (typeof model === 'string' && /^[a-zA-Z0-9._:/-]{1,100}$/.test(model)) span.setAttribute('gen_ai.request.model', model);
  for (const [source, target] of [['prompt_tokens', 'input_tokens'], ['completion_tokens', 'output_tokens']]) {
    const value = usage?.[source];
    if (Number.isSafeInteger(value) && value >= 0) span.setAttribute('gen_ai.usage.' + target, value);
  }
}


export function registeredResource(env = process.env) {
  const attributes = Object.fromEntries((env.OTEL_RESOURCE_ATTRIBUTES ?? '').split(',').filter(Boolean)
    .map((part) => { const at = part.indexOf('='); return [part.slice(0, at).trim(), part.slice(at + 1).trim()]; })
    .filter(([key, value]) => ['service.name', 'gen_ai.agent.id'].includes(key) && /^[a-zA-Z0-9._-]{1,100}$/.test(value)));
  if (env.OTEL_SERVICE_NAME && /^[a-zA-Z0-9._-]{1,100}$/.test(env.OTEL_SERVICE_NAME)) attributes['service.name'] = env.OTEL_SERVICE_NAME;
  return attributes;
}

export function indexTraceProvider(exporter, resource = registeredResource()) {
  return new TracerProvider({
    resource: resourceFromAttributes({ 'service.name': 'ai-regulatory-index', ...resource }),
    spanProcessors: [new BatchSpanProcessor({ exporter, exportTimeoutMillis: 2500 })],
  });
}

function configuredProvider() {
  if (provider) return provider;
  const endpoint = process.env.INDEX_OTEL_TRACES_ENDPOINT ?? process.env.OTEL_EXPORTER_OTLP_TRACES_ENDPOINT
    ?? (process.env.OTEL_EXPORTER_OTLP_ENDPOINT ? process.env.OTEL_EXPORTER_OTLP_ENDPOINT.replace(/\/$/, '') + '/v1/traces' : undefined);
  const headers = Object.fromEntries((process.env.OTEL_EXPORTER_OTLP_HEADERS ?? '').split(',').map((part) => {
    const at = part.indexOf('='); return [part.slice(0, at).trim(), part.slice(at + 1).trim()];
  }));
  const token = process.env.INDEX_OTEL_INGEST_TOKEN ?? headers['x-wrangle-ingest-token'];
  if (!endpoint || !token) return undefined;
  const approved = ['https://staging-otel.wrangleai.com/v1/traces', 'https://otel.wrangleai.com/v1/traces'];
  if (!approved.includes(endpoint)) {
    console.error('Index trace endpoint is outside the WrangleAI allowlist');
    return undefined;
  }
  if ((process.env.OTEL_EXPORTER_OTLP_PROTOCOL ?? 'http/protobuf') !== 'http/protobuf') {
    console.error('Index trace protocol must be http/protobuf');
    return undefined;
  }
  const exporter = new OTLPTraceExporter({
    url: endpoint, headers: { 'x-wrangle-ingest-token': token }, timeoutMillis: 2000,
  });
  const send = exporter.export.bind(exporter);
  exporter.export = (spans, callback) => send(spans, (result) => {
    console.info(JSON.stringify({ event: 'index.trace_export', outcome: result.code === 0 ? 'accepted' : 'failed', spans: spans.length }));
    callback(result);
  });
  provider = indexTraceProvider(exporter);
  return provider;
}

export function incomingTraceContext(headers = {}) {
  const value = typeof headers.get === 'function' ? headers.get('traceparent') : headers.traceparent;
  const match = /^00-([a-f0-9]{32})-([a-f0-9]{16})-(0[01])$/.exec(value ?? '');
  if (!match || /^0+$/.test(match[1]) || /^0+$/.test(match[2])) return ROOT_CONTEXT;
  return trace.setSpanContext(ROOT_CONTEXT, {
    traceId: match[1], spanId: match[2], traceFlags: parseInt(match[3], 16), isRemote: true,
  });
}

export function beginIndexTrace(operation, requestId, telemetry = configuredProvider(), headers = {}) {
  if (!telemetry) return { stage: (_, run) => run(), finish: () => {} };
  const tracer = telemetry.getTracer('regulatory-index');
  const session = headers['x-aireg-session-id'];
  const sessionAttributes = typeof session === 'string' && /^[a-zA-Z0-9_-]{1,100}$/.test(session)
    ? { 'session.id': session } : { 'session.id': requestId };

  const root = tracer.startSpan(operation, { attributes: { 'index.request_id': requestId, ...sessionAttributes, 'gen_ai.operation.name': 'execute_tool', 'gen_ai.tool.name': operation } }, incomingTraceContext(headers));
  const parent = trace.setSpan(ROOT_CONTEXT, root);
  return {
    traceId: root.spanContext().traceId,
    async stage(name, run) {
      const span = tracer.startSpan(name, { attributes: { ...sessionAttributes, 'gen_ai.operation.name': name.includes('generate') ? 'chat' : 'execute_tool', 'gen_ai.tool.name': name } }, parent);
      try {
        return await activeSpan.run(span, run);
      } catch (error) {
        span.setStatus({ code: SpanStatusCode.ERROR });
        throw error;
      } finally {
        span.end();
      }
    },
    finish(outcome, failed = false) {
      root.setAttribute('index.outcome', outcome);
      if (failed) root.setStatus({ code: SpanStatusCode.ERROR });
      root.end();
      const flush = telemetry.forceFlush().catch(() => console.error('Index trace export failed'));
      if (process.env.VERCEL === '1') waitUntil(flush);
      return flush;
    },
  };
}
