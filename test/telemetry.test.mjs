import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { InMemorySpanExporter } from '@opentelemetry/sdk-trace';
import { beginIndexTrace, indexTraceProvider, registeredResource, modelTraceHeaders, recordModelUsage } from '../lib/telemetry.js';

test('groups operation phases and records only allowlisted metadata', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = indexTraceProvider(exporter);
  const run = beginIndexTrace('index.answer', 'request-fixture', provider);
  assert.equal(await run.stage('index.retrieve', async () => 'private source text'), 'private source text');
  await assert.rejects(run.stage('index.generate', async () => { throw new Error('private upstream error'); }));
  run.finish('answer_unavailable', true);
  await provider.forceFlush();
  const [retrieval, generation, root] = exporter.getFinishedSpans();
  assert.equal(retrieval.parentSpanContext.spanId, root.spanContext().spanId);
  assert.equal(generation.spanContext().traceId, run.traceId);
  assert.equal(root.attributes['index.request_id'], 'request-fixture');
  assert.equal(root.attributes['index.outcome'], 'answer_unavailable');
  assert.equal(generation.events.length, 0);
  assert.equal(retrieval.attributes['session.id'], 'request-fixture');
  assert.equal(retrieval.attributes['gen_ai.operation.name'], 'execute_tool');
  await provider.shutdown();
});

test('exports an OTLP protobuf payload to a local collector', async () => {
  const received = [];
  const collector = createServer(async (req, res) => {
    const parts = [];
    for await (const chunk of req) parts.push(chunk);
    received.push({ url: req.url, type: req.headers['content-type'], body: Buffer.concat(parts) });
    res.writeHead(200, { 'content-type': 'application/x-protobuf' }).end();
  });
  collector.listen(0, '127.0.0.1');
  await once(collector, 'listening');
  const provider = indexTraceProvider(new OTLPTraceExporter({
    url: `http://127.0.0.1:${collector.address().port}/v1/traces`, timeoutMillis: 1000,
  }));
  try {
    const run = beginIndexTrace('index.search', 'protobuf-test', provider);
    await run.stage('index.retrieve', async () => 'private probe payload');
    await run.finish('ok');
    await provider.forceFlush();
    assert.equal(received.length, 1);
    assert.equal(received[0].url, '/v1/traces');
    assert.match(received[0].type, /application\/x-protobuf/);
    assert.ok(received[0].body.includes(Buffer.from('index.retrieve')));
    assert.equal(received[0].body.includes(Buffer.from('private probe payload')), false);
  } finally {
    await provider.shutdown();
    await new Promise((resolve) => collector.close(resolve));
  }
});


test('continues a valid remote parent and rejects malformed trace context', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = indexTraceProvider(exporter);
  const parent = '00-1234567890abcdef1234567890abcdef-1234567890abcdef-01';
  const run = beginIndexTrace('index.search', 'correlated', provider, { traceparent: parent });
  await run.finish('ok');
  const first = exporter.getFinishedSpans()[0];
  assert.equal(first.spanContext().traceId, '1234567890abcdef1234567890abcdef');
  assert.equal(first.parentSpanContext.spanId, '1234567890abcdef');
  const invalid = beginIndexTrace('index.search', 'invalid', provider, { traceparent: '00-' + '0'.repeat(32) + '-1234567890abcdef-01' });
  await invalid.finish('ok');
  assert.equal(exporter.getFinishedSpans()[1].parentSpanContext, undefined);
  await provider.shutdown();
});


test('Register environment binds service and agent resource attributes without arbitrary data', () => {
  assert.deepEqual(registeredResource({ OTEL_SERVICE_NAME: 'registered-demo', OTEL_RESOURCE_ATTRIBUTES: 'service.name=other,gen_ai.agent.id=AGT-fixture,private.key=secret' }), { 'service.name': 'registered-demo', 'gen_ai.agent.id': 'AGT-fixture' });
});


test('model headers and usage stay bound to the active asynchronous stage', async () => {
  const exporter = new InMemorySpanExporter();
  const provider = indexTraceProvider(exporter);
  const run = beginIndexTrace('index.answer', 'model-trace', provider);
  await run.stage('index.generate', async () => {
    await Promise.resolve();
    assert.equal(modelTraceHeaders().traceparent.split('-')[1], run.traceId);
    recordModelUsage('fixture-model', { prompt_tokens: 12, completion_tokens: 4, private: 'secret' });
  });
  assert.deepEqual(modelTraceHeaders(), {});
  await run.finish('ok');
  const generated = exporter.getFinishedSpans()[0];
  assert.equal(generated.attributes['gen_ai.usage.input_tokens'], 12);
  assert.equal(generated.attributes['gen_ai.usage.output_tokens'], 4);
  assert.equal(generated.attributes.private, undefined);
  await provider.shutdown();
});
