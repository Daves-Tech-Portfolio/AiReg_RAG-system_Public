import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { test } from 'node:test';
import { checkSnapshot } from '../lib/snapshot-monitor.js';

const original = '<html xmlns="http://www.w3.org/1999/xhtml"><body>Fixture</body></html>';
const originalSha = createHash('sha256').update(original).digest('hex');
const source = { sha256: originalSha, snapshot_url: 'https://publications.europa.eu/resource/cellar/fixture/DOC_1' };
const response = (text) => new Response(text, { headers: { 'content-type': 'application/xhtml+xml', etag: '"test"' } });

test('detects unchanged and changed content, and honours conditional validators', async () => {
  const current = await checkSnapshot(source, null, async () => response(original));
  assert.equal(current.status, 'unchanged');
  const next = await checkSnapshot(source, null, async () => response(original.replace('Fixture', 'Updated')));
  assert.equal(next.status, 'changed');
  const unchangedChange = await checkSnapshot(source, {
    observed_sha256: next.sha256, etag: next.etag,
  }, async (_, options) => {
    assert.equal(options.headers['if-none-match'], '"test"');
    return new Response(null, { status: 304 });
  });
  assert.equal(unchangedChange.status, 'changed');
  assert.equal(unchangedChange.fetched, false);
});

test('rejects incomplete snapshots and unexpected not-modified responses', async () => {
  await assert.rejects(checkSnapshot(source, null, async () => response('<html>')), /unclosed|unexpected/i);
  await assert.rejects(checkSnapshot(source, null, async () => new Response(null, { status: 304 })), /Unsolicited/);
  await assert.rejects(checkSnapshot({ ...source, snapshot_url: 'https://example.test/resource/cellar/a' },
    null, async () => assert.fail('No external fetch expected')), /approved publisher/);
});
