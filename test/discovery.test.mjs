import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { discoverOfficial, normalizeObservations } from '../lib/discovery.js';

const fixture = JSON.parse(await readFile(new URL('../fixtures/cellar-discovery.json', import.meta.url)));
const host = 'https://publications.europa.eu/resource/';
const original = host + 'celex/32024R1689';
const update = host + 'oj/L_202601744';

function rdf(subject, statements) {
  return `<rdf:RDF xmlns:rdf="http://www.w3.org/1999/02/22-rdf-syntax-ns#" xmlns:cdm="http://publications.europa.eu/ontology/cdm#">
    <rdf:Description rdf:about="${subject}">${statements}</rdf:Description></rdf:RDF>`;
}

function response(xml) {
  return new Response(xml, { headers: { 'content-type': 'application/rdf+xml' } });
}

test('official fixture collapses CELEX aliases without losing the official URLs', () => {
  const result = normalizeObservations(fixture.observations);
  assert.equal(result.known, fixture.expected.known);
  assert.equal(result.duplicates, fixture.expected.duplicates);
  assert.deepEqual(result.candidates.map(({ celex }) => celex), fixture.expected.pending_review);
  assert.equal(result.candidates[0].urls.length, 2);
});

test('verifies a reciprocal relationship and treats a listing without changes as a success', async () => {
  const feeds = new Map([
    [original, rdf(original, `<cdm:amended_by rdf:resource="${update}"/>`)],
    [update, rdf(update, `<cdm:work_id_document>celex:32026R1744</cdm:work_id_document><cdm:amends rdf:resource="${original}"/>`)],
  ]);
  const result = await discoverOfficial(async (url) => response(feeds.get(url)));
  assert.equal(result.provenance.length, 2);
  assert.equal(normalizeObservations(result.observations).candidates[0].celex, '32026R1744');
  const unchanged = await discoverOfficial(async () => response(rdf(original, '')));
  assert.deepEqual(normalizeObservations(unchanged.observations).candidates, []);
});

test('verified repeal is queued as review evidence', async () => {
  const lead = rdf(original, `<cdm:repealed_by rdf:resource="${update}"/>`);
  const result = await discoverOfficial(async (url) => response(url === original ? lead : rdf(update,
    `<cdm:work_id_document>celex:32026R1744</cdm:work_id_document><cdm:repeals rdf:resource="${original}"/>`)));
  assert.equal(normalizeObservations(result.observations).candidates[0].relationship, 'repeals');
  await assert.rejects(discoverOfficial(async (url) => response(url === original ? lead :
    rdf(update, `<cdm:work_id_document>celex:32026R1744</cdm:work_id_document><cdm:amends rdf:resource="${original}"/>`))),
  /reciprocal/);
});

test('fails closed on empty, truncated, unrelated or unavailable metadata', async () => {
  await assert.rejects(discoverOfficial(async () => response('')), /empty/);
  await assert.rejects(discoverOfficial(async () => response('<rdf:')), /root element|unclosed|unexpected/i);
  await assert.rejects(discoverOfficial(async () => response(rdf(update, ''))), /different subject/);
  await assert.rejects(discoverOfficial(async () => { throw new Error('timeout'); }), /timeout/);
  const lead = rdf(original, `<cdm:amended_by rdf:resource="${update}"/>`);
  await assert.rejects(discoverOfficial(async (url) => response(url === original ? lead :
    rdf(update, '<cdm:work_id_document>celex:32026R1744</cdm:work_id_document>'))), /reciprocal/);
});

test('rejects off-host redirects before following them', async () => {
  let calls = 0;
  await assert.rejects(discoverOfficial(async () => {
    calls++;
    return Response.redirect('https://example.net/resource/metadata', 302);
  }), /Unexpected official metadata URL/);
  assert.equal(calls, 1);
});
