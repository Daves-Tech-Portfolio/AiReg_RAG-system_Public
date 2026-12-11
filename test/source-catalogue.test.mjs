import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

const { sources } = JSON.parse(readFileSync(new URL('../public/source-catalogue.json', import.meta.url)));
const publicFields = new Set([
  'id', 'title', 'jurisdiction', 'region', 'authority', 'issuer', 'edition', 'canonicalUrl',
  'sectors', 'publishedOn', 'editionDate', 'lawsInEffectAsOf', 'language', 'translationStatus', 'releasedVersion',
]);

test('source catalogue publishes approved metadata without capture or ingestion details', () => {
  assert.ok(sources.some(source => source.sectors?.includes('finance')));
  assert.equal(new Set(sources.map(source => source.id)).size, sources.length);
  for (const source of sources) {
    const url = new URL(source.canonicalUrl);
    assert.equal(url.protocol, 'https:');
    assert.equal(url.username, '');
    assert.equal(url.password, '');
    assert.ok(source.issuer && source.edition && source.authority && source.jurisdiction);
    assert.ok(Object.entries(source).every(([key, value]) => publicFields.has(key) &&
      (key === 'sectors' ? Array.isArray(value) && value.every(sector => typeof sector === 'string') : typeof value === 'string')));
  }
  assert.deepEqual(sources.filter(source => source.releasedVersion).map(source => source.releasedVersion), [
    '32024R1689-oj-en-2024-07-12',
  ]);
});

test('the public catalogue links each registered official edition', () => {
  const registry = JSON.parse(readFileSync(new URL('../sources/registry.json', import.meta.url)));
  const byId = new Map(sources.map(source => [source.id, source]));
  for (const { id, canonicalUrl } of registry.sources) {
    assert.equal(byId.get(id)?.canonicalUrl, canonicalUrl, id);
  }
});
