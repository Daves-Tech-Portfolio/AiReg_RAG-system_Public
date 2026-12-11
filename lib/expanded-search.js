import { consolidatedEuAiAct, consolidatedEuAiActFrom, originalEuAiAct, retrieveCorpus } from './corpus-retrieval.js';
import { expandedPacketPayload, readExpandedState } from './expanded-release.js';
import { digest } from './staged-corpus.mjs';
import { database, IndexChangedError, resolveEvidence } from './search.js';

export class ExpandedUnavailableError extends Error {}
export class ExpandedPinError extends Error {}
const linkOnlySources = new Set(['in-dpdp-act-2023-enacted', 'sa-pdpl-m19-m148-ar']);

async function activeRelease(client) {
  let state;
  try { state = await readExpandedState(client); }
  catch (error) {
    if (['42P01', '42501'].includes(error.code)) throw new ExpandedUnavailableError('Expanded release unavailable');
    throw error;
  }
  if (!state.releaseId) return { ...state, manifest: null };
  const { rows: [approved] } = await client.query(`
    SELECT approved.packet, r.source_manifest
    FROM public.expanded_release_events active
    JOIN public.expanded_release_events approved ON approved.action = 'publish'
      AND approved.release_id = active.release_id AND approved.generation <= active.generation
    JOIN corpus_stage.release r ON r.id = active.release_id
    WHERE active.generation = $2 AND active.release_id = $1
    ORDER BY approved.generation DESC LIMIT 1
  `, [state.releaseId, state.generation]);
  const manifest = approved?.source_manifest;
  if (!manifest || !Array.isArray(manifest.sources) || !manifest.sources.length) {
    throw new ExpandedUnavailableError('Expanded publication audit unavailable');
  }
  const sources = [...manifest.sources].sort((a, b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0);
  if (digest(expandedPacketPayload({ ...manifest, sources }).slice(0, -1)) !== approved.packet?.manifestSha256) {
    throw new ExpandedUnavailableError('Expanded source metadata changed');
  }
  return { ...state, manifest };
}

export async function expandedEvidence(input, {
  client = database(), retrieve = retrieveCorpus, resolveFreshness = resolveEvidence,
} = {}) {
  const published = await activeRelease(client);
  if (!published.releaseId) throw new ExpandedUnavailableError('No approved expanded release');
  if (input.version && input.version !== published.releaseId) throw new ExpandedPinError('Expanded release changed');
  const result = await retrieve(client, published.releaseId, input);
  const datedAiAct = input.asOf >= consolidatedEuAiActFrom ? consolidatedEuAiAct : originalEuAiAct;
  const approvedAiAct = published.manifest.sources.some(source => source.id === datedAiAct && source.jurisdiction === 'EU');
  let hits = result.hits.filter(({ hit }) => ![originalEuAiAct, consolidatedEuAiAct].includes(hit.source_id) ||
    approvedAiAct && hit.source_id === datedAiAct && hit.jurisdiction === 'EU');
  let reason = result.reason ?? null;
  if (result.hits.length && !hits.length) reason ??= 'no_eligible_sources';
  if (hits.some(({ hit }) => hit.source_id === originalEuAiAct)) {
    // The expanded manifest is a captured edition, but a known change or
    // withdrawal can make that edition unsuitable at the requested date.
    const { freshness } = await resolveFreshness({ jurisdiction: 'EU', asOf: input.asOf }, client);
    if (!freshness.currentLawUsable) {
      hits = hits.filter(({ hit }) => hit.source_id !== originalEuAiAct);
      if (!hits.length) reason = freshness.reason;
    }
  }
  const current = await readExpandedState(client);
  if (current.generation !== published.generation || current.releaseId !== published.releaseId) {
    throw new IndexChangedError('Expanded release changed during retrieval');
  }
  const evidence = hits.map(({ hit }) => ({
    sourceId: hit.source_id, provision: hit.locator, chunkOrdinal: hit.ordinal,
    version: hit.source_id, indexVersion: published.releaseId, indexGeneration: published.generation,
    ...(linkOnlySources.has(hit.source_id) ? { delivery: 'official_link_only' } : { text: hit.body }),
    title: hit.source_title, sourceTitle: hit.source_title, url: hit.citation_url,
    edition: hit.edition, snapshotDate: hit.snapshot_date, jurisdiction: hit.jurisdiction,
    region: hit.region, entity: hit.entity, authority: hit.authority,
    language: hit.language, translationStatus: hit.translation_status,
    ...(hit.source_id === 'sg-pdpa-2012-2026-10-16' ? {
      reuseNotice: 'Singapore legislation is subject to copyright of the Singapore Government and is reproduced with the permission of AGC. Check Singapore Statutes Online for the latest version.',
      reuseTermsUrl: 'https://sso.agc.gov.sg/Terms-of-Use', latestSourceUrl: 'https://sso.agc.gov.sg/Act/PDPA2012',
    } : {}),
  }));
  return { evidence, reason, requestedInstruments: result.requestedInstruments ?? [],
    requestedLocators: result.requestedLocators ?? [], missingLocators: result.missingLocators ?? [],
    actualMode: result.actualMode ?? input.mode, fallbackReason: result.fallbackReason,
    freshness: { state: reason ? 'out_of_scope' : 'historical', asOf: input.asOf,
      currentLawUsable: false, reason: reason ?? 'historical_edition_only' },
    releaseId: published.releaseId, expandedGeneration: published.generation, historicalEvidenceOnly: true };
}

export async function expandedCoverage(client) {
  let published;
  try { published = await activeRelease(client); }
  catch (error) {
    if (error instanceof ExpandedUnavailableError || ['42P01', '42501'].includes(error.code)) {
      return { available: false, releaseId: null, generation: null, sources: [] };
    }
    throw error;
  }
  if (!published.releaseId) return { available: true, releaseId: null, generation: published.generation, sources: [] };
  const { rows } = await client.query(`
    SELECT source_id AS "sourceId", count(*)::int AS members
    FROM corpus_stage.membership WHERE release_id = $1 GROUP BY source_id ORDER BY source_id
  `, [published.releaseId]);
  const current = await readExpandedState(client);
  if (current.generation !== published.generation || current.releaseId !== published.releaseId) throw new IndexChangedError();
  const registered = new Set(published.manifest.sources.map(source => source.id));
  if (rows.some(row => !registered.has(row.sourceId) || row.members < 1) || rows.length !== registered.size) {
    throw new ExpandedUnavailableError('Expanded coverage does not match approved sources');
  }
  return { available: true, releaseId: published.releaseId, generation: published.generation, sources: rows };
}
