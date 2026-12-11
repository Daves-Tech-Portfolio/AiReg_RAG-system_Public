import assert from 'node:assert/strict';
import { test } from 'node:test';
import { approvedCapture, councilTreatyArticles, singaporePdpaSections, ukEnactedSections } from '../lib/global-sources.mjs';
import { digest } from '../lib/staged-corpus.mjs';
import { checkSnapshot } from '../lib/snapshot-monitor.js';

test('UK monitoring compares selected enacted provisions and ignores publisher metadata order', async () => {
  const expected = '<Legislation><Metadata><a/><b/></Metadata><P1 id="section-8"><Pnumber>8</Pnumber><Text>Provision</Text></P1></Legislation>';
  const body = expected.replace('<a/><b/>', '<b/><a/>');
  const source = {
    format: 'uk-enacted-xml', snapshot_url: 'https://www.legislation.gov.uk/ukpga/2018/12/enacted/data.xml',
    provisions: ['8'], sha256: digest(expected), monitorChecksumScope: 'selected_enacted_sections',
  };
  source.monitorSha256 = digest(JSON.stringify(ukEnactedSections(Buffer.from(expected), source)));
  const response = content => async () => new Response(content, { headers: { 'content-type': 'application/xml' } });
  assert.equal((await checkSnapshot(source, null, response(body))).status, 'unchanged');
  assert.equal((await checkSnapshot(source, null, response(body.replace('Provision', 'Amended text')))).status, 'changed');
});

test('treaty articles require the pinned treaty identity and sequential article boundaries', () => {
  const title = 'Council of Europe Treaty Series - No. 225\nFramework Convention on Artificial Intelligence\n';
  const articles = Array.from({ length: 36 }, (_, i) => `Article ${i + 1} – Heading\nAuthentic article.\n`).join('\n');
  const sections = councilTreatyArticles(title + articles);
  assert.equal(sections.at(-1).locator, 'art_36');
  assert.throws(() => councilTreatyArticles(title + articles.replace('Article 20','Article 21')), /numbering/);
});

test('Singapore PDF sections use the versioned statutory body and exclude adjacent headings', () => {
  const title = 'THE STATUTES OF THE REPUBLIC OF SINGAPORE\nPERSONAL DATA PROTECTION\n' +
    'Informal Consolidation – version in force from 16/10/2026\nAn Act to govern the use of data.\n';
  const body = 'Consent required\n 13. The organisation must obtain consent.\nProvision of consent\n 14. A second provision.\n';
  const source = { lawsInEffectAsOf: '2026-10-16', provisions: ['13'] };
  assert.equal(singaporePdpaSections(title + body, source)[0].text,
    'Consent required 13. The organisation must obtain consent.');
  assert.throws(() => singaporePdpaSections(title + body, { ...source, lawsInEffectAsOf: '2026-10-15' }), /version/);
  assert.equal(approvedCapture('sg-act-pdf', new URL('https://sso.agc.gov.sg/Act/PDPA2012?ValidDate=20261016&ViewType=Pdf')), true);
  assert.equal(approvedCapture('sg-act-pdf', new URL('https://sso.agc.gov.sg/Act/PDPA2012?ValidDate=20261016&ViewType=Pdf&extra=1')), false);
});
