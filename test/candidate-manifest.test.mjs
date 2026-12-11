import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  buildAmendedCandidate, candidateByVersion, currentAmendment, currentOriginal, parseOriginalSnapshot,
  verifyCandidatePassages, verifyOriginalReceipt, verifyStoredCandidate,
} from '../lib/candidate-manifest.mjs';
import legacyAmendment from '../fixtures/eu-ai-act-amendment.json' with { type: 'json' };
import legacyOriginal from '../fixtures/eu-ai-act-source.json' with { type: 'json' };

test('shared candidate registry keeps the existing versions, legacy signatures and reviewed scope', () => {
  assert.equal(candidateByVersion(legacyOriginal.source.document_version), currentOriginal);
  assert.equal(currentOriginal.checksum, legacyOriginal.source.sha256);
  assert.equal(currentAmendment.version, legacyAmendment.index_version);
  assert.equal(currentAmendment.checksum, '71f1712dae017d29688819bbdc05b76ac06dab35958b10975e3f48a98c72db94');
  assert.equal(currentAmendment.source.snapshot.sha256, legacyAmendment.sha256);
  assert.equal(currentAmendment.discovery.changeSetSha256, legacyAmendment.expected_payload_sha256);
  assert.equal(currentAmendment.indexEffectiveFrom, legacyAmendment.entry_into_force_date);
  assert.deepEqual(currentAmendment.discovery.changedProvisions, ['art_4', 'art_113/a']);
  const changes = new Set(currentAmendment.discovery.changedProvisions);
  for (const [index, original] of currentOriginal.passages.entries()) {
    const amended = currentAmendment.passages[index];
    assert.equal(amended.provision, original.provision);
    if (changes.has(original.provision)) {
      assert.equal(amended.evidenceVersion, currentAmendment.source.version);
      assert.notEqual(amended.textSha256, original.textSha256);
    } else {
      assert.deepEqual(amended, original);
    }
  }
  assert.throws(() => candidateByVersion('unverified-edition'), /outside the curated release manifest/);
});

test('candidate and database validators reject incomplete, duplicated or tampered evidence', async () => {
  assert.throws(() => verifyOriginalReceipt({ version: currentOriginal.version, sha256: 'a'.repeat(64), passages: [] }),
    /Original receipt/);
  assert.throws(() => verifyCandidatePassages(currentAmendment, []), /complete curated candidate scope/);
  assert.throws(() => verifyCandidatePassages(currentAmendment, [...currentAmendment.passages, {}]), /complete curated/);
  assert.throws(() => verifyCandidatePassages(currentAmendment, currentAmendment.passages.map((pin) => ({
    ...pin, text: 'invented quote',
  }))), /differs from the curated manifest/);
  await assert.rejects(verifyStoredCandidate({
    async query() { return { rows: [{ checksum: currentAmendment.checksum }] }; },
  }, currentAmendment), /Stored candidate metadata/);
});

test('exact protected snapshots reproduce both receipts and fail closed on changed bytes', {
  skip: !process.env.AIREG_OFFICIAL_SOURCE_DIR,
}, async () => {
  const root = process.env.AIREG_OFFICIAL_SOURCE_DIR;
  const [original, amendment, changes] = await Promise.all([
    readFile(`${root}/raw/eu-ai-act-oj-eng.html`),
    readFile(`${root}/phase2/raw/eu-ai-act-amendment-2026-1744-en.xhtml`),
    readFile(`${root}/phase2/expected-amendment.json`),
  ]);
  const parsed = parseOriginalSnapshot(original);
  assert.equal(parsed.version, currentOriginal.version);
  assert.equal(parsed.passages.length, 4);
  assert.throws(() => verifyOriginalReceipt({
    ...parsed, passages: parsed.passages.map((item, index) => index === 0 ? { ...item, url: item.url + '/wrong' } : item),
  }), /differs from the curated manifest/);
  const modified = buildAmendedCandidate(original, amendment, changes);
  assert.equal(modified.candidate.checksum, currentAmendment.checksum);
  assert.equal(modified.passages.length, 4);
  assert.throws(() => verifyCandidatePassages(modified.candidate, modified.passages.map((item, i) =>
    i === 0 ? { ...item, evidenceTitle: 'unverified title' } : item)), /differs from the curated manifest/);
  const corrupted = Buffer.from(amendment);
  corrupted[0] = 0;
  assert.throws(() => buildAmendedCandidate(original, corrupted, changes), /does not match the curated manifest/);
});
