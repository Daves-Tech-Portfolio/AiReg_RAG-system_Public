import assert from 'node:assert/strict';
import { test } from 'node:test';
import health from '../api/health.js';

function invoke(method) {
  const headers = new Map();
  const response = {
    statusCode: 200,
    setHeader: (key, value) => headers.set(key, value),
    end(value) { this.body = JSON.parse(value); },
  };
  health({ method }, response);
  assert.equal(response.body.requestId, headers.get('x-request-id'));
  return { ...response, headers };
}

test('GET returns liveness and request correlation', () => {
  const result = invoke('GET');
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.status, 'ok');
  assert.ok(result.body.release);
  assert.equal(result.headers.get('cache-control'), 'no-store');
});

test('POST is rejected and advertises GET', () => {
  const result = invoke('POST');
  assert.equal(result.statusCode, 405);
  assert.equal(result.headers.get('allow'), 'GET');
});
