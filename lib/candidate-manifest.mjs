import { createHash } from 'node:crypto';
import registry from '../fixtures/candidate-manifest.json' with { type: 'json' };
import originalMetadata from '../fixtures/eu-ai-act-source.json' with { type: 'json' };
import { extractCellarPassages } from './cellar-passages.mjs';

export const candidateScope = Object.freeze(registry.scope);
export const currentOriginal = registry.releases.find((release) => !release.discovery);
export const currentAmendment = registry.releases.find((release) => release.discovery?.relationship === 'amends');
const releases = new Map(registry.releases.map((release) => [release.version, release]));

export function candidateByVersion(version) {
  const release = releases.get(version);
  if (!release) throw new Error('Version is outside the curated release manifest');
  return release;
}

export function candidateDigest(value) {
  return createHash('sha256').update(value).digest('hex');
}

export function candidatePassage(candidate, provision) {
  const passage = candidate.passages.find((entry) => entry.provision === provision);
  if (!passage) throw new Error('Provision is outside the curated release manifest');
  return passage;
}

export function verifyCandidatePassages(candidate, passages) {
  if (!Array.isArray(passages) || passages.length !== candidate.passages.length) {
    throw new Error('Passages do not cover the complete curated candidate scope');
  }
  const seen = new Set();
  for (const row of passages) {
    const pin = candidatePassage(candidate, row?.provision);
    if (seen.has(row.provision) || typeof row.text !== 'string' || candidateDigest(row.text) !== pin.textSha256 ||
        row.title !== pin.title || row.url !== pin.url || row.appliesFrom !== pin.appliesFrom ||
        row.evidenceVersion !== pin.evidenceVersion || row.evidenceTitle !== pin.evidenceTitle ||
        row.evidencePublishedOn !== pin.evidencePublishedOn) {
      throw new Error('Candidate passage text, identity or citation differs from the curated manifest');
    }
    seen.add(row.provision);
  }
}

export function verifyOriginalReceipt(receipt) {
  const candidate = currentOriginal;
  if (receipt?.version !== candidate.version || receipt.sha256 !== candidate.checksum || !Array.isArray(receipt.passages)) {
    throw new Error('Original receipt does not match the curated manifest');
  }
  const hydrated = receipt.passages.map((row) => ({
    ...row,
    evidenceVersion: row?.evidenceVersion ?? candidate.source.version,
    evidenceTitle: row?.evidenceTitle ?? candidate.source.title,
    evidencePublishedOn: row?.evidencePublishedOn ?? candidate.source.publishedOn,
  }));
  verifyCandidatePassages(candidate, hydrated);
  return { candidate, passages: hydrated };
}

export function parseOriginalSnapshot(snapshot, compatibilityManifest = originalMetadata) {
  const { source } = compatibilityManifest;
  const official = currentOriginal.source;
  if (source?.document_version !== official.version || source.authority_url !== official.url ||
      source.snapshot_url !== official.snapshot.url || source.bytes !== official.snapshot.bytes ||
      source.sha256 !== official.snapshot.sha256 || source.publication_date !== official.publishedOn ||
      source.entry_into_force_date !== official.entryIntoForce) {
    throw new Error('Original source metadata does not match the curated manifest');
  }
  const receipt = { version: currentOriginal.version, sha256: currentOriginal.checksum,
    passages: extractCellarPassages(snapshot, compatibilityManifest) };
  verifyOriginalReceipt(receipt);
  return receipt;
}

export function buildAmendedCandidate(originalSnapshot, amendmentSnapshot, verifiedChanges) {
  const candidate = currentAmendment;
  const official = candidate.source;
  if (amendmentSnapshot.length !== official.snapshot.bytes ||
      candidateDigest(amendmentSnapshot) !== official.snapshot.sha256 ||
      candidateDigest(verifiedChanges) !== candidate.discovery.changeSetSha256) {
    throw new Error('Amendment source or verified comparison does not match the curated manifest');
  }
  const set = JSON.parse(verifiedChanges);
  const changes = new Map(set.changes.map((change) => [change.target_provision, change]));
  if (set.affected_version !== candidate.discovery.baseVersion || set.source_version !== official.version ||
      set.amendment_effective_from !== candidate.indexEffectiveFrom || changes.size !== set.changes.length ||
      changes.size !== candidate.discovery.changedProvisions.length ||
      !candidate.discovery.changedProvisions.every((provision) => changes.has(provision))) {
    throw new Error('Amendment comparison identity or scope does not match the curated manifest');
  }

  const base = parseOriginalSnapshot(originalSnapshot);
  const passages = base.passages.map((passage) => {
    const pin = candidatePassage(candidate, passage.provision);
    const change = changes.get(passage.provision);
    if (change && (official.url + '#' + change.publication_fragment !== pin.url ||
        !Array.isArray(change.replacement_texts))) throw new Error('Unverified amendment citation or replacement');
    return {
      ...passage,
      text: change ? change.replacement_texts.join('\n') : passage.text,
      url: pin.url,
      appliesFrom: pin.appliesFrom,
      evidenceVersion: pin.evidenceVersion,
      evidenceTitle: pin.evidenceTitle,
      evidencePublishedOn: pin.evidencePublishedOn,
    };
  });
  verifyCandidatePassages(candidate, passages);
  const checksum = candidateDigest(JSON.stringify({
    version: candidate.version, base: base.sha256, amendment: official.snapshot.sha256, passages,
  }));
  if (checksum !== candidate.checksum) throw new Error('Legacy staged release checksum was not reproduced');
  return { candidate, passages };
}

export async function verifyStoredCandidate(client, candidate) {
  const { rows: [document] } = await client.query(`
    SELECT checksum, jurisdiction, source_title AS title, source_url AS url,
      publication_date::text AS published, discovery_celex AS lead
    FROM regulatory_documents WHERE version = $1
  `, [candidate.version]);
  if (document?.checksum !== candidate.checksum || document.jurisdiction !== candidateScope.jurisdiction ||
      document.title !== candidate.documentTitle || document.url !== candidate.source.url ||
      document.published !== candidate.source.publishedOn ||
      document.lead !== (candidate.discovery ? candidate.source.celex : null)) {
    throw new Error('Stored candidate metadata differs from the curated manifest');
  }
  const { rows } = await client.query(`
    SELECT provision, title, source_text AS text, source_url AS url, applies_from::text AS "appliesFrom",
       COALESCE(evidence_version, $2) AS "evidenceVersion", COALESCE(evidence_title, $3) AS "evidenceTitle",
       COALESCE(evidence_publication_date, $4::date)::text AS "evidencePublishedOn"
    FROM regulatory_passages WHERE version = $1
    ORDER BY provision LIMIT $5
  `, [candidate.version, candidate.source.version, candidate.source.title,
    candidate.source.publishedOn, candidate.passages.length + 1]);
  verifyCandidatePassages(candidate, rows);
}
