import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import pg from 'pg';
import registry from './fixtures/expanded-source-metadata.json' with { type: 'json' };
import { digest } from '../lib/staged-corpus.mjs';
import { EMBEDDING_MODEL } from '../lib/embedding.js';
import { buildExpandedPacket, publishExpandedPacket, rollbackExpandedRelease } from '../lib/expanded-release.js';
import { consolidatedEuAiAct, originalEuAiAct, retrieveCorpus } from '../lib/corpus-retrieval.js';
import { expandedCoverage, expandedEvidence, ExpandedUnavailableError } from '../lib/expanded-search.js';

const binding = process.env.AIREG_EXPANDED_SEARCH_TEST_DATABASE_URL;
test('expanded SQL retrieval and catalogue remain bound to owner-approved publication', { skip: !binding }, async () => {
  const url = new URL(binding);
  assert.ok(['localhost', '127.0.0.1'].includes(url.hostname));
  assert.equal(url.pathname, '/expanded_search_test');
  const client = new pg.Client({ connectionString: binding }); await client.connect();
  const release = 'a'.repeat(64);
  const updatedRelease = 'b'.repeat(64);
  const ids = [originalEuAiAct, 'eu-gdpr-32016r0679-oj-en',
    'us-fcra-15-usc-1681m-2024', 'us-ftc-act-15-usc-45-2024'];
  const sources = ids.map(id => ({ ...registry.sources.find(source => source.id === id), expected: { article: 1 } }));
  const text = ['AI literacy staff training fixture.', 'GDPR consent impact assessment fixture.',
    'FCRA consumer report consent fixture.', 'FTC Act advertising fixture.'];
  const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
  const embeds = [];
  const embedQuery = async values => { embeds.push(values); return [vector]; };
  try {
    assert.equal((await client.query("SELECT to_regclass('public.index_state') AS serving")).rows[0].serving, null);
    await client.query(`CREATE EXTENSION IF NOT EXISTS vector;
      CREATE OR REPLACE FUNCTION public.index_storage_limit_bytes() RETURNS bigint LANGUAGE sql IMMUTABLE AS $$ SELECT 900000000::bigint $$;
      CREATE SCHEMA corpus_stage;
      CREATE TABLE corpus_stage.release(id text PRIMARY KEY,source_manifest jsonb NOT NULL);
      CREATE TABLE corpus_stage.payload(hash text PRIMARY KEY,body text NOT NULL);
      CREATE TABLE corpus_stage.membership(release_id text,source_id text,locator text,kind text,ordinal int,
        citation_url text,payload_hash text,PRIMARY KEY(release_id,source_id,locator,ordinal));
      CREATE TABLE corpus_stage.vector(payload_hash text,model text,embedding vector(1536),PRIMARY KEY(payload_hash,model));`);
    await client.query(await readFile(new URL('../migrations/018_expanded_release.sql', import.meta.url), 'utf8'));
    await client.query('INSERT INTO corpus_stage.release VALUES($1,$2)', [release,
      { profile: 'official-text-blocks-v1', purpose: 'Synthetic SQL fixture', sources }]);
    for (const [i, source] of sources.entries()) {
      await client.query('INSERT INTO corpus_stage.payload VALUES($1,$2)', [digest(text[i]), text[i]]);
      await client.query('INSERT INTO corpus_stage.membership VALUES($1,$2,$3,$4,1,$5,$6)',
        [release, source.id, 'art_1', 'article', source.canonicalUrl, digest(text[i])]);
      await client.query('INSERT INTO corpus_stage.vector VALUES($1,$2,$3::vector)', [digest(text[i]), EMBEDDING_MODEL, vector]);
    }
    const input = { query: 'FCRA', semanticQuery: 'The submitted private scenario.', jurisdiction: 'US',
      asOf: '2026-12-10', mode: 'hybrid', limit: 2 };
    await assert.rejects(expandedEvidence(input, { client }), ExpandedUnavailableError);
    assert.deepEqual((await expandedCoverage(client)).sources, []);
    const packet = await buildExpandedPacket(client, release);
    await publishExpandedPacket(client, packet, { repositoryId: 123, number: 7, head: 'a'.repeat(40), login: 'fixture-owner', id: 17 });
    const read = (request, captured = release) => retrieveCorpus(client, captured, request, { embedQuery });
    const result = await expandedEvidence(input, { client, retrieve: (_, __, request) => read(request) });
    assert.deepEqual(result.evidence.map(row => row.sourceId), [ids[2]]);
    assert.equal(result.evidence[0].indexGeneration, 1);
    assert.deepEqual(embeds, [[input.semanticQuery]]);
    assert.equal((await expandedCoverage(client)).sources.length, 4);
    const mixedEu = { ...input, query: 'AI Act and GDPR impact assessment', jurisdiction: 'EU' };
    const mixed = await read({ ...mixedEu, asOf: '2026-07-26' });
    assert.deepEqual(new Set(mixed.hits.map(row => row.hit.source_id)), new Set(ids.slice(0, 2)));
    assert.deepEqual((await read(mixedEu)).hits.map(row => row.hit.source_id), [ids[1]]);
    const before = embeds.length;
    const dated = await read({ ...input, asOf: '2020-01-01' });
    assert.equal(dated.reason, 'no_eligible_sources'); assert.equal(embeds.length, before);
    const fallback = await retrieveCorpus(client, release, { ...input, fallback: 'lexical' }, {
      embedQuery: async () => { throw new Error('private provider outage'); },
    });
    assert.equal(fallback.actualMode, 'lexical');
    assert.equal(fallback.fallbackReason, 'query_embedding_unavailable');
    assert.deepEqual(fallback.hits.map(row => row.hit.source_id), [ids[2]]);
    const consolidation = { ...sources[0], id: consolidatedEuAiAct, edition: 'Synthetic July consolidation',
      lawsInEffectAsOf: '2026-07-27', canonicalUrl: 'https://eur-lex.europa.eu/eli/reg/2024/1689/2026-07-27/eng' };
    await client.query('INSERT INTO corpus_stage.release VALUES($1,$2)', [updatedRelease,
      { profile: 'official-text-blocks-v1', purpose: 'Synthetic consolidation', sources: [...sources, consolidation] }]);
    await client.query('INSERT INTO corpus_stage.membership SELECT $1,source_id,locator,kind,ordinal,citation_url,payload_hash FROM corpus_stage.membership WHERE release_id=$2',
      [updatedRelease, release]);
    const amendment = 'Synthetic transparency duty in the updated edition.';
    const citation = consolidation.canonicalUrl + '#art_4a';
    await client.query('INSERT INTO corpus_stage.payload VALUES($1,$2)', [digest(amendment), amendment]);
    await client.query('INSERT INTO corpus_stage.vector VALUES($1,$2,$3::vector)', [digest(amendment), EMBEDDING_MODEL, vector]);
    await client.query('INSERT INTO corpus_stage.membership VALUES($1,$2,$3,$4,1,$5,$6)',
      [updatedRelease, consolidation.id, 'art_4A', 'article', citation, digest(amendment)]);

    const ai = { ...input, query: 'AI Act Article 4a', jurisdiction: 'EU', asOf: '2026-07-27' };
    const search = request => expandedEvidence(request, { client,
      retrieve: (_client, id, params) => read(params, id),
      resolveFreshness: async () => ({ freshness: { currentLawUsable: true } }),
    });
    const unaudited = embeds.length;
    const staged = await search(ai);
    assert.equal(staged.releaseId, release);
    assert.equal(staged.reason, 'no_eligible_sources');
    assert.equal(embeds.length, unaudited);
    const update = await buildExpandedPacket(client, updatedRelease);
    await publishExpandedPacket(client, update, { repositoryId: 123, number: 8, head: 'b'.repeat(40), login: 'fixture-owner', id: 17 });
    for (const mode of ['lexical', 'hybrid', 'vector']) {
      const exact = await search({ ...ai, mode });
      assert.equal(exact.releaseId, updatedRelease);
      assert.equal(exact.expandedGeneration, 2);
      assert.equal(exact.freshness.currentLawUsable, false);
      assert.deepEqual(exact.requestedInstruments, [[originalEuAiAct, consolidatedEuAiAct]]);
      assert.deepEqual(exact.requestedLocators, ['art_4A']);
      assert.deepEqual(exact.evidence.map(row => [row.sourceId, row.provision, row.url]),
        [[consolidatedEuAiAct, 'art_4A', citation]]);
    }
    assert.deepEqual((await search({ ...ai, query: 'AI Act Article 1', asOf: '2026-07-26' })).evidence.map(row => row.sourceId),
      [originalEuAiAct]);
    assert.equal((await search({ ...ai, sourceId: originalEuAiAct })).reason, 'no_eligible_sources');
    assert.equal((await search({ ...ai, asOf: '2026-07-26', sourceId: consolidatedEuAiAct })).reason, 'no_eligible_sources');
    assert.equal((await search({ ...ai, query: 'AI Act Article 1' })).reason, 'locator_not_indexed');
    await rollbackExpandedRelease(client, { expectedGeneration: 2, operator: 'fixture-owner', rationale: 'Fixture rollback' });
    const rolledBack = await search(ai);
    assert.equal(rolledBack.releaseId, release);
    assert.equal(rolledBack.expandedGeneration, 3);
    assert.deepEqual(rolledBack.evidence, []);
    assert.equal(rolledBack.reason, 'no_eligible_sources');
    assert.deepEqual((await search({ ...ai, query: 'AI Act Article 1', asOf: '2026-07-26' })).evidence.map(row => row.sourceId),
      [originalEuAiAct]);
  } finally {
    await client.query('DROP TABLE IF EXISTS public.expanded_release_events,public.expanded_release_state CASCADE');
    await client.query('DROP SCHEMA IF EXISTS corpus_stage CASCADE');
    await client.end();
  }
});
