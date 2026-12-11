import { prepareReviewedVectors } from '../lib/approved-vectors.js';
import { listSourceUpdates } from '../lib/source-updates.js';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { approveStagedVersion, publishVersion, getIndexStatus, retireHistoricalVectors, reviewScopeWithdrawal } from '../lib/index-releases.js';
import { search, historicalVectorsRetired } from '../lib/search.js';
import { runRefresh } from '../lib/refresh.js';
import { recordDiscovery, rejectCandidate } from '../lib/source-review.js';
import handleRefresh from '../api/refresh.js';

const args = process.argv.slice(2);
const previewDrill = args.length === 1 && args[0] === '--preview-drill' && process.env.VERCEL_ENV === 'preview';
const connectionString = previewDrill ? process.env.DATABASE_URL_UNPOOLED : process.env.DATABASE_MIGRATION_URL;
if (!connectionString || (!previewDrill && (args.length !== 0 ||
    !['127.0.0.1', 'localhost'].includes(new URL(connectionString).hostname)))) {
  throw new Error('Release checks require a local database or an explicit isolated Preview drill');
}
const schema = 'release_check_' + randomUUID().replaceAll('-', '');
const clients = [1, 2].map(() => new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 }));
const [first, second] = clients;
await first.connect();
try {
  await second.connect();
  await first.query(`CREATE SCHEMA ${schema}`);
  for (const client of clients) await client.query(`SET search_path TO ${schema}, public`);
  for (const migration of ['002_regulatory_evidence.sql', '003_source_review.sql', '004_index_releases.sql',
    '005_release_effective_dates.sql', '006_embedding_backfill.sql', '007_index_admission.sql', '008_snapshot_monitor.sql', '009_passage_attribution.sql', '010_refresh_runs.sql', '011_vector_capacity.sql', '012_index_storage_ceiling.sql', '013_historical_vector_retirement.sql', '014_reviewed_withdrawals.sql', '015_refresh_backoff.sql',
    '016_source_candidate_release_link.sql']) {
    await first.query(await readFile(new URL('../migrations/' + migration, import.meta.url), 'utf8'));
  }
  const a = 'synthetic-original';
  const b = 'synthetic-update';
  const sha = 'a'.repeat(64);
  const operator = 'fixture reviewer';
  const rationale = 'Isolated release fixture';
  const input = { checksum: sha, operator, rationale };
  for (const [version, date] of [[a, '2024-07-12'], [b, '2026-07-24']]) {
    await first.query(`
      INSERT INTO regulatory_documents (version, checksum, jurisdiction, source_title, source_url, publication_date)
      VALUES ($1, $2, 'EU', 'Synthetic literacy fixture', 'https://example.test', $3)
    `, [version, sha, date]);
    await first.query(`
      INSERT INTO regulatory_passages (version, provision, title, source_text, source_url)
      VALUES ($1, 'art_4', 'Literacy', 'Synthetic literacy requirement.', 'https://example.test/#art_4')
    `, [version]);
  }
  const lookup = (opts = {}) => search({
    query: 'Literacy', jurisdiction: 'EU', mode: 'lexical', limit: 5, asOf: null, ...opts,
  }, () => first);
  await assert.rejects(approveStagedVersion(first, {
    ...input, version: a, checksum: 'b'.repeat(64), effectiveFrom: '2024-07-12',
  }), /reviewed checksum/);
  await assert.rejects(publishVersion(first, { ...input, version: a, expectedGeneration: 0, action: 'promote' }), /not eligible/);
  await approveStagedVersion(first, { ...input, version: a, effectiveFrom: '2024-07-12' });
  assert.deepEqual(await listSourceUpdates(first), { updates: [], nextBefore: null });
  assert.equal((await lookup()).length, 0);
  await publishVersion(first, { ...input, version: a, expectedGeneration: 0, action: 'promote' });
  const published = await listSourceUpdates(first);
  assert.equal(published.updates.length, 1);
  assert.equal(published.updates[0].rootSourceUrl, 'https://example.test');
  assert.equal(published.updates[0].effectiveDate, '2024-07-12');
  assert.deepEqual(published.updates[0].changes.map(({ provision, action, sourceUrl }) => [provision, action, sourceUrl]),
    [['art_4', 'added', 'https://example.test/#art_4']]);
  assert.equal('operator' in published.updates[0], false);
  assert.equal('rationale' in published.updates[0], false);

  const linkCandidate = async (celex, version, kind) => {
    const url = `https://publications.europa.eu/resource/celex/${celex}`;
    await recordDiscovery(first, {
      observations: [{ celex, url, subject: '32024R1689', relationship: 'amends' }],
      provenance: [{ uri: url, sha256: sha }],
    }, kind);
    await first.query('UPDATE regulatory_documents SET discovery_celex = $2 WHERE version = $1', [version, celex]);
  };
  const approves = '32027R0111';
  const rejects = '32027R0112';
  const fixtureOnly = '32027R0113';
  const rejectedVersion = 'synthetic-rejected-update';
  const fixtureVersion = 'synthetic-fixture-only-update';
  for (const [version, date] of [[rejectedVersion, '2024-12-01'], [fixtureVersion, '2028-01-01']]) {
    await first.query(`
      INSERT INTO regulatory_documents (version, checksum, jurisdiction, source_title, source_url, publication_date)
      VALUES ($1, $2, 'EU', 'Synthetic literacy fixture', 'https://example.test', $3)
    `, [version, sha, date]);
    await first.query(`
      INSERT INTO regulatory_passages (version, provision, title, source_text, source_url)
      VALUES ($1, 'art_4', 'Literacy', 'Synthetic literacy requirement.', 'https://example.test/#art_4')
    `, [version]);
  }
  await linkCandidate(approves, b, 'official');
  await linkCandidate(rejects, rejectedVersion, 'official');
  await linkCandidate(fixtureOnly, fixtureVersion, 'fixture');
  await assert.rejects(approveStagedVersion(first, {
    ...input, version: fixtureVersion, effectiveFrom: '2028-01-02',
  }), /pending, verified official discovery lead/);
  assert.equal((await getIndexStatus(first)).unpublishedCandidateSince, '2024-12-01');
  await rejectCandidate(first, rejects, operator, rationale);
  assert.equal((await getIndexStatus(first)).unpublishedCandidateSince, '2026-07-24');
  await assert.rejects(approveStagedVersion(first, {
    ...input, version: rejectedVersion, effectiveFrom: '2024-12-02',
  }), /pending, verified official discovery lead/);
  await assert.rejects(publishVersion(first, {
    ...input, version: rejectedVersion, expectedGeneration: 1, action: 'promote',
  }), /not eligible/);
  assert.deepEqual(await lookup({ version: rejectedVersion }), []);
  await approveStagedVersion(first, { ...input, version: b, effectiveFrom: '2026-07-27' });
  assert.equal((await first.query('SELECT status FROM source_candidates WHERE celex = $1', [approves])).rows[0].status, 'approved');
  await assert.rejects(rejectCandidate(second, approves, operator, rationale), /already reviewed/);
  assert.equal((await lookup())[0].version, a);
  assert.equal((await lookup({ version: b })).length, 0);
  const vector = JSON.stringify([1, ...Array(1535).fill(0)]);
  await first.query(
    "UPDATE regulatory_passages SET embedding = $1, embedding_model = 'text-embedding-3-small' WHERE version = $2",
    [vector, a],
  );
  const hybrid = (opts = {}) => search({
    query: 'Literacy', jurisdiction: 'EU', mode: 'hybrid', limit: 5, asOf: null, ...opts,
  }, () => first, async () => [vector]);
  const fused = await hybrid();
  assert.equal(fused.length, 1);
  assert.equal(fused[0].version, a);
  assert.ok(Math.abs(fused[0].score - 2 / 61) < 1e-12);
  assert.deepEqual(await hybrid({ version: b }), []);
  await assert.rejects(first.query("UPDATE regulatory_passages SET source_text='changed' WHERE version=$1", [b]), /immutable/);
  const competing = await Promise.allSettled(clients.map((client) =>
    publishVersion(client, { ...input, version: b, expectedGeneration: 1, action: 'promote' }),
  ));
  assert.equal(competing.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  assert.match(competing.find((outcome) => outcome.status === 'rejected').reason.message, /generation changed/);
  assert.equal((await lookup())[0].version, b);
  assert.equal((await lookup({ asOf: '2026-07-25' }))[0].version, a);
  assert.equal((await lookup({ asOf: '2026-07-27' }))[0].version, b);
  const beforeCheck = await getIndexStatus(first);
  await first.query(`
    INSERT INTO source_checks (id, trigger_kind, status, detail)
    VALUES ($1, 'official', 'completed', '{"newCandidates":0}')
  `, [randomUUID()]);
  const afterCheck = await getIndexStatus(first);
  assert.equal(+afterCheck.lastPublishedAt, +beforeCheck.lastPublishedAt);
  assert.ok(afterCheck.lastSuccessfulSourceCheckAt);
  await publishVersion(first, { ...input, version: a, expectedGeneration: 2, action: 'rollback' });
  assert.equal((await lookup())[0].version, a);
  assert.equal((await lookup({ version: b }))[0].version, b);
  assert.deepEqual((await first.query('SELECT action FROM index_release_events ORDER BY generation')).rows,
    [{ action: 'promote' }, { action: 'promote' }, { action: 'rollback' }]);
  const quota = (client, key) => client.query("SELECT admit_index_request('answer', $1, 2, 1) AS allowed", [key])
    .then(({ rows }) => rows[0].allowed);
  const repeated = await Promise.all(clients.map((client) => quota(client, 'a'.repeat(64))));
  assert.deepEqual(repeated.sort(), [false, true]);
  assert.equal(await quota(first, 'b'.repeat(64)), true);
  assert.equal(await quota(second, 'c'.repeat(64)), false);
  const { rows: [capacity] } = await first.query('SELECT vector_count, payload_bytes FROM index_vector_capacity');
  assert.deepEqual(capacity, { vector_count: 1, payload_bytes: '6152' });
  await first.query('SELECT require_vector_capacity(10000)');
  await assert.rejects(first.query('SELECT require_vector_capacity(146294)'), /vector capacity exceeded/);
  await assert.rejects(first.query('SELECT require_vector_capacity(0, 900000000)'), /database storage ceiling exceeded/);
  await first.query('BEGIN');
  await first.query('UPDATE index_vector_capacity SET payload_bytes = index_storage_limit_bytes() - 6151');
  await assert.rejects(first.query(`
    INSERT INTO regulatory_documents (version, checksum, jurisdiction, source_title, source_url, publication_date)
    VALUES ('capacity-fixture', $1, 'EU', 'Fixture', 'https://example.test', '2024-07-12')
  `, [sha]).then(() => first.query(`
    INSERT INTO regulatory_passages (version, provision, title, source_text, source_url, embedding, embedding_model)
    VALUES ('capacity-fixture', 'art_4', 'Fixture', 'Fixture', 'https://example.test', $1, 'text-embedding-3-small')
  `, [vector])), /capacity exceeded/);
  await first.query('ROLLBACK');
  assert.deepEqual((await first.query('SELECT vector_count, payload_bytes FROM index_vector_capacity')).rows[0], capacity);
  const window = ['snapshot', 'fixture-window'];
  const execution = async () => {
    assert.deepEqual(await runRefresh(second, [window]), { status: 'busy' });
    throw new Error('Transient test failure');
  };
  const firstAttempt = await runRefresh(first, [window], { execute: execution, retryDelaySeconds: 0 });
  assert.equal(firstAttempt.jobs[0].status, 'queued');
  await first.query(`
    UPDATE index_refresh_runs SET status = 'running', lease_until = now() - interval '1 minute'
    WHERE id = $1
  `, [firstAttempt.jobs[0].id]);
  const recovered = await runRefresh(second, [window], {
    execute: async (_, job) => {
      assert.equal(job.id, firstAttempt.jobs[0].id);
      assert.equal(job.attempts, 2);
      return { snapshot: 'unchanged' };
    },
  });
  assert.equal(recovered.jobs[0].status, 'completed');
  assert.deepEqual(await runRefresh(first, [window]), { status: 'idle', jobs: [] });
  const fail = async () => { throw new Error('Fixture failure'); };
  const retryWindow = ['discovery', 'failed-fixture'];
  for (const expected of ['queued', 'queued', 'failed']) {
    const attempt = await runRefresh(first, [retryWindow], { execute: fail, maxJobs: 3, retryDelaySeconds: 0 });
    assert.equal(attempt.jobs.length, 1);
    assert.equal(attempt.jobs[0].status, expected);
  }
  assert.deepEqual(await runRefresh(first, [retryWindow]), { status: 'idle', jobs: [] });
  assert.equal((await getIndexStatus(first)).generation, 3);
  const fixtureDocument = (body) => `<html xmlns="http://www.w3.org/1999/xhtml"><body><p>${body}</p></body></html>`;
  const unchangedDocument = fixtureDocument('Synthetic original');
  const changedDocument = fixtureDocument('Synthetic update');
  const checkedSource = {
    snapshot_url: 'https://publications.europa.eu/resource/cellar/synthetic-test',
    sha256: createHash('sha256').update(unchangedDocument).digest('hex'),
  };
  function response(document, etag) {
    return new Response(document, {
      headers: { 'content-type': 'application/xhtml+xml', etag },
    });
  }
  const discoveryFixture = JSON.parse(await readFile(new URL('../fixtures/cellar-discovery.json', import.meta.url)));
  const fixtureRefresh = (window, sources, extra = {}) =>
    runRefresh(first, [window], { onlyWindow: window, sources: { sources: [checkedSource], discoverNew: async () => ({ leads: [] }),
      discoverEditions: async () => ({ leads: [], unavailable: [] }), ...sources }, ...extra });
  const unchanged = ['snapshot', 'snapshot-unchanged'];
  const changed = ['snapshot', 'snapshot-changed'];
  const conditional = ['snapshot', 'snapshot-conditional'];
  const incomplete = ['snapshot', 'snapshot-incomplete'];
  const lastPublishedBeforeRefresh = (await getIndexStatus(first)).lastPublishedAt;
  assert.equal((await fixtureRefresh(unchanged, {
    request: async () => response(unchangedDocument, '"original"'),
  })).jobs[0].result.snapshot, 'unchanged');
  assert.equal((await fixtureRefresh(changed, {
    request: async (_, { headers }) => {
      assert.equal(headers['if-none-match'], '"original"');
      return response(changedDocument, '"changed"');
    },
  })).jobs[0].result.snapshot, 'changed');
  assert.equal((await fixtureRefresh(conditional, {
    request: async (_, { headers }) => {
      assert.equal(headers['if-none-match'], '"changed"');
      return new Response(null, { status: 304 });
    },
  })).jobs[0].result.snapshot, 'changed');
  const incompleteResult = (await fixtureRefresh(incomplete, {
    request: async () => response('', '"truncated"'),
  })).jobs[0];
  assert.equal(incompleteResult.status, 'queued');
  assert.deepEqual(incompleteResult.failure, { error: 'snapshot_failed', stage: 'snapshot', retryable: true });
  assert.deepEqual((await first.query(
    'SELECT status, result, next_attempt_at > now() AS delayed FROM index_refresh_runs WHERE id = $1',
    [incompleteResult.id],
  )).rows[0], { status: 'queued', result: incompleteResult.failure, delayed: true });
  assert.deepEqual(await fixtureRefresh(incomplete, {
    request: async () => assert.fail('Backoff must prevent an immediate retry'),
  }), { status: 'idle', jobs: [] });

  const recon = ['reconciliation', 'reconcile-step-recovery'];
  const firstReconciliation = (await fixtureRefresh(recon, {
    request: async () => response(changedDocument, '"rechecked"'),
    discover: async () => { throw new DOMException('upstream fixture detail', 'TimeoutError'); },
  }, { retryDelaySeconds: 0 })).jobs[0];
  assert.equal(firstReconciliation.status, 'queued');
  assert.deepEqual(firstReconciliation.failure, { error: 'refresh_timeout', stage: 'discovery', retryable: true });
  assert.equal((await first.query('SELECT status FROM source_snapshot_checks WHERE id = $1',
    [firstReconciliation.id])).rows[0].status, 'changed');
  const successfulReconciliation = (await fixtureRefresh(recon, {
    request: async () => assert.fail('Retry must reuse the already committed snapshot step'),
    discover: async () => [discoveryFixture],
  })).jobs[0];
  assert.equal(successfulReconciliation.id, firstReconciliation.id);
  assert.equal(successfulReconciliation.result.newCandidates, 1);
  assert.equal(successfulReconciliation.result.snapshot, 'changed');
  assert.equal((await lookup())[0].version, a);
  assert.equal(+(await getIndexStatus(first)).lastPublishedAt, +lastPublishedBeforeRefresh);
  assert.equal((await first.query("SELECT count(*)::int AS count FROM regulatory_documents WHERE version LIKE '32026R1744%'")).rows[0].count, 0);

  const invalid = ['discovery', 'discovery-invalid'];
  const invalidResult = (await fixtureRefresh(invalid, {
    discover: async () => [{ observations: [{ celex: 'unexpected', url: 'https://example.test' }] }],
  })).jobs[0];
  assert.equal(invalidResult.status, 'failed');
  assert.deepEqual(invalidResult.failure, { error: 'discovery_validation_failed', stage: 'discovery', retryable: false });
  assert.deepEqual((await first.query('SELECT attempts FROM index_refresh_runs WHERE id = $1', [invalidResult.id])).rows[0],
    { attempts: 1 });
  assert.deepEqual(await fixtureRefresh(invalid, {
    discover: async () => assert.fail('Permanent validation errors must not retry'),
  }), { status: 'idle', jobs: [] });
  assert.equal((await first.query('SELECT attempts FROM index_refresh_runs WHERE id = $1', [invalidResult.id])).rows[0].attempts, 1);
  await assert.rejects(runRefresh(first, [invalid], { maxJobs: 4 }), /limits or windows are invalid/);

  const c = 'synthetic-third';
  const d = 'synthetic-staged';
  for (const version of [c, d]) {
    await first.query(`
      INSERT INTO regulatory_documents (version, checksum, jurisdiction, source_title, source_url, publication_date)
      VALUES ($1, $2, 'EU', 'Synthetic fixture', 'https://example.test', '2027-01-01')
    `, [version, sha]);
    await first.query(`
      INSERT INTO regulatory_passages (version, provision, title, source_text, source_url, embedding, embedding_model)
      VALUES ($1, 'art_4', 'Literacy', 'Preserve this exact evidence.', 'https://example.test/#art_4',
              $2, 'text-embedding-3-small')
    `, [version, vector]);
    await approveStagedVersion(first, { ...input, version, effectiveFrom: '2027-01-01' });
  }
  await publishVersion(first, { ...input, version: c, expectedGeneration: 3, action: 'promote' });
  assert.equal((await lookup())[0].version, a, 'Default search must keep serving the effective prior release');
  assert.deepEqual(await lookup({ version: c }), [], 'Version pin cannot bypass future eligibility');
  assert.deepEqual(await lookup({ version: c, asOf: '2026-12-31' }), []);
  assert.equal((await lookup({ version: c, asOf: '2027-01-01' }))[0].version, c);
  assert.deepEqual(await lookup({ version: d, asOf: '2027-01-01' }), [], 'Staged versions are never eligible');
  const retire = (version) => retireHistoricalVectors(first, { version, operator, rationale });
  for (const protectedVersion of [a, c, d]) {
    await assert.rejects(retire(protectedVersion), /outside the rollback slot/);
  }
  // b is now older than the rollback slot. Backfill its derived vector for the fixture.
  await first.query(
    "UPDATE regulatory_passages SET embedding = $1, embedding_model = 'text-embedding-3-small' WHERE version = $2",
    [vector, b],
  );
  await assert.rejects(first.query(
    'UPDATE regulatory_passages SET embedding = NULL, embedding_model = NULL WHERE version = $1', [b],
  ), /immutable/);
  const historical = await lookup({ version: b });
  assert.equal((await retire(b)).retiredVectors, 1);
  assert.equal((await retire(b)).retiredVectors, 0);
  assert.deepEqual(await lookup({ version: b }), historical);
  assert.equal(await historicalVectorsRetired({ version: b, jurisdiction: 'EU', asOf: null }, () => first), true);
  assert.equal(await historicalVectorsRetired({ version: b, jurisdiction: 'EU', asOf: '2024-07-12' }, () => first), false);
  await assert.rejects(publishVersion(first, { ...input, version: b, expectedGeneration: 4, action: 'rollback' }), /retired/);
  await publishVersion(first, { ...input, version: a, expectedGeneration: 4, action: 'rollback' });
  const latest = await listSourceUpdates(first, { limit: 1 });
  assert.equal(latest.updates[0].action, 'rollback');
  assert.equal(latest.nextBefore, 5);
  assert.equal((await listSourceUpdates(first, { before: latest.nextBefore })).updates[0].generation, 4);
  assert.equal((await lookup())[0].version, a);
  const repeal = '32027R0199';
  const repealUrl = 'https://publications.europa.eu/resource/celex/' + repeal;
  const checkId = randomUUID();
  await first.query(`
    INSERT INTO source_checks (id, trigger_kind, status, detail) VALUES ($1, 'official', 'completed', $2)
  `, [checkId, { provenance: [{ uri: repealUrl, sha256: sha }] }]);
  await first.query(`
    INSERT INTO source_candidates (celex, subject, relationship, official_urls, first_check, last_check)
    VALUES ($1, '32024R1689', 'repeals', ARRAY[$2], $3, $3)
  `, [repeal, repealUrl, checkId]);
  const withdrawal = {
    action: 'withdraw', celex: repeal, effectiveFrom: '2024-12-01', expectedGeneration: 5, ...input,
  };
  const historicalDate = '2024-11-30';
  const evidenceBefore = await lookup({ asOf: historicalDate });
  assert.equal((await lookup({ asOf: '2024-12-01' })).length, 1);
  await assert.rejects(reviewScopeWithdrawal(first, { ...withdrawal, expectedGeneration: 4 }), /generation changed/);
  await first.query("UPDATE source_candidates SET status = 'rejected' WHERE celex = $1", [repeal]);
  await assert.rejects(reviewScopeWithdrawal(first, withdrawal), /verified official repeal lead/);
  await first.query("UPDATE source_candidates SET status = 'pending_review' WHERE celex = $1", [repeal]);
  await reviewScopeWithdrawal(first, withdrawal);
  assert.deepEqual(await lookup({ asOf: historicalDate }), evidenceBefore);
  assert.deepEqual(await lookup({ asOf: '2024-12-01', version: a }), []);
  assert.deepEqual(await lookup(), []);
  assert.equal((await getIndexStatus(first)).reviewedScopeWithdrawalEffectiveFrom, '2024-12-01');
  await reviewScopeWithdrawal(first, { ...withdrawal, action: 'reverse-withdrawal' });
  assert.equal((await lookup())[0].version, a);
  assert.equal((await getIndexStatus(first)).reviewedScopeWithdrawalEffectiveFrom, null);
  if (previewDrill) {
    // Rehearse the production handler and official source requests against
    // fixture tables on the hosted database, using an ephemeral operator key.
    const key = randomUUID().replaceAll('-', '');
    const env = {
      INDEX_REFRESH_ENABLED: '1',
      INDEX_REFRESH_OPERATOR_SECRET: key,
      SOURCE_REVIEW_DATABASE_URL: connectionString,
    };
    const send = async () => {
      const response = {
        setHeader() {},
        end(body) { this.body = JSON.parse(body); },
      };
      await handleRefresh({
        method: 'POST',
        url: '/api/refresh?kind=reconciliation',
        headers: { authorization: `Bearer ${key}`, 'idempotency-key': key },
      }, response, {
        env,
        connect: async (url) => {
          const client = new pg.Client({ connectionString: url, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
          await client.connect();
          try {
            await client.query(`SET search_path TO ${schema}, public`);
            return client;
          } catch (error) {
            await client.end();
            throw error;
          }
        },
      });
      assert.equal(response.statusCode, 200);
      return response.body;
    };
    const beforeReconciliation = await getIndexStatus(first);
    const result = await send();
    assert.equal(result.jobs?.[0]?.status, 'completed', 'Hosted source reconciliation did not complete');
    assert.deepEqual((await send()).jobs, []);
    const afterReconciliation = await getIndexStatus(first);
    assert.equal(afterReconciliation.generation, beforeReconciliation.generation);
    assert.equal(+afterReconciliation.lastPublishedAt, +beforeReconciliation.lastPublishedAt);
    assert.ok(afterReconciliation.lastSuccessfulSnapshotCheckAt);
    assert.ok(afterReconciliation.lastSuccessfulDiscoveryAt);
    assert.equal(afterReconciliation.monthlyReconciliation.status, 'completed');
    console.log(JSON.stringify({ event: 'isolated_preview_reconciliation_passed',
      requestId: result.requestId, jobId: result.jobs[0].id, summary: result.jobs[0].result }));
  }
  const vectorCandidate = 'synthetic-vector-preparation';
  await first.query(
    'INSERT INTO regulatory_documents (version, checksum, jurisdiction, source_title, source_url, publication_date) VALUES ($1,$2,$3,$4,$5,$6)',
    [vectorCandidate, sha, 'EU', 'Vector prep', 'https://example.test', '2024-12-01'],
  );
  await first.query(
    'INSERT INTO regulatory_passages (version, provision, title, source_text, source_url) VALUES ($1,$2,$3,$4,$5)',
    [vectorCandidate, 'art_4', 'Literacy', 'Synthetic literacy candidate.', 'https://example.test/#art_4'],
  );
  const prep = (embedBatch) => prepareReviewedVectors(first, { version: vectorCandidate, checksum: sha }, { embedBatch });
  await assert.rejects(prep(async () => ['[]']), /vector is invalid/);
  assert.equal((await first.query('SELECT embedding IS NULL AS missing FROM regulatory_passages WHERE version=$1', [vectorCandidate])).rows[0].missing, true);
  assert.equal((await prep(async () => [JSON.stringify(Array(1536).fill(0.01))])).embeddedPassages, 1);
  assert.equal((await prep(async () => assert.fail('Retry must not call the provider'))).embeddedPassages, 0);
  assert.deepEqual(await lookup({ version: vectorCandidate }), []);
  await approveStagedVersion(first, { ...input, version: vectorCandidate, effectiveFrom: '2024-12-01' });
  assert.deepEqual(await lookup({ version: vectorCandidate }), []);
  console.log('Unchanged/changed discovery, bounded recovery, approval, promotion, rollback, withdrawal, storage capacity and quota checks passed');
} finally {
  await first.query(`DROP SCHEMA IF EXISTS ${schema} CASCADE`);
  await Promise.all(clients.map((client) => client.end()));
}
