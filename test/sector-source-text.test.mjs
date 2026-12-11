import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvedCanonical, approvedCapture, ecfrSections } from '../lib/global-sources.mjs';
import { australianActSections } from '../lib/sector-source-text.mjs';

test('dated eCFR captures bind XML content, citation section and edition', () => {
  const source = {
    format: 'us-ecfr-xml',
    captureUrl: 'https://www.ecfr.gov/api/versioner/v1/full/2026-12-09/title-12.xml?part=1002&section=1002.9',
    canonicalUrl: 'https://www.ecfr.gov/on/2026-12-09/title-12/section-1002.9',
  };
  assert.ok(approvedCapture(source.format, new URL(source.captureUrl)));
  const xml = Buffer.from('<DIV8 N="1002.9" TYPE="SECTION"><HEAD>§ 1002.9 Notifications.</HEAD><P>Test rule.</P></DIV8>');
  assert.deepEqual(ecfrSections(xml, source), [{
    locator: 'cfr_12_1002_9', fragment: null, kind: 'section', text: '§ 1002.9 Notifications. Test rule.',
  }]);
  assert.throws(() => ecfrSections(xml, { ...source, canonicalUrl: source.canonicalUrl.replace('12-09', '12-08') }),
    /Unexpected eCFR identity/);
  assert.throws(() => ecfrSections(Buffer.from(xml.toString().replace('1002.9', '1002.7')), source),
    /Unexpected eCFR section/);
});

test('Australia consumer-law extraction isolates Schedule 2 from identically numbered acting provisions', () => {
  const body = Buffer.from(`
    <p class="ActHead5" id="navPoint_1">48 Resale price maintenance</p><p>Distractor.</p>
    <p class="ActHead1" id="navPoint_2">Schedule 2—The Australian Consumer Law</p>
    <p class="ActHead5" id="navPoint_3">48 Single price</p><p>Test price rule.</p>
    <p class="ActHead1" id="navPoint_4">Schedule 3—Other material</p>
    <p class="ActHead5" id="navPoint_5">48 Other section</p><p>Distractor.</p>
  `);
  assert.deepEqual(australianActSections(body, { id: 'au-consumer-law-20261027', provisions: ['sec_48'] }), [
    { locator: 'sec_48', fragment: null, kind: 'section', text: '48 Single price Test price rule.' },
  ]);
  const capture = new URL('https://www.legislation.gov.au/C2004A00109/2026-10-27/2026-10-27/text/original/epub/OEBPS/document_4/document_4.html');
  assert.ok(approvedCapture('au-legislation-html', capture));
  assert.equal(approvedCanonical('au-legislation-html',
    new URL('https://www.legislation.gov.au/C2004A00109/2026-10-26/text'), capture), false);
});
