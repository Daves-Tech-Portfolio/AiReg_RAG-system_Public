import assert from 'node:assert/strict';
import { test } from 'node:test';
import { discoverNewRegulation, monitoredSources } from '../lib/source-registry.js';
import { readMonitoringFindings } from '../scripts/source-monitoring-findings.mjs';

test('the review registry excludes monitored captures', () => {
  assert.deepEqual(monitoredSources, []);
});

test('new instrument discovery distinguishes dates and verifies publisher identity', async () => {
  const now = new Date('2026-12-10T07:00:00Z');
  const regulation = id => ({ id: { value: id }, title: { value: 'Artificial intelligence test law' },
    date: { value: '2026-12-02' } });
  const rule = { document_number: '2026-25000', publication_date: '2026-12-03', type: 'Rule',
    title: 'Test rule', html_url: 'https://www.federalregister.gov/documents/2026/12/03/2026-25000/test-rule' };
  function officialResponse({ html_url = rule.html_url } = {}) {
    return async (url, { redirect }) => {
      assert.equal(redirect, 'error');
      return Response.json(url.startsWith('https://publications.europa.eu/') ?
        { results: { bindings: [regulation('32026R1000')] } } :
        { results: [{ ...rule, html_url }], total_pages: 1 });
    };
  }
  const result = await discoverNewRegulation(officialResponse(), now);
  assert.deepEqual(result.leads.map(({ id, dateKind }) => [id, dateKind]),
    [['32026R1000', 'publication_date'], ['2026-25000', 'publication_date']]);
  assert.equal(result.coverage.truncated, false);
  await assert.rejects(discoverNewRegulation(officialResponse({ html_url: 'https://example.test/2026-25000' }), now),
    /Invalid US listing entry/);
});

test('all registered snapshot changes and new editions can enter the proposal queue', async () => {
  const changedSha = '0'.repeat(64);
  const client = { query: async (_, parameters) => parameters ? {
    rows: parameters[0].map(source_url => ({ source_url, status: 'changed', observed_sha256: changedSha })),
  } : {
    rows: [{ detail: { monitoring: { linked: [{ subject: '32024R1689',
      candidates: [{ celex: '32026R1744', relationship: 'amends', urls: [] }] }],
    newRegulation: { leads: [{ id: '32026R2000' }] }, editions: [{ kind: 'new_edition', editionYear: 2025 }] } } }],
  } };
  const evidence = await readMonitoringFindings(client, '32026R1744');
  assert.deepEqual(evidence.map(item => item.kind),
    [...monitoredSources.map(() => 'snapshot_changed'), 'new_regulation', 'new_edition']);
  assert.deepEqual(evidence.slice(0, monitoredSources.length).map(item => item.sourceId), monitoredSources.map(source => source.id));
});
