import assert from 'node:assert/strict';
import test from 'node:test';
import pg from 'pg';
import { consolidatedEuAiAct, originalEuAiAct, retrieveCorpus } from '../lib/corpus-retrieval.js';
import { expandedCoverage, expandedEvidence, ExpandedPinError, ExpandedUnavailableError } from '../lib/expanded-search.js';
import { expandedPacketPayload } from '../lib/expanded-release.js';
import { IndexChangedError } from '../lib/search.js';
import { digest } from '../lib/staged-corpus.mjs';
import searchApi from '../api/search.js';
import { checkSnapshot, snapshotAccessAllowed } from '../lib/snapshot-monitor.js';
import refreshApi from '../api/refresh.js';
import { runRefresh } from '../lib/refresh.js';
import registry from './fixtures/expanded-source-metadata.json' with { type: 'json' };

const releaseId = 'a'.repeat(64);
const sourceId = 'in-dpdp-act-2023-enacted';
const source = registry.sources.find(row => row.id === sourceId);
const manifest = { profile: 'official-text-blocks-v1', purpose: 'Fixture', sources: [source] };
const packet = { manifestSha256: digest(expandedPacketPayload(manifest).slice(0, -1)) };
const basic = { query: 'consent', jurisdiction: 'IN', asOf: '2026-12-10', mode: 'lexical', limit: 5 };
const hit = { source_id: sourceId, locator: 'sec_6', ordinal: 1, body: 'Consent may be withdrawn.',
  hash: digest('Consent may be withdrawn.'), distance: null, authority: 'statute', jurisdiction: 'IN',
  source_title: source.title, edition: source.edition, snapshot_date: source.publishedOn,
  citation_url: source.canonicalUrl };
function published({ active = releaseId, generationChanged = false, badMetadata = false, noAudit = false,
  sources = manifest.sources } = {}) {
  const sourceManifest = { ...manifest, sources };
  const sorted = [...sources].sort((a, b) => a.id < b.id ? -1 : 1);
  const approved = sources === manifest.sources ? packet :
    { manifestSha256: digest(expandedPacketPayload({ ...sourceManifest, sources: sorted }).slice(0, -1)) };
  let reads = 0;
  return { query: async sql => {
    if (sql.includes('FROM public.expanded_release_state')) return { rows: [{ releaseId: active,
      generation: generationChanged && reads++ ? 2 : 1 }] };
    if (sql.includes('SELECT approved.packet')) return { rows: noAudit ? [] : [{ packet: approved,
      source_manifest: badMetadata ? { ...sourceManifest, purpose: 'tampered' } : sourceManifest }] };
    if (sql.includes('count(*)::int AS members')) return { rows: [{ sourceId, members: 1 }] };
    assert.fail('Unexpected audit fixture query');
  } };
}

test('only an audited active manifest can serve: environment pins, inactive overrides and stale versions cannot activate', async () => {
  process.env.INDEX_EXPANDED_PREVIEW_RELEASE = releaseId;
  try {
    for (const config of [{ active: null }, { noAudit: true }, { badMetadata: true }]) {
      await assert.rejects(expandedEvidence(basic, { client: published(config),
        retrieve: () => assert.fail('Unapproved retrieval') }), ExpandedUnavailableError);
    }
    await assert.rejects(expandedEvidence({ ...basic, version: 'b'.repeat(64) }, {
      client: published(), retrieve: () => assert.fail('Mismatched pin retrieved'),
    }), ExpandedPinError);
    await assert.rejects(expandedEvidence(basic, {
      client: published({ generationChanged: true }), retrieve: async () => ({ hits: [{ hit }] }),
    }), IndexChangedError);
  } finally { delete process.env.INDEX_EXPANDED_PREVIEW_RELEASE; }
});

test('expanded generation, exact metadata and historical-only boundary survive hits and no_evidence', async () => {
  for (const reason of [null, 'no_eligible_sources']) {
    const result = await expandedEvidence(basic, { client: published(), retrieve: async () => ({
      hits: reason ? [] : [{ hit }], reason, requestedInstruments: [[sourceId]],
    }) });
    assert.equal(result.releaseId, releaseId);
    assert.equal(result.expandedGeneration, 1);
    assert.equal(result.historicalEvidenceOnly, true);
    assert.equal(result.freshness.currentLawUsable, false);
    assert.deepEqual(result.requestedInstruments, [[sourceId]]);
    if (!reason) assert.deepEqual([result.evidence[0].indexVersion, result.evidence[0].indexGeneration,
      result.evidence[0].version, result.evidence[0].edition], [releaseId, 1, sourceId, source.edition]);
  }
});

test('India and Saudi delivery omit passage text while retaining ranked citations and ordinary source delivery', async () => {
  const ids = ['in-dpdp-act-2023-enacted', 'sa-pdpl-m19-m148-ar',
    'sg-pdpa-2012-2026-10-16', 'eu-gdpr-32016r0679-oj-en'];
  const selectedSources = ids.map(id => registry.sources.find(source => source.id === id));
  const sourceManifest = { ...manifest, sources: [...selectedSources].sort((a, b) => a.id < b.id ? -1 : 1) };
  const approved = { manifestSha256: digest(expandedPacketPayload(sourceManifest).slice(0, -1)) };
  const client = { query: async sql => {
    if (sql.includes('FROM public.expanded_release_state')) return { rows: [{ releaseId, generation: 1 }] };
    if (sql.includes('SELECT approved.packet')) return { rows: [{ packet: approved, source_manifest: sourceManifest }] };
    assert.fail('Unexpected delivery projection database read');
  } };
  const hits = selectedSources.map((source, index) => ({ hit: {
    source_id: source.id, locator: `sec_${index + 1}`, ordinal: index + 1,
    body: `Synthetic passage body ${index}.`, source_title: source.title, citation_url: source.canonicalUrl,
    edition: source.edition, snapshot_date: source.lawsInEffectAsOf ?? source.publishedOn,
    jurisdiction: source.jurisdiction, region: source.region, entity: source.entity,
    authority: source.authority, language: source.language, translation_status: source.translationStatus,
  } }));
  const captured = structuredClone(hits);
  const result = await expandedEvidence(basic, { client, retrieve: async () => ({ hits, reason: null }) });
  assert.deepEqual(hits, captured, 'Projection must not modify internally ranked passages');
  assert.deepEqual(result.evidence.map(row => row.sourceId), ids, 'Projection preserves ranked source order');
  for (const [index, row] of result.evidence.entries()) {
    const input = hits[index].hit;
    assert.deepEqual({ sourceId: row.sourceId, provision: row.provision, chunkOrdinal: row.chunkOrdinal,
      version: row.version, indexVersion: row.indexVersion, indexGeneration: row.indexGeneration,
      title: row.title, sourceTitle: row.sourceTitle, url: row.url, edition: row.edition,
      snapshotDate: row.snapshotDate, jurisdiction: row.jurisdiction, region: row.region, entity: row.entity,
      authority: row.authority, language: row.language, translationStatus: row.translationStatus }, {
      sourceId: input.source_id, provision: input.locator, chunkOrdinal: input.ordinal,
      version: input.source_id, indexVersion: releaseId, indexGeneration: 1,
      title: input.source_title, sourceTitle: input.source_title, url: input.citation_url,
      edition: input.edition, snapshotDate: input.snapshot_date, jurisdiction: input.jurisdiction,
      region: input.region, entity: input.entity, authority: input.authority,
      language: input.language, translationStatus: input.translation_status,
    });
    if (index < 2) {
      assert.equal(row.delivery, 'official_link_only');
      assert.equal(Object.hasOwn(row, 'text'), false);
      assert.equal(JSON.stringify(result).includes(input.body), false);
    } else {
      assert.equal(row.text, input.body);
      assert.equal(Object.hasOwn(row, 'delivery'), false);
    }
  }
  assert.equal(result.evidence[2].reuseNotice,
    'Singapore legislation is subject to copyright of the Singapore Government and is reproduced with the permission of AGC. Check Singapore Statutes Online for the latest version.');
  assert.equal(result.evidence[2].reuseTermsUrl, 'https://sso.agc.gov.sg/Terms-of-Use');
  assert.equal(result.evidence[2].latestSourceUrl, 'https://sso.agc.gov.sg/Act/PDPA2012');
});

test('coverage exposes only active source counts and preserves a safe empty state before publication', async () => {
  assert.deepEqual(await expandedCoverage(published({ active: null })),
    { available: true, releaseId: null, generation: 1, sources: [] });
  assert.deepEqual(await expandedCoverage(published()),
    { available: true, releaseId, generation: 1, sources: [{ sourceId, members: 1 }] });
  assert.equal((await expandedCoverage(published({ badMetadata: true }))).available, false);
});

test('expanded original AI Act respects the dated review boundary and preserves other source leads', async () => {
  const actId = originalEuAiAct;
  const original = registry.sources.find(source => source.id === actId);
  const act = { hit: { ...hit, source_id: actId, jurisdiction: 'EU', locator: 'art_4' } };
  const gdpr = { hit: { ...hit, source_id: 'eu-gdpr-32016r0679-oj-en', jurisdiction: 'EU' } };
  const resolveFreshness = async ({ asOf }) => ({ freshness: asOf >= '2026-07-24'
    ? { currentLawUsable: false, reason: 'source_update_pending_review' }
    : { currentLawUsable: true, reason: 'historical_edition' } });
  const run = (asOf, hits, resolve = resolveFreshness) => expandedEvidence(
    { ...basic, jurisdiction: 'EU', asOf }, { client: published({ sources: [original] }), resolveFreshness: resolve,
      retrieve: async () => ({ hits, requestedInstruments: [[actId]] }) });
  assert.deepEqual((await run('2026-07-23', [act])).evidence.map(row => row.sourceId), [actId]);
  const pending = await run('2026-07-24', [act]);
  assert.deepEqual(pending.evidence, []);
  assert.equal(pending.freshness.reason, 'source_update_pending_review');
  assert.equal(pending.freshness.currentLawUsable, false);
  assert.deepEqual(pending.requestedInstruments, [[actId]]);
  const mixed = await run('2026-07-24', [act, gdpr]);
  assert.deepEqual(mixed.evidence.map(row => row.sourceId), [gdpr.hit.source_id]);
  assert.equal(mixed.freshness.reason, 'historical_edition_only');
  await run('2026-07-24', [gdpr], () => assert.fail('No unrelated source status lookup'));
});

test('expanded AI Act evidence requires the approved edition for the requested date', async () => {
  const original = registry.sources.find(source => source.id === originalEuAiAct);
  const consolidation = { ...original, id: consolidatedEuAiAct, lawsInEffectAsOf: '2026-07-27',
    edition: 'Synthetic July consolidation' };
  const acts = [original, consolidation].map(source => ({ hit: { ...hit, source_id: source.id,
    jurisdiction: 'EU', edition: source.edition, locator: 'art_4' } }));
  const gdpr = { hit: { ...hit, source_id: 'eu-gdpr-32016r0679-oj-en', jurisdiction: 'EU' } };
  const read = (asOf, sources, hits = acts, pre = false) => expandedEvidence({ ...basic, jurisdiction: 'EU', asOf }, {
    client: published({ sources }),
    retrieve: async () => ({ hits, reason: null, requestedInstruments: [[originalEuAiAct, consolidatedEuAiAct]] }),
    resolveFreshness: async () => {
      assert.ok(pre, 'Consolidation must use its own approved expanded manifest');
      return { freshness: { currentLawUsable: true } };
    },
  });
  const pre = await read('2026-07-26', [original, consolidation], acts, true);
  assert.deepEqual(pre.evidence.map(row => row.sourceId), [originalEuAiAct]);
  const exact = await read('2026-07-27', [original, consolidation]);
  assert.deepEqual(exact.evidence.map(row => row.sourceId), [consolidatedEuAiAct]);
  assert.equal(exact.freshness.currentLawUsable, false);
  const rollback = await read('2026-07-28', [original]);
  assert.deepEqual(rollback.evidence, []);
  assert.equal(rollback.reason, 'no_eligible_sources');
  const mixed = await read('2026-07-28', [original], [...acts, gdpr]);
  assert.deepEqual(mixed.evidence.map(row => row.sourceId), [gdpr.hit.source_id]);
  assert.deepEqual(mixed.requestedInstruments, [[originalEuAiAct, consolidatedEuAiAct]]);
});

function retrievalFixture({ compatible = true, databaseFails = false } = {}) {
  const calls = [];
  return { calls, client: { query: async (sql, values) => {
    calls.push({ sql, values });
    if (databaseFails) throw new Error('fixture database unavailable');
    if (sql.includes('SELECT 1 FROM corpus_stage.release')) return { rowCount: 1 };
    if (sql.includes('AS compatible')) return { rows: [{ compatible }] };
    if (sql.includes('WITH eligible AS')) return { rows: [{ method: values[10] === 'lexical' ? 'lexical' : 'hybrid',
      hit: { ...hit, distance: values[10] === 'lexical' ? null : 0.1 } }] };
    return { rowCount: 2, rows: [{ source_id: sourceId }, { source_id: 'other' }] };
  } } };
}

test('exact prompt is embedded once; lexical SQL uses canonical query and explicit source filters', async () => {
  const fixture = retrievalFixture(); const embedded = [];
  const result = await retrieveCorpus(fixture.client, releaseId,
    { ...basic, mode: 'hybrid', query: 'DPDP consent', semanticQuery: 'PRIVATE real question', sourceId }, {
      embedQuery: async values => { embedded.push(values); return ['[1]']; },
    });
  assert.deepEqual(embedded, [['PRIVATE real question']]);
  assert.equal(JSON.stringify(fixture.calls).includes('PRIVATE'), false);
  const ranked = fixture.calls.at(-1);
  assert.equal(ranked.values[7], 'DPDP consent');
  assert.deepEqual(ranked.values[12], [sourceId]);
  assert.deepEqual(result.requestedInstruments, [[sourceId]]);
});

test('expanded hybrid fallback is explicit; strict errors and database failures never silently degrade', async () => {
  for (const compatible of [true, false]) {
    const fixture = retrievalFixture({ compatible }); let embeds = 0;
    const result = await retrieveCorpus(fixture.client, releaseId, { ...basic, mode: 'hybrid', fallback: 'lexical' }, {
      embedQuery: async () => { embeds++; throw new Error('private provider error'); },
    });
    assert.equal(result.actualMode, 'lexical');
    assert.equal(result.fallbackReason, compatible ? 'query_embedding_unavailable' : 'query_vectors_unavailable');
    assert.equal(embeds, compatible ? 1 : 0);
  }
  await assert.rejects(retrieveCorpus(retrievalFixture().client, releaseId, { ...basic, mode: 'hybrid' }, {
    embedQuery: async () => { throw new Error('private'); },
  }), /Query embedding unavailable/);
  await assert.rejects(retrieveCorpus(retrievalFixture({ databaseFails: true }).client, releaseId,
    { ...basic, mode: 'hybrid', fallback: 'lexical' }), /fixture database unavailable/);
});

test('instrument groups stay local to a cross-market scope and survive date/filter gaps', async () => {
  const client = { query: async sql => sql.includes('SELECT 1') ? { rowCount: 1 } : { rowCount: 0, rows: [] } };
  const result = await retrieveCorpus(client, releaseId, { ...basic, jurisdiction: 'EU', query: 'Compare GDPR and FCRA' }, {
    embedQuery: () => assert.fail('A source gap must not embed'),
  });
  assert.deepEqual(result.requestedInstruments, [['eu-gdpr-32016r0679-oj-en']]);
  assert.equal(result.reason, 'no_eligible_sources');
  assert.equal((await retrieveCorpus(client, releaseId, { ...basic, jurisdiction: null })).reason, 'jurisdiction_required');
});

test('GB data-protection aliases respect explicit jurisdiction without rewriting explicitly EU law', async () => {
  const uk = ['uk-dpa-2018-enacted', 'uk-duaa-2025-enacted'];
  async function scope(query, jurisdiction) {
    const client = { query: async sql => {
      if (sql.includes('SELECT 1 FROM corpus_stage.release')) return { rowCount: 1 };
      if (sql.includes('WITH eligible AS')) return { rows: [] };
      return { rowCount: 2, rows: (jurisdiction === 'GB' ? uk : ['eu-gdpr-32016r0679-oj-en'])
        .map(source_id => ({ source_id })) };
    } };
    return retrieveCorpus(client, releaseId, { ...basic, query, jurisdiction, mode: 'lexical' }, {
      embedQuery: () => assert.fail('Lexical alias resolution must not embed'),
    });
  }
  for (const query of ['DPA2018 safeguards and GDPR definitions', 'DPA 2018 safeguards',
    'GDPR safeguards', 'U.K. GDPR safeguards', 'United Kingdom GDPR safeguards']) {
    const result = await scope(query, 'GB');
    assert.equal(result.reason, null);
    assert.deepEqual(result.requestedInstruments, [uk]);
  }
  for (const query of ['EU GDPR safeguards', 'European Union General Data Protection Regulation safeguards',
    'Regulation (EU) 2016/679 GDPR safeguards']) {
    const result = await scope(query, 'GB');
    assert.equal(result.reason, 'instrument_outside_scope');
    assert.deepEqual(result.requestedInstruments, [['eu-gdpr-32016r0679-oj-en']]);
  }
  assert.deepEqual((await scope('GDPR safeguards', 'EU')).requestedInstruments, [['eu-gdpr-32016r0679-oj-en']]);
  assert.equal((await scope('UK GDPR safeguards', 'EU')).reason, 'instrument_outside_scope');
});

test('POST expanded requires existing auth/admission and explicit scope; GET stays on legacy search', async t => {
  const env = { VERCEL_ENV: 'production', INDEX_AGENT_SEARCH_TOKEN: 'synthetic-expanded-search-token-012345',
    INDEX_ADMISSION_SECRET: 'synthetic-admission-secret-0123456789', DATABASE_URL: 'postgres://fixture.invalid' };
  const old = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]])); Object.assign(process.env, env);
  t.after(() => { for (const [key, value] of Object.entries(old)) {
    if (value === undefined) delete process.env[key]; else process.env[key] = value;
  } });
  let active = null, admitted = true;
  const queries = [];
  t.mock.method(pg.Pool.prototype, 'query', (sql, params) => {
    queries.push(sql);
    if (sql.includes('admit_index_request')) return { rows: [{ admitted }] };
    if (sql.includes('SELECT 1 FROM corpus_stage.release')) return { rowCount: 1 };
    if (sql.includes("SELECT source->>'id'")) return { rowCount: 1,
      rows: [{ source_id: sourceId, source_format: 'in-dpdp-pdf' }] };
    if (sql.includes('SELECT DISTINCT locator')) return { rows: [] };
    return published({ active }).query(sql, params);
  });
  t.mock.method(globalThis, 'fetch', () => assert.fail('No paid calls in unavailable-state tests'));
  const run = async (body, headers = {}) => {
    const response = { setHeader() {}, end(text) { this.body = JSON.parse(text); } };
    await searchApi({ method: 'POST', url: '/api/search', headers: {
      authorization: `Bearer ${env.INDEX_AGENT_SEARCH_TOKEN}`, 'content-type': 'application/json',
      'x-vercel-forwarded-for': '192.0.2.30', ...headers,
    }, body }, response); return response;
  };
  const input = { ...basic, corpus: 'expanded' };
  assert.equal((await run(input, { authorization: undefined })).statusCode, 401);
  for (const field of ['jurisdiction', 'asOf']) {
    const invalid = { ...input }; delete invalid[field]; assert.equal((await run(invalid)).statusCode, 400);
  }
  assert.equal(queries.length, 0);
  admitted = false; assert.equal((await run(input)).statusCode, 429);
  admitted = true; assert.equal((await run(input)).body.error, 'expanded_release_unavailable');
  active = releaseId;
  assert.equal((await run({ ...input, version: 'b'.repeat(64) })).statusCode, 409);
  const missing = await run({ ...input, query: 'Section 999', sourceId });
  assert.equal(missing.statusCode, 200);
  assert.equal(missing.body.status, 'no_evidence');
  assert.equal(missing.body.reason, 'locator_not_indexed');
  assert.deepEqual(missing.body.evidence, []);
  assert.deepEqual(missing.body.requestedLocators, ['sec_999']);
  assert.deepEqual(missing.body.missingLocators, ['sec_999']);
  assert.equal(missing.body.releaseId, releaseId);
  assert.equal(missing.body.expandedGeneration, 1);
});

test('Singapore automated access obeys the publisher runtime window before any network request', async () => {
  const sg = registry.sources.find(row => row.format === 'sg-act-pdf');
  for (const [time, allowed] of [['18:59:59', false], ['19:00:00', true], ['22:59:59', true], ['23:00:00', false]]) {
    const now = new Date(`2026-12-10T${time}Z`);
    assert.equal(snapshotAccessAllowed(sg, now), allowed);
    if (!allowed) await assert.rejects(checkSnapshot({ ...sg, snapshot_url: sg.captureUrl }, null,
      () => assert.fail('Out-of-window fetch'), { now }), /window closed/);
  }
  assert.equal(snapshotAccessAllowed(source, new Date('2026-12-10T06:00:00Z')), true);
});

test('targeted Singapore cron never performs discovery or normal jobs and defers delayed invocations', async () => {
  const calls = [];
  const env = { INDEX_REFRESH_ENABLED: '1', CRON_SECRET: 'synthetic-cron-secret-for-tests-only', SOURCE_REVIEW_DATABASE_URL: 'fixture' };
  async function invoke(time, suffix) {
    const response = { setHeader() {}, end(text) { this.body = JSON.parse(text); } };
    await refreshApi({ method: 'GET', url: '/api/refresh' + suffix, headers: { authorization: `Bearer ${env.CRON_SECRET}` } },
      response, { env, registeredSources: registry.sources, now: () => new Date(`2026-12-10T${time}Z`), connect: async () => ({ end: async () => {} }),
        run: async (_, windows, options) => { calls.push({ windows, options }); return { status: 'idle', jobs: [] }; } });
    return response;
  }
  assert.equal((await invoke('23:01:00', '?scope=singapore')).body.status, 'deferred');
  assert.equal(calls.length, 0);
  await invoke('20:00:00', '?scope=singapore');
  assert.deepEqual(calls[0].windows, [['snapshot', 'singapore:2026-12-10']]);
  assert.equal(calls[0].options.maxJobs, 1);
  assert.deepEqual(calls[0].options.onlyWindow, calls[0].windows[0]);
  assert.ok(calls[0].options.sources.every(row => row.format === 'sg-act-pdf'));
  await invoke('06:00:00', '');
  assert.ok(calls[1].options.sources.every(row => row.format !== 'sg-act-pdf'));
  assert.equal(calls[1].options.excludeSingapore, true);
});

test('refresh queue passes targeted source arrays as execution options and excludes Singapore jobs from ordinary runs', async () => {
  const selected = [registry.sources.find(row => row.format === 'sg-act-pdf')];
  let executed = false;
  const client = { query: async (sql, values) => {
    if (sql.includes('pg_try_advisory_lock')) return { rows: [{ acquired: true }] };
    if (sql.includes('RETURNING id, kind, attempts')) {
      assert.equal(values[3], true);
      assert.match(sql, /window_key NOT LIKE 'singapore:%'/);
      return { rows: [{ id: 'fixture', kind: 'snapshot', attempts: 1 }] };
    }
    return { rows: [] };
  } };
  await runRefresh(client, [['snapshot', '2026-12-10']], { sources: selected, excludeSingapore: true,
    execute: async (_, __, options) => { assert.deepEqual(options.sources, selected); executed = true; return {}; } });
  assert.equal(executed, true);
});
