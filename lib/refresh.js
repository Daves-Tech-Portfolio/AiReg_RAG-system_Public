import { createHash, randomUUID } from 'node:crypto';
import { discoverCodeEditions, discoverNewRegulation, discoverRegisteredEu, monitoredSources } from './source-registry.js';
import { DiscoveryInputError, recordDiscovery } from './source-review.js';
import { recordSnapshotCheck, SnapshotPublisherError } from './snapshot-monitor.js';

export const refreshKinds = ['snapshot', 'discovery', 'reconciliation'];

const terminalDatabaseErrors = new Set(['42501', '42P01', '42703']);
const serverTimeouts = new Set(['57014', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT', 'UND_ERR_HEADERS_TIMEOUT']);

class RefreshStepError extends Error {
  constructor(stage, error, retryable = true) {
    super(error);
    this.failure = { error, stage, retryable };
  }
}

function classifyFailure(thrown, stage) {
  if (thrown instanceof RefreshStepError) return thrown.failure;
  if (thrown instanceof DiscoveryInputError) {
    return { error: 'discovery_validation_failed', stage, retryable: false };
  }
  if (terminalDatabaseErrors.has(thrown?.code)) {
    return { error: 'refresh_storage_configuration_invalid', stage, retryable: false };
  }
  if (thrown?.name === 'TimeoutError' || serverTimeouts.has(thrown?.code ?? thrown?.cause?.code)) {
    return { error: 'refresh_timeout', stage, retryable: true };
  }
  return { error: `${stage}_failed`, stage, retryable: true };
}

async function step(stage, work) {
  try {
    return await work();
  } catch (error) {
    const failure = classifyFailure(error, stage);
    throw new RefreshStepError(failure.stage, failure.error, failure.retryable);
  }
}

function sourceCheckId(jobId, sourceId) {
  const hex = createHash('sha256').update(`${jobId}:${sourceId}`).digest('hex').slice(0, 32);
  return hex.replace(/^(........)(....)(....)(....)(............)$/, '$1-$2-$3-$4-$5');
}

export function scheduledRefreshes(now) {
  const date = now.toISOString().slice(0, 10);
  const monday = new Date(now);
  monday.setUTCDate(now.getUTCDate() - (now.getUTCDay() + 6) % 7);
  return [
    ['snapshot', date],
    ['discovery', monday.toISOString().slice(0, 10)],
    ['reconciliation', date.slice(0, 7)],
  ];
}

async function executeRefresh(client, job, {
  request = fetch, discover = discoverRegisteredEu, discoverNew = discoverNewRegulation, discoverEditions = discoverCodeEditions, sources = monitoredSources,
} = {}) {
  const result = {};
  if (job.kind !== 'discovery') {
    const snapshots = await step('snapshot', async () => {
      const results = [];
      let failure;
      const batchSize = 4;
      for (let offset = 0; offset < sources.length; offset += batchSize) {
        const batch = await Promise.allSettled(sources.slice(offset, offset + batchSize).map(async (source, index) => {
          const id = offset + index === 0 ? job.id : sourceCheckId(job.id, source.id);
          const checked = await recordSnapshotCheck(client, source, request, id);
          return { sourceId: source.id, status: checked.status };
        }));
        for (const [index, checked] of batch.entries()) {
          if (checked.status === 'fulfilled') results.push(checked.value);
          else if (checked.reason instanceof SnapshotPublisherError) {
            results.push({ sourceId: sources[offset + index].id, status: 'unavailable' });
          } else failure ??= checked.reason;
        }
      }
      if (failure) throw failure;
      return results;
    });
    const statusByPriority = ['unavailable', 'changed'];
    const outcome = statusByPriority.find(state => snapshots.some(({ status }) => status === state));
    result.snapshot = outcome === 'unavailable' ? 'partial' : outcome ?? 'unchanged';
    result.snapshots = snapshots;
  }
  if (job.kind !== 'snapshot') {
    const discovery = await step('discovery', async () => {
      const { rows: [previous] } = await client.query(
        "SELECT detail FROM source_checks WHERE id = $1 AND status = 'completed'", [job.id],
      );
      if (previous) return previous.detail;
      const [registered, newRegulation, editions] = await Promise.all([
        discover(request), discoverNew(request), discoverEditions(request),
      ]);
      const [main] = registered;
      return recordDiscovery(client, {
        observations: main.observations, provenance: main.provenance,
        monitoring: { linked: registered.map(({ subject, candidates, provenance }) => ({ subject, candidates, provenance })),
          newRegulation, editions: editions.leads, unavailableEditions: editions.unavailable },
      }, 'official', job.id);
    });
    result.candidates = discovery.candidates;
    result.newCandidates = discovery.newCandidates;
    result.unavailableEditionChecks = discovery.monitoring?.unavailableEditions ?? [];
  }
  if (job.kind === 'reconciliation') {
    const { rows: [summary] } = await step('reconciliation', () => client.query(`
      SELECT (SELECT count(*)::int FROM source_candidates WHERE status = 'pending_review') AS "pendingReviews",
             (SELECT vector_count FROM index_vector_capacity) AS "storedVectors",
             (SELECT payload_bytes::int FROM index_vector_capacity) AS "vectorPayloadBytes",
             pg_database_size(current_database())::text AS "databaseSizeBytes",
             index_storage_limit_bytes()::int AS "databaseStorageCeilingBytes",
             pg_database_size(current_database()) >= index_storage_limit_bytes() * 0.8
               AS "vectorCapacityWarning",
             (SELECT min(effective_from)::text FROM index_releases WHERE effective_from > CURRENT_DATE) AS "nextEffectiveDate"
    `));
    Object.assign(result, summary);
  }
  return result;
}

function validWindow(window) {
  return Array.isArray(window) && window.length === 2 && refreshKinds.includes(window[0]) &&
    typeof window[1] === 'string' && window[1].length > 0 && window[1].length <= 100;
}

export async function runRefresh(client, windows, {
  execute = executeRefresh, maxJobs = 1, onlyWindow = null, retryDelaySeconds = 60, sources, excludeSingapore = false,
} = {}) {
  if (!Array.isArray(windows) || windows.length > 3 || !windows.every(validWindow) ||
      (onlyWindow !== null && !validWindow(onlyWindow)) ||
      typeof excludeSingapore !== 'boolean' || !Number.isInteger(maxJobs) || maxJobs < 1 || maxJobs > 3 ||
      !Number.isInteger(retryDelaySeconds) || retryDelaySeconds < 0 || retryDelaySeconds > 3600) {
    throw new Error('Refresh limits or windows are invalid');
  }
  const { rows: [lock] } = await client.query('SELECT pg_try_advisory_lock(21170, 10) AS acquired');
  if (!lock.acquired) return { status: 'busy' };
  try {
    for (const [kind, window] of windows) {
      await client.query(`
        INSERT INTO index_refresh_runs (id, kind, window_key) VALUES ($1, $2, $3)
        ON CONFLICT (kind, window_key) DO NOTHING
      `, [randomUUID(), kind, window]);
    }
    await client.query(`
      UPDATE index_refresh_runs SET status = 'failed', lease_until = NULL, finished_at = now(),
        result = '{"error":"attempts_exhausted","stage":"lease","retryable":false}'
      WHERE status = 'running' AND lease_until <= now() AND attempts = 3
    `);
    const jobs = [];
    for (let i = 0; i < maxJobs; i++) {
      const { rows: [job] } = await client.query(`
      UPDATE index_refresh_runs SET status = 'running', attempts = attempts + 1,
        lease_until = now() + interval '2 minutes'
      WHERE id = (
        SELECT id FROM index_refresh_runs
        WHERE next_attempt_at <= now() AND id <> ALL($1::uuid[]) AND ($2::text IS NULL OR window_key = $2)
          AND (NOT $4::boolean OR (window_key NOT LIKE 'singapore:%' AND window_key NOT LIKE 'manual:singapore:%'))
          AND ($3::text IS NULL OR kind = $3) AND attempts < 3 AND (status = 'queued' OR (status = 'running' AND lease_until <= now()))
        ORDER BY created_at, CASE kind WHEN 'snapshot' THEN 1 WHEN 'discovery' THEN 2 ELSE 3 END, id
        LIMIT 1
      )
      RETURNING id, kind, attempts
      `, [jobs.map(({ id }) => id), onlyWindow?.[1] ?? null, onlyWindow?.[0] ?? null, excludeSingapore]);
      if (!job) break;
      try {
        const result = await execute(client, job, Array.isArray(sources) ? { sources } : sources);
        await client.query(`
          UPDATE index_refresh_runs SET status = 'completed', lease_until = NULL, finished_at = now(), result = $2
          WHERE id = $1
        `, [job.id, result]);
        jobs.push({ id: job.id, kind: job.kind, status: 'completed', result });
      } catch (thrown) {
        const failure = classifyFailure(thrown, 'refresh_step');
        const status = failure.retryable && job.attempts < 3 ? 'queued' : 'failed';
        await client.query(`
          UPDATE index_refresh_runs SET status = $2, lease_until = NULL,
            finished_at = CASE WHEN $2 = 'failed' THEN now() ELSE NULL END,
            next_attempt_at = now() + ($3::integer * attempts) * interval '1 second',
            result = $4
          WHERE id = $1
        `, [job.id, status, retryDelaySeconds, failure]);
        jobs.push({ id: job.id, kind: job.kind, status, failure });
      }
    }
    return { status: jobs.length ? 'processed' : 'idle', jobs };
  } finally {
    await client.query('SELECT pg_advisory_unlock(21170, 10)');
  }
}
