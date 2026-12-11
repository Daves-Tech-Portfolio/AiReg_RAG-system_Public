import { expandedPacketPayload } from '../lib/expanded-release.js';
import { createHash } from 'node:crypto';
import { describePacket, packetLocation, packetPayload } from './source-pr-packet.mjs';

export const expectedRepository = 'example-owner/private-index';
export const expectedRepositoryId = 0;
const bot = 'github-actions[bot]';
const sha = /^[a-f0-9]{40}$/;
const legacyPacketSize = 24 * 1024;
const expandedPacketSize = 64 * 1024;

function packetSizeLimit(path) {
  return path.startsWith('review/source-changes/expanded/') ? expandedPacketSize : legacyPacketSize;
}

export function githubClient(token, fetchImpl = fetch) {
  if (!token || token.length > 512) throw new Error('Workflow GitHub token is required');
  return async (path, method = 'GET', value) => {
    const response = await fetchImpl(`https://api.github.com/repos/${expectedRepository}${path}`, {
      method, redirect: 'error', signal: AbortSignal.timeout(10000),
      headers: { accept: 'application/vnd.github+json', authorization: `Bearer ${token}`,
        'content-type': 'application/json', 'x-github-api-version': '2022-11-28' },
      ...(value === undefined ? {} : { body: JSON.stringify(value) }),
    });
    if (!response.ok) {
      await response.body?.cancel();
      if (method === 'GET' && response.status === 404) return null;
      throw new Error(`GitHub API returned HTTP ${response.status}`);
    }
    const parts = [];
    let length = 0;
    for await (const chunk of response.body) {
      length += chunk.byteLength;
      if (length > 1024 * 1024) throw new Error('GitHub response exceeded source-review byte budget');
      parts.push(chunk);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  };
}

export async function requirePrivateRepository(gh, repository, repoId) {
  if (repository !== expectedRepository) throw new Error('Unexpected source-review repository');
  const repo = await gh('');
  if (repo?.full_name !== expectedRepository || repo.private !== true || repo.visibility !== 'private' ||
      repo.default_branch !== 'main' || repo.id !== expectedRepositoryId || (repoId !== undefined && repo.id !== repoId)) {
    throw new Error('The configured private Index repository is required');
  }
  return repo;
}

function contentsPath(path, ref) {
  return `/contents/${path}?ref=${encodeURIComponent(ref)}`;
}

function contentBytes(value, maxPacketSize) {
  if (value?.type !== 'file' || value.encoding !== 'base64' || !Number.isSafeInteger(value.size) ||
      value.size < 1 || value.size > maxPacketSize || typeof value.content !== 'string' ||
      value.content.length > maxPacketSize * 2) {
    throw new Error('A bounded candidate packet file is required');
  }
  const bytes = Buffer.from(value.content, 'base64');
  const blob = createHash('sha1').update(`blob ${bytes.length}\0`).update(bytes).digest('hex');
  if (bytes.length !== value.size || blob !== value.sha) throw new Error('Candidate packet blob digest does not match');
  return bytes;
}

const ownerLogin = /^[A-Za-z0-9-]{1,39}$/;

async function routeReview(gh, pr, login) {
  if (pr.state === 'closed') return;
  if (pr.user?.login !== bot || !Number.isSafeInteger(pr.number) || pr.number < 1) {
    throw new Error('The review PR identity could not be verified');
  }
  if (!pr.assignees?.some(user => user.login?.toLowerCase() === login.toLowerCase())) {
    const assigned = await gh(`/issues/${pr.number}/assignees`, 'POST', { assignees: [login] });
    if (!assigned.assignees?.some(user => user.login?.toLowerCase() === login.toLowerCase())) {
      throw new Error('GitHub did not assign the configured review owner');
    }
  }
  if (!pr.requested_reviewers?.some(user => user.login?.toLowerCase() === login.toLowerCase())) {
    const requested = await gh(`/pulls/${pr.number}/requested_reviewers`, 'POST', { reviewers: [login] });
    if (!requested.requested_reviewers?.some(user => user.login?.toLowerCase() === login.toLowerCase())) {
      throw new Error('GitHub did not request review from the configured owner');
    }
  }
}

export async function createReadyPullRequest(gh, repository, packet, login) {
  if (!packet) {
    await requirePrivateRepository(gh, repository);
    return { status: 'no_ready_candidate' };
  }
  return openSourcePullRequest(gh, repository, {
    ...packetLocation(packet), bytes: Buffer.from(packetPayload(packet)),
    title: `Source review: ${packet.celex} · ${packet.staged.checksum.slice(0, 12)}`, body: describePacket(packet),
  }, login);
}

function expandedPacketLocation(packet) {
  if (packet?.contract !== 'index.expanded_release.v1' || !/^[a-f0-9]{64}$/.test(packet.releaseId ?? '') ||
      !/^[a-f0-9]{64}$/.test(packet.packetSha256 ?? '') ||
      !Number.isSafeInteger(packet.expectedGeneration) || packet.expectedGeneration < 0) {
    throw new Error('Unsupported expanded source packet identity');
  }
  const key = `g${packet.expectedGeneration}-${packet.packetSha256}`;
  return { branch: `review/source-change/expanded-${key}`, path: `review/source-changes/expanded/${key}.json` };
}

export async function createExpandedPullRequest(gh, repository, packet, login) {
  return openSourcePullRequest(gh, repository, {
    ...expandedPacketLocation(packet), bytes: Buffer.from(expandedPacketPayload(packet)),
    title: `Expanded corpus review · ${packet.releaseId.slice(0, 12)}`,
    body: `Review the exact historical source manifest \`${packet.releaseId}\` and its official editions and checksums.\n\n` +
      `Previous manifest \`${packet.previousReleaseId ?? 'none'}\` at expanded generation ${packet.expectedGeneration}.\n\n` +
      'Merging this packet as the configured owner is the single publication approval. ' +
      'This release supports historical research and carries no general current-law eligibility.',
  }, login);
}

export async function createMonitoringPullRequest(gh, repository, evidence, login) {
  const key = createHash('sha256').update(JSON.stringify(evidence)).digest('hex');
  return openSourcePullRequest(gh, repository, {
    branch: `review/source-monitoring/${key}`, path: `sources/reviews/${key}.json`,
    bytes: Buffer.from(JSON.stringify({ contract: 'index.source_monitoring.v1', ...evidence }, null, 2) + '\n'),
    title: `Source monitoring review · ${key.slice(0, 12)}`,
    body: 'Review the official source evidence in the JSON file. This PR records a monitoring finding. '
      + 'Publication requires the exact verified source text, applicable dates and a supported ingestion adapter.',
  }, login);
}

async function openSourcePullRequest(gh, repository, { branch, path, bytes, title, body }, login) {
  const maxPacketSize = packetSizeLimit(path);
  if (!ownerLogin.test(login ?? '') || bytes.length > maxPacketSize) throw new Error('Invalid source review configuration');
  const initial = await requirePrivateRepository(gh, repository);
  const query = new URLSearchParams({ state: 'all', head: `${initial.owner.login}:${branch}`, base: 'main', per_page: '2' });
  const existing = await gh(`/pulls?${query}`);
  if (!Array.isArray(existing) || existing.length > 1) throw new Error('Conflicting source review PRs were found');
  if (existing.length === 1) {
    await routeReview(gh, existing[0], login);
    return { status: 'existing_pull_request', number: existing[0].number };
  }

  const encodedBranch = branch.split('/').map(encodeURIComponent).join('/');
  let head = await gh(`/git/ref/heads/${encodedBranch}`);
  if (!head) {
    const main = await gh('/git/ref/heads/main');
    if (!sha.test(main?.object?.sha ?? '')) throw new Error('Review branch base could not be verified');
    await requirePrivateRepository(gh, repository, initial.id);
    head = await gh('/git/refs', 'POST', { ref: `refs/heads/${branch}`, sha: main.object.sha });
  }
  if (!sha.test(head?.object?.sha ?? '') || head.ref !== `refs/heads/${branch}`) {
    throw new Error('Review branch identity could not be verified');
  }
  const current = await gh(contentsPath(path, head.object.sha));
  if (!current) {
    await requirePrivateRepository(gh, repository, initial.id);
    await gh(`/contents/${path}`, 'PUT', {
      message: title, branch, content: bytes.toString('base64'),
    });
  } else if (!contentBytes(current, maxPacketSize).equals(bytes)) {
    throw new Error('Existing source review packet differs from staged evidence');
  }
  const comparison = await gh(`/compare/main...${encodeURIComponent(branch)}`);
  if (comparison?.files?.length !== 1 || comparison.files[0].filename !== path || comparison.files[0].status !== 'added') {
    throw new Error('The review branch does not contain just the candidate packet');
  }
  await requirePrivateRepository(gh, repository, initial.id);
  const pr = await gh('/pulls', 'POST', {
    title, head: branch, base: 'main', body, maintainer_can_modify: false,
  });
  if (pr?.user?.login !== bot || !Number.isSafeInteger(pr.number)) {
    throw new Error('The created review PR identity could not be verified');
  }
  await routeReview(gh, pr, login);
  return { status: 'review_pr_created', number: pr.number };
}

function trustedMerge(pr, repo, owner) {
  return pr?.state === 'closed' && pr.merged === true && pr.merged_by?.type === 'User' &&
    pr.merged_by.id === owner.id && pr.merged_by.login.toLowerCase() === owner.login.toLowerCase() &&
    pr.user?.type === 'Bot' && pr.user.login === bot && pr.changed_files === 1 &&
    pr.base?.repo?.id === repo.id && pr.base.ref === 'main' && pr.head?.repo?.id === repo.id &&
    sha.test(pr.head.sha ?? '') && sha.test(pr.merge_commit_sha ?? '');
}

export async function packetFromOwnerMerge(gh, repository, event, owner, { expanded = false } = {}) {
  if (!/^[A-Za-z0-9-]{1,39}$/.test(owner?.login ?? '') || !Number.isSafeInteger(owner?.id) || owner.id < 1 ||
      event?.action !== 'closed' || event?.repository?.private !== true ||
      event.repository.id !== expectedRepositoryId) {
    throw new Error('Explicit owner authorization and a private close event are required');
  }
  const repo = await requirePrivateRepository(gh, repository, event.repository.id);
  const claimed = event.pull_request;
  if (!Number.isSafeInteger(claimed?.number) || claimed.number < 1 || claimed.merged !== true ||
      claimed.base?.repo?.id !== repo.id || claimed.base.ref !== 'main' || claimed.head?.repo?.id !== repo.id ||
      !sha.test(claimed.head.sha ?? '') || !sha.test(claimed.merge_commit_sha ?? '')) {
    throw new Error('Event does not contain a valid private merge');
  }
  if (claimed.merged_by && (claimed.merged_by.id !== owner.id ||
      claimed.merged_by.login?.toLowerCase() !== owner.login.toLowerCase())) {
    throw new Error('Event does not contain an authorized owner merge');
  }
  const prefix = `/pulls/${claimed.number}`;
  const pr = await gh(prefix);
  if (!trustedMerge(pr, repo, owner) || pr.head.sha !== claimed.head.sha || pr.head.ref !== claimed.head.ref ||
      pr.merge_commit_sha !== claimed.merge_commit_sha || pr.number !== claimed.number) {
    throw new Error('Final merge identity could not be verified');
  }
  const files = await gh(`${prefix}/files?per_page=2`);
  const file = files?.[0];
  const allowedPath = expanded ? /^review\/source-changes\/expanded\/g(?:0|[1-9]\d*)-[a-f0-9]{64}\.json$/
    : /^review\/source-changes\/32026R1744\/v2-g[1-9]\d*-[a-f0-9]{64}\.json$/;
  if (files?.length !== 1 || file.status !== 'added' || !allowedPath.test(file.filename)) {
    throw new Error('Review PR must add exactly one allowed packet and no executable code');
  }
  const [head, merged] = await Promise.all([
    gh(contentsPath(file.filename, pr.head.sha)),
    gh(contentsPath(file.filename, pr.merge_commit_sha)),
  ]);
  const maxPacketSize = packetSizeLimit(file.filename);
  const bytes = contentBytes(head, maxPacketSize);
  if (head.sha !== file.sha || !bytes.equals(contentBytes(merged, maxPacketSize))) {
    throw new Error('Merged packet differs from the final verified PR head');
  }
  const packet = JSON.parse(bytes.toString('utf8'));
  const { path, branch } = expanded ? expandedPacketLocation(packet) : packetLocation(packet);
  const payload = expanded ? expandedPacketPayload(packet) : packetPayload(packet);
  if (file.filename !== path || pr.head.ref !== branch || !bytes.equals(Buffer.from(payload))) {
    throw new Error('Merge packet does not match the deterministic review branch');
  }
  await requirePrivateRepository(gh, repository, repo.id);
  return { packet, merge: {
    number: pr.number, login: pr.merged_by.login, head: pr.head.sha,
    ...(expanded ? { repositoryId: repo.id, id: pr.merged_by.id } : {}),
  } };
}
