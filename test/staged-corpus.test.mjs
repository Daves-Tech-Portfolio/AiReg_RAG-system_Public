import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { digest, europeanSections, parsePinnedSource, splitSection, usCodeSection, usCodeSection45 } from '../lib/staged-corpus.mjs';
import registry from './fixtures/expanded-source-metadata.json' with { type: 'json' };

const consolidation = registry.sources.find(source => source.id === 'eu-ai-act-02024r1689-20260727-en');

test('the dated AI Act consolidation keeps inserted articles, canonical anchors and clean legal text', () => {
  const raw = Buffer.from(`<root>
    <div id="art_4"><p>Article 4 literacy.</p></div>
    <div id="art_4a"><a href="#layer">▼M1</a><p>Inserted provision.</p></div>
    <div id="art_113"><a href="#layer">▼B</a><p>Application dates.</p></div>
  </root>`);
  const pin = { ...consolidation, expected: { article: 3 }, bytes: raw.length, sha256: digest(raw) };
  const { members } = parsePinnedSource(raw, pin, europeanSections);
  assert.deepEqual(members.map(row => [row.locator, row.url, row.text]), [
    ['art_4', consolidation.canonicalUrl + '#art_4', 'Article 4 literacy.'],
    ['art_4A', consolidation.canonicalUrl + '#art_4a', 'Inserted provision.'],
    ['art_113', consolidation.canonicalUrl + '#art_113', 'Application dates.'],
  ]);
  assert.throws(() => europeanSections(raw, {
    ...consolidation, canonicalUrl: consolidation.canonicalUrl.replace('2026-07-27', '2026-07-28'),
  }), /dated English edition/);
  assert.deepEqual(europeanSections(raw).map(row => row.locator), ['art_4', 'art_113']);
});

const protectedConsolidationDirectory = process.env.AIREG_CONSOLIDATED_SOURCE_DIR;

test('the protected consolidated snapshot preserves Articles 4 and 113 and every inserted locator',
  { skip: !protectedConsolidationDirectory }, async () => {
    const raw = await readFile(join(protectedConsolidationDirectory, consolidation.file));
    const { counts, members } = parsePinnedSource(raw, consolidation, europeanSections);
    assert.deepEqual(counts, { article: 119, annex: 14 });
    assert.equal(members.length, 233);
    for (const [locator, pattern] of [
      ['art_4', /does not require providers or deployers to guarantee any specific level of AI literacy/],
      ['art_113', /Chapters I and II shall apply from 2 February 2025.*Article 5\(1a\) and \(1b\) which shall apply from 2 December 2026/],
    ]) {
      const text = members.filter(row => row.locator === locator).map(row => row.text).join(' ');
      assert.match(text, pattern);
      assert.doesNotMatch(text, /[▼►◄]/);
    }
    for (const locator of ['art_4A', 'art_60A', 'art_75A', 'art_75B', 'art_75C', 'art_75D']) {
      assert.ok(members.some(row => row.locator === locator &&
        row.url === consolidation.canonicalUrl + '#' + locator.toLowerCase()));
    }
  });

test('shared text retains source-specific citations and refuses changed snapshot bytes', () => {
  const raw = Buffer.from('<root><div id="art_1"><p>This is a rule.</p></div><div id="rct_1">Context.</div></root>');
  const source = { id: 'a', bytes: raw.length, sha256: digest(raw), canonicalUrl: 'https://example.test/a',
    expected: { article: 1, recital: 1 } };
  const first = parsePinnedSource(raw, source, europeanSections).members;
  const second = parsePinnedSource(raw, { ...source, id: 'b', canonicalUrl: 'https://example.test/b' },
    europeanSections).members;
  assert.equal(first[0].payloadHash, second[0].payloadHash);
  assert.notEqual(first[0].url, second[0].url);
  assert.equal(first[1].kind, 'recital');
  assert.throws(() => parsePinnedSource(Buffer.from(raw.toString().replace('rule', 'test')), source,
    europeanSections), /identity mismatch/);
  assert.throws(() => parsePinnedSource(raw, { ...source, expected: { article: 2, recital: 1 } },
    europeanSections), /section count/);
});

test('long provisions split without losing words or introducing new locators', () => {
  const text = 'legal wording '.repeat(400).trim();
  const chunks = splitSection(text);
  assert.ok(chunks.length > 1);
  assert.ok(chunks.every(chunk => chunk.length <= 2400));
  assert.equal(chunks.join(' '), text);
});

test('the US statute parser requires all subsections and ignores editorial notes', () => {
  const subsections = [...'abcdefghijklmn'].map(letter => `<h4 class="subsection-head">(${letter}) Heading</h4>
    <p>Statutory language&mdash;example.</p>`).join('');
  const raw = Buffer.from(`<!-- documentid:15_45 example --><!-- field-start:statute -->${subsections}
    <!-- field-end:statute --><p>Editorial content</p>`);
  const rows = usCodeSection45(raw);
  assert.equal(rows.length, 14);
  assert.equal(rows[0].locator, 'usc_15_45/a');
  assert.equal(rows[0].fragment, null);
  assert.match(rows[0].text, /language—example/);
  assert.ok(rows.every(row => !row.text.includes('Editorial')));
  assert.throws(() => usCodeSection45(Buffer.from(raw.toString().replace('(n)', '(x)'))), /coverage/);
});

test('the general U.S. Code adapter preserves the statute, pins the section and keeps numeric EU annexes', () => {
  const url = 'https://www.govinfo.gov/content/pkg/USCODE-2024-title15/html/USCODE-2024-title15-chap91-sec6501.htm';
  const source = { captureUrl: url, canonicalUrl: url };
  const raw = Buffer.from('<!-- documentid:15_6501 currentthrough:20250106 --><!-- field-start:statute -->' +
    '<p>Definition&ndash;the text.</p><!-- field-end:statute --><p>Editorial note</p>');
  assert.deepEqual(usCodeSection(raw, source), [
    { locator: 'usc_15_6501', kind: 'section', fragment: null, text: 'Definition–the text.' },
  ]);
  assert.throws(() => usCodeSection(Buffer.from(raw.toString().replace('15_6501', '15_6502')), source), /Unknown GPO section/);
  assert.equal(europeanSections(Buffer.from('<div id="anx_1"><p>Annex material</p></div>'))[0].fragment, 'anx_1');
});
