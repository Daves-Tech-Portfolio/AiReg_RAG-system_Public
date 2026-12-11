import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { buildExpandedPacket, publishExpandedPacket, readExpandedState } from '../lib/expanded-release.js';
import { prepareReviewedVectors } from '../lib/approved-vectors.js';
import { checkReviewReadPrivileges, sourcePrReadRole } from './review-read-privileges.mjs';
import {
  createExpandedPullRequest, createMonitoringPullRequest, createReadyPullRequest, expectedRepositoryId, githubClient, packetFromOwnerMerge, requirePrivateRepository,
} from './source-pr-github.mjs';
import { readMonitoringFindings } from './source-monitoring-findings.mjs';
import { readReadyPacket } from './source-pr-packet.mjs';
import { checkReleaseAuthority, publishMergedPacket } from './source-pr-prepare.mjs';

function connection(value) {
  const url = new URL(value);
  if (!['postgresql:', 'postgres:'].includes(url.protocol) || !url.username || !url.password || url.hash ||
      url.hostname.includes('-pooler')) {
    throw new Error('A scoped database binding is required');
  }
  url.search = '?sslmode=verify-full';
  return new pg.Client({ connectionString: url.href, connectionTimeoutMillis: 5000, statement_timeout: 15000 });
}

let client;
let phase = 'workflow_identity';
try {
  const [action, ...extra] = process.argv.slice(2);
  const eventName = process.env.GITHUB_EVENT_NAME;
  if (process.env.GITHUB_ACTIONS !== 'true' || extra.length ||
      (action === 'propose' ? !['schedule', 'workflow_dispatch'].includes(eventName)
        : action !== 'release' || eventName !== 'pull_request_target')) {
    throw new Error('Run source PR automation only through its trusted workflow');
  }
  const event = JSON.parse(await readFile(process.env.GITHUB_EVENT_PATH, 'utf8'));
  if (process.env.GITHUB_REPOSITORY_ID !== String(expectedRepositoryId) ||
      (action === 'release' && (event.repository?.private !== true || event.repository.id !== expectedRepositoryId))) {
    throw new Error('Private GitHub repository identity required');
  }
  const repository = process.env.GITHUB_REPOSITORY;
  const gh = githubClient(process.env.SOURCE_REVIEW_GITHUB_TOKEN);
  phase = 'repository_visibility';
  await requirePrivateRepository(gh, repository, expectedRepositoryId);

  const expandedReadyId = process.env.SOURCE_REVIEW_EXPANDED_READY_ID;
  if (expandedReadyId && !/^[a-f0-9]{64}$/.test(expandedReadyId)) throw new Error('Invalid expanded ready release ID');
  let result;
  if (action === 'propose') {
    phase = 'proposal_role';
    client = connection(process.env.SOURCE_REVIEW_READ_DATABASE_URL);
    await client.connect();
    const { rows: [{ name }] } = await client.query('SELECT current_user AS name');
    if (name !== sourcePrReadRole) throw new Error('Review reader role required');
    await checkReviewReadPrivileges(client, 'public');
    phase = 'proposal_readiness';
    const packet = await readReadyPacket(client);
    phase = 'proposal_pull_request';
    const login = process.env.SOURCE_REVIEW_OWNER_LOGIN;
    result = await createReadyPullRequest(gh, repository, packet, login);
    phase = 'monitoring_pull_requests';
    const findings = await readMonitoringFindings(client, packet?.celex);
    const monitoring = [];
    for (const evidence of findings) {
      const review = await createMonitoringPullRequest(gh, repository, evidence, login);
      monitoring.push(review);
      if (monitoring.filter(({ status }) => status === 'review_pr_created').length === 3) break;
    }
    result.monitoring = monitoring;
    if (expandedReadyId) {
      phase = 'expanded_proposal_readiness';
      const published = await readExpandedState(client);
      if (published.releaseId !== expandedReadyId) {
        const expanded = await buildExpandedPacket(client, expandedReadyId);
        phase = 'expanded_proposal_pull_request';
        result.expanded = await createExpandedPullRequest(gh, repository, expanded, login);
      }
    }
  } else {
    phase = 'merge_authority';
    if (!/^[1-9]\d{0,15}$/.test(process.env.SOURCE_REVIEW_OWNER_ID ?? '')) {
      throw new Error('The owner GitHub ID must be configured explicitly');
    }
    const expanded = event.pull_request?.head?.ref?.startsWith('review/source-change/expanded-') === true;
    const { packet, merge } = await packetFromOwnerMerge(gh, repository, event, {
      login: process.env.SOURCE_REVIEW_OWNER_LOGIN, id: Number(process.env.SOURCE_REVIEW_OWNER_ID),
    }, { expanded });
    if (expanded && packet.releaseId !== expandedReadyId) throw new Error('Expanded packet is not the configured candidate');
    phase = 'release_role';
    client = connection(process.env.SOURCE_REVIEW_RELEASE_DATABASE_URL);
    await client.connect();
    await checkReleaseAuthority(client);
    phase = 'embedding_validation_publication';
    await requirePrivateRepository(gh, repository, expectedRepositoryId);
    result = expanded ? await publishExpandedPacket(client, packet, merge)
      : await publishMergedPacket(client, packet, merge, { prepare: prepareReviewedVectors });
  }
  console.log(JSON.stringify({ event: 'source_pr_workflow', ...result }));
} catch {
  console.error(JSON.stringify({ event: 'source_pr_workflow_failed_closed', phase }));
  process.exitCode = 1;
} finally {
  await client?.end().catch(() => {});
}
