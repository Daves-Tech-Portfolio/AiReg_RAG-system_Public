import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  createReadyPullRequest, expectedRepository, expectedRepositoryId, packetFromOwnerMerge,
} from '../scripts/source-pr-github.mjs';
import { expandedPacketPayload } from '../lib/expanded-release.js';
import { publishMergedPacket } from '../scripts/source-pr-prepare.mjs';
import { buildReadyPacket, packetLocation, packetPayload, sourcePrContract } from '../scripts/source-pr-packet.mjs';
import amendment from '../fixtures/eu-ai-act-amendment.json' with { type: 'json' };
import originalManifest from '../fixtures/eu-ai-act-source.json' with { type: 'json' };
import { currentOriginal } from '../lib/candidate-manifest.mjs';
const { source: original } = originalManifest;

const checksum = '71f1712dae017d29688819bbdc05b76ac06dab35958b10975e3f48a98c72db94';
const packet = { contract: sourcePrContract, celex: amendment.celex,
  base: { version: currentOriginal.version, checksum: currentOriginal.checksum, generation: 1 },
  publication: 'automatic_after_validation',
  staged: { version: amendment.index_version, checksum }, source: { effectiveFrom: '2026-07-27' }, changes: [] };
const repo = { full_name: expectedRepository, id: expectedRepositoryId, private: true, visibility: 'private',
  default_branch: 'main', owner: { login: 'Daves-Tech-Portfolio' } };
const owner = { login: 'fixture-owner', id: 13 };
const bytes = Buffer.from(packetPayload(packet));
const head = 'a'.repeat(40);
const mergeSha = 'b'.repeat(40);
const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
const { path, branch } = packetLocation(packet);
const file = { filename: path, status: 'added', sha: blob };
const contents = { type: 'file', encoding: 'base64', size: bytes.length, content: bytes.toString('base64'), sha: blob };
const pr = {
  number: 4, state: 'closed', merged: true, merged_by: { ...owner, type: 'User' }, merge_commit_sha: mergeSha,
  user: { login: 'github-actions[bot]', type: 'Bot' }, changed_files: 1,
  base: { repo: { id: repo.id }, ref: 'main' }, head: { repo: { id: repo.id }, ref: branch, sha: head },
};
const event = { action: 'closed', repository: { private: true, id: repo.id }, pull_request: pr };

function github({ liveRepo = repo, authoritative = pr, files = [file], merged = contents } = {}) {
  return async (route, method = 'GET') => {
    assert.equal(method, 'GET');
    if (!route) return liveRepo;
    if (route === '/pulls/4') return authoritative;
    if (route === '/pulls/4/files?per_page=2') return files;
    if (route === `/contents/${path}?ref=${head}`) return contents;
    if (route === `/contents/${path}?ref=${mergeSha}`) return merged;
    assert.fail(`Unexpected route ${route}`);
  };
}

test('private proposal is a no-op when not ready or the immutable fingerprint has a PR', async () => {
  assert.deepEqual(await createReadyPullRequest(github(), expectedRepository, null), { status: 'no_ready_candidate' });
  const existing = async (route, method = 'GET') => {
    assert.equal(method, 'GET');
    if (route === '') return repo;
    assert.match(route, /^\/pulls\?state=all/);
    return [{ number: 4, state: 'closed' }];
  };
  assert.deepEqual(await createReadyPullRequest(existing, expectedRepository, packet, owner.login),
    { status: 'existing_pull_request', number: 4 });
  await assert.rejects(createReadyPullRequest(github({ liveRepo: { ...repo, private: false } }),
    expectedRepository, packet, owner.login), /private Index repository/);
});

test('an existing open bot proposal is routed to the configured owner on retry', async () => {
  const candidatePr = { number: 4, state: 'open', user: { login: 'github-actions[bot]' } };
  const calls = [];
  const gh = async (route, method = 'GET', body) => {
    if (route === '') return repo;
    if (route.startsWith('/pulls?')) return [candidatePr];
    calls.push(route);
    assert.equal(method, 'POST');
    if (route === '/issues/4/assignees') {
      assert.deepEqual(body, { assignees: [owner.login] });
      return { assignees: [owner] };
    }
    assert.equal(route, '/pulls/4/requested_reviewers');
    assert.deepEqual(body, { reviewers: [owner.login] });
    return { requested_reviewers: [owner] };
  };
  await createReadyPullRequest(gh, expectedRepository, packet, owner.login);
  assert.deepEqual(calls, ['/issues/4/assignees', '/pulls/4/requested_reviewers']);
});

test('owner merge requires exact repo, actor, one data file and identical final-head and merge blobs', async () => {
  assert.deepEqual(await packetFromOwnerMerge(github(), expectedRepository, event, owner),
    { packet, merge: { number: 4, login: owner.login, head } });
  await assert.rejects(packetFromOwnerMerge(github(), expectedRepository, event, { ...owner, id: 14 }),
    /authorized owner merge/);
  await assert.rejects(packetFromOwnerMerge(github({ authoritative: { ...pr, merge_commit_sha: 'd'.repeat(40) } }),
    expectedRepository, event, owner), /Final merge identity/);
  await assert.rejects(packetFromOwnerMerge(github({ files: [file, { filename: 'scripts/unsafe.mjs' }] }),
    expectedRepository, event, owner), /exactly one/);
  const altered = Buffer.from(bytes.toString().replace('2026-07-27', '2026-07-28'));
  const patched = { ...contents, content: altered.toString('base64'),
    sha: createHash('sha1').update(`blob ${altered.length}\0`).update(altered).digest('hex') };
  await assert.rejects(packetFromOwnerMerge(github({ merged: patched }), expectedRepository, event, owner),
    /Merged packet differs/);
  await assert.rejects(packetFromOwnerMerge(github({ liveRepo: { ...repo, visibility: 'public' } }),
    expectedRepository, event, owner), /private Index repository/);
});

test('expanded approval accepts only its exact owner-merged manifest packet', async () => {
  const expandedPacket = { contract: 'index.expanded_release.v1', releaseId: 'c'.repeat(64),
    expectedGeneration: 0, packetSha256: 'd'.repeat(64) };
  expandedPacket.sources = Array.from({ length: 48 }, () => ({ edition: 'official '.repeat(90).trim() }));
  const key = `g0-${expandedPacket.packetSha256}`;
  const filename = `review/source-changes/expanded/${key}.json`;
  const payload = expandedPacketPayload(expandedPacket);
  assert.ok(Buffer.byteLength(payload) > 24 * 1024);
  const response = (json) => ({
    type: 'file', encoding: 'base64', size: Buffer.byteLength(json),
    content: Buffer.from(json).toString('base64'),
    sha: createHash('sha1').update(`blob ${Buffer.byteLength(json)}\0`).update(json).digest('hex'),
  });
  const proposed = response(payload);
  const merge = { ...pr, head: { ...pr.head, ref: `review/source-change/expanded-${key}` } };
  const gh = (merged = proposed) => async route => {
    if (route === '') return repo;
    if (route === '/pulls/4') return merge;
    if (route === '/pulls/4/files?per_page=2') return [{ filename, status: 'added', sha: proposed.sha }];
    if (route === `/contents/${filename}?ref=${head}`) return proposed;
    if (route === `/contents/${filename}?ref=${mergeSha}`) return merged;
    assert.fail(`Unexpected route ${route}`);
  };
  const closed = { ...event, pull_request: merge };
  const verified = await packetFromOwnerMerge(gh(), expectedRepository, closed, owner, { expanded: true });
  assert.deepEqual(verified, { packet: expandedPacket, merge: {
    number: pr.number, head, login: owner.login, id: owner.id, repositoryId: repo.id,
  } });
  await assert.rejects(packetFromOwnerMerge(gh(), expectedRepository, closed, owner), /allowed packet/);
  await assert.rejects(packetFromOwnerMerge(gh(response(payload + ' ')), expectedRepository, closed, owner,
    { expanded: true }), /differs from the final verified PR head/);
});

test('authoritative staged text hashes pinned independently are required for readiness', {
  skip: !process.env.AIREG_OFFICIAL_SOURCE_DIR,
}, async () => {
  const root = process.env.AIREG_OFFICIAL_SOURCE_DIR;
  const bases = JSON.parse(await readFile(`${root}/expected-passages.json`));
  const updates = JSON.parse(await readFile(`${root}/phase2/expected-amendment.json`));
  const before = updates.changes.map(({ target_provision }) => {
    const item = bases.passages.find(({ id }) => id.endsWith(`/${target_provision}`));
    return {
      provision: target_provision, title: item.title, indexVersion: original.document_version, sourceVersion: original.document_version,
      sourceUrl: `${original.authority_url}#${item.anchor}`, appliesFrom: '2025-02-02',
      publicationDate: original.publication_date, text: item.text, truncated: false,
    };
  });
  const after = updates.changes.map((change) => ({
    provision: change.target_provision, title: before.find((item) => item.provision === change.target_provision).title,
    indexVersion: amendment.index_version, sourceVersion: amendment.version,
    sourceUrl: `${amendment.authority_url}#${change.publication_fragment}`, appliesFrom: amendment.entry_into_force_date,
    publicationDate: amendment.publication_date, text: change.replacement_texts.join('\n'), truncated: false,
  }));
  const input = {
    generation: 1,
    activeVersion: { version: original.document_version, checksum: original.sha256, sourceUrl: original.authority_url },
    packets: [{
      celex: amendment.celex, subject: original.celex, relationship: 'amends', status: 'pending_review',
      stagedVersion: { version: amendment.index_version, checksum, sourceUrl: amendment.authority_url,
        publicationDate: amendment.publication_date },
      uncertainty: ['pending_operator_review'], before, after,
    }],
  };
  const ready = buildReadyPacket(input);
  assert.equal(ready.source.effectiveFrom, '2026-07-27');
  assert.equal(ready.changes.length, 2);
  assert.ok(!packetPayload(ready).includes(after[0].text), 'Approval artifact must not reproduce raw text');
  assert.equal(buildReadyPacket({ ...input, packets: [] }), null);

  const callOrder = [];
  const client = { async query(sql) {
    if (sql.includes('FROM index_releases')) return { rows: [] };
    if (sql.includes('FROM index_state')) return { rows: [{ version: currentOriginal.version, generation: 1 }] };
    if (sql.includes('AS blocked')) return { rows: [{ blocked: false }] };
    callOrder.push(sql.includes('unlock') ? 'released' : 'locked');
    return { rows: [] };
  } };
  const merge = { login: owner.login, number: pr.number, head };
  const deps = {
    readPackets: async () => { callOrder.push('checked'); return input; },
    verifyRows: async () => { callOrder.push('verified_full_scope'); },
    prepare: async () => { callOrder.push('embedded'); return { version: ready.staged.version, embeddedPassages: 4, totalPassages: 4 }; },
    approve: async () => { callOrder.push('approved'); },
    validate: async () => { callOrder.push('validated'); },
    publish: async () => { callOrder.push('published'); return { version: ready.staged.version, generation: 2 }; },
  };
  await assert.rejects(publishMergedPacket(client, ready, merge, {
    ...deps, prepare: async () => { throw new Error('provider unavailable'); },
  }), /provider unavailable/);
  assert.deepEqual(callOrder.splice(0), ['locked', 'checked', 'verified_full_scope', 'released']);
  assert.equal((await publishMergedPacket(client, ready, merge, deps)).status, 'published');
  assert.deepEqual(callOrder, ['locked', 'checked', 'verified_full_scope', 'embedded', 'checked', 'verified_full_scope',
    'validated', 'approved', 'published', 'released']);

  input.packets[0].after[0].text += ' tamper';
  assert.equal(buildReadyPacket(input), null);
});

test('single owner approval publishes once and retries do not undo a rollback or superseding release', async () => {
  let existing;
  let state = { version: packet.base.version, generation: packet.base.generation };
  let event;
  let embeds = 0, approvals = 0, publications = 0;
  const client = { async query(sql) {
    if (sql.includes('FROM index_releases')) return { rows: existing ? [existing] : [] };
    if (sql.includes('FROM index_release_events')) return { rows: event ? [event] : [] };
    if (sql.includes('FROM index_state')) return { rows: [state] };
    if (sql.includes('AS blocked')) return { rows: [{ blocked: false }] };
    return { rows: [] };
  } };
  const merge = { login: owner.login, number: pr.number, head };
  const deps = {
    readPackets: async () => packet, buildPacket: value => value, verifyRows: async () => {},
    prepare: async () => { embeds++; return { version: packet.staged.version, embeddedPassages: 4 }; },
    validate: async () => {},
    approve: async (_client, input) => {
      approvals++; existing = { checksum: input.checksum, date: input.effectiveFrom,
        reviewer: input.operator, rationale: input.rationale, first_published_at: null };
    },
    publish: async (_client, input) => {
      publications++; assert.equal(input.expectedGeneration, packet.base.generation);
      event = { action: 'promote', previous_version: state.version, version: input.version,
        operator: input.operator, rationale: input.rationale };
      state = { version: input.version, generation: state.generation + 1 };
      existing.first_published_at = '2026-12-10';
      return state;
    },
  };
  assert.equal((await publishMergedPacket(client, packet, merge, deps)).status, 'published');
  assert.equal((await publishMergedPacket(client, packet, merge, deps)).status, 'already_published');
  assert.deepEqual([embeds, approvals, publications], [1, 1, 1]);
  state = { version: packet.base.version, generation: 3 };
  await assert.rejects(publishMergedPacket(client, packet, merge, deps), /superseded or rolled back/);
  assert.deepEqual([embeds, approvals, publications], [1, 1, 1]);
  existing = undefined;
  await assert.rejects(publishMergedPacket(client, packet, merge, deps), /base generation changed/);
});

test('failed preparation, validation and publication never report success and exact approval can resume', async () => {
  let existing;
  let blocked = false;
  let publishes = 0, approvals = 0;
  const client = { async query(sql) {
    if (sql.includes('FROM index_releases')) return { rows: existing ? [existing] : [] };
    if (sql.includes('FROM index_state')) return { rows: [{ version: packet.base.version, generation: 1 }] };
    if (sql.includes('AS blocked')) return { rows: [{ blocked }] };
    return { rows: [] };
  } };
  const merge = { login: owner.login, number: pr.number, head };
  const deps = {
    readPackets: async () => packet, buildPacket: value => value, verifyRows: async () => {},
    prepare: async () => ({ version: packet.staged.version }), validate: async () => {},
    approve: async (_client, input) => {
      approvals++; existing = { checksum: input.checksum, date: input.effectiveFrom,
        reviewer: input.operator, rationale: input.rationale, first_published_at: null };
    },
    publish: async () => { publishes++; return { generation: 2 }; },
  };
  blocked = true;
  await assert.rejects(publishMergedPacket(client, packet, merge, deps), /scope withdrawal/);
  assert.deepEqual([approvals, publishes], [0, 0]);
  blocked = false;
  for (const field of ['prepare', 'validate']) {
    await assert.rejects(publishMergedPacket(client, packet, merge, {
      ...deps, [field]: async () => { throw new Error('fixture failure'); },
    }), /fixture failure/);
    assert.deepEqual([approvals, publishes], [0, 0]);
  }
  await assert.rejects(publishMergedPacket(client, packet, merge, {
    ...deps, publish: async () => { throw new Error('fixture publication failure'); },
  }), /publication failure/);
  assert.equal(approvals, 1);
  assert.equal((await publishMergedPacket(client, packet, merge, deps)).status, 'published');
  assert.deepEqual([approvals, publishes], [1, 1]);
  await assert.rejects(publishMergedPacket(client, packet, { ...merge, head: 'c'.repeat(40) }, deps), /exact merge/);
  await assert.rejects(publishMergedPacket(client, { ...packet, contract: 'index.source_change_pr.v1' }, merge, deps), /identity/);
  await assert.rejects(publishMergedPacket(client, { ...packet, publication: 'prepare_only' }, merge, deps), /identity/);
});
