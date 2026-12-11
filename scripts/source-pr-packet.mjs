import { candidateDigest, candidatePassage, currentAmendment, currentOriginal, verifyStoredCandidate }
  from '../lib/candidate-manifest.mjs';
import { readReviewPackets } from '../lib/review-packets.js';
import replay from '../fixtures/source-change-replay.json' with { type: 'json' };

const original = currentOriginal.source;
const amendment = currentAmendment.source;
const changed = currentAmendment.discovery.changedProvisions;
export const sourcePrContract = 'index.source_change_pr.v2';
export const sourcePrCelex = amendment.celex;
const comparisons = new Map(replay.comparison.map((row) => [row.provision, row]));
const claims = new Map(replay.claims.map(({ id, text }) => [id, text]));

function excerpt(row, release, pin, claim) {
  if (!row || row.truncated !== false || typeof row.text !== 'string' || candidateDigest(row.text) !== pin.textSha256 ||
      row.title !== pin.title || row.indexVersion !== release.version || row.sourceVersion !== pin.evidenceVersion ||
      row.sourceUrl !== pin.url || row.appliesFrom !== pin.appliesFrom || row.publicationDate !== pin.evidencePublishedOn) {
    return null;
  }
  return { sourceVersion: pin.evidenceVersion, sourceUrl: pin.url, textSha256: pin.textSha256, summary: claims.get(claim) };
}

export function buildReadyPacket(result) {
  const active = result?.activeVersion;
  const lead = result?.packets?.find(({ celex }) => celex === sourcePrCelex);
  const staged = lead?.stagedVersion;
  if (!Number.isSafeInteger(result?.generation) || result.generation < 1 ||
      active?.version !== currentOriginal.version || active.checksum !== currentOriginal.checksum ||
      active.sourceUrl !== original.url ||
      lead?.status !== 'pending_review' || lead.subject !== currentAmendment.discovery.subject ||
      lead.relationship !== currentAmendment.discovery.relationship ||
      staged?.version !== currentAmendment.version || staged.sourceUrl !== amendment.url ||
      staged.publicationDate !== amendment.publishedOn || staged.checksum !== currentAmendment.checksum ||
      lead.uncertainty.length !== 1 || lead.uncertainty[0] !== 'pending_operator_review' ||
      lead.before.length !== changed.length || lead.after.length !== changed.length) return null;

  const changes = [];
  for (const provision of changed) {
    const { beforeClaim, afterClaim } = comparisons.get(provision);
    const before = excerpt(lead.before.find((row) => row.provision === provision),
      currentOriginal, candidatePassage(currentOriginal, provision), beforeClaim);
    const after = excerpt(lead.after.find((row) => row.provision === provision),
      currentAmendment, candidatePassage(currentAmendment, provision), afterClaim);
    if (!before || !after) return null;
    changes.push({ provision, before, after });
  }
  return {
    contract: sourcePrContract,
    celex: sourcePrCelex,
    subject: currentAmendment.discovery.subject,
    relationship: currentAmendment.discovery.relationship,
    base: { version: active.version, checksum: active.checksum, generation: result.generation },
    publication: 'automatic_after_validation',
    staged: { version: staged.version, checksum: staged.checksum },
    source: {
      version: amendment.version,
      sha256: amendment.snapshot.sha256,
      officialUrl: amendment.url,
      publishedOn: amendment.publishedOn,
      effectiveFrom: currentAmendment.indexEffectiveFrom,
      effectiveFromCitation: currentAmendment.discovery.effectiveDateCitation,
    },
    changes,
  };
}

export async function verifyReadyCandidateRows(client) {
  await verifyStoredCandidate(client, currentOriginal);
  await verifyStoredCandidate(client, currentAmendment);
}

export async function readReadyPacket(client) {
  const packet = buildReadyPacket(await readReviewPackets(client, { celex: sourcePrCelex, limit: 1 }));
  if (packet) await verifyReadyCandidateRows(client);
  return packet;
}

export function packetLocation(packet) {
  if (packet?.contract !== sourcePrContract || packet.celex !== sourcePrCelex ||
      packet.publication !== 'automatic_after_validation' ||
      packet.base?.version !== currentOriginal.version || packet.base.checksum !== currentOriginal.checksum ||
      !Number.isSafeInteger(packet.base.generation) || packet.base.generation < 1 ||
      packet.staged?.version !== currentAmendment.version || packet.staged.checksum !== currentAmendment.checksum) {
    throw new Error('Unsupported source-change packet identity');
  }
  const { checksum } = packet.staged;
  return {
    path: `review/source-changes/${sourcePrCelex}/v2-g${packet.base.generation}-${checksum}.json`,
    branch: `review/source-change/${sourcePrCelex.toLowerCase()}-v2-g${packet.base.generation}-${checksum}`,
  };
}

export function packetPayload(packet) {
  return JSON.stringify(packet, null, 2) + '\n';
}

export function describePacket(packet) {
  const message = [
    `Review the ready staged amendment ${packet.celex} to ${packet.subject}.`,
    '',
    `Effective date: **${packet.source.effectiveFrom}** ([official date rule](${packet.source.effectiveFromCitation}))`,
    `Staged Index SHA-256: \`${packet.staged.checksum}\``,
    '',
    `Reviewed base generation: **${packet.base.generation}**.`,
    'An authorized owner merge is the single human approval for this exact checksum.',
    'The trusted workflow then generates missing embeddings, validates the complete release and publishes it automatically. No second publication approval is required.',
    'Failures preserve the previous serving release. A newer generation or rollback makes this approval stale; retry cannot republish an old release.',
    '',
  ];
  for (const { provision, before, after } of packet.changes) {
    message.push(`### ${provision}`, '', `Before ([cite](${before.sourceUrl})) — ${before.summary}`,
      `After ([cite](${after.sourceUrl})) — ${after.summary}`, '');
  }
  return message.join('\n');
}
