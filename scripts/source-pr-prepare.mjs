import { approveStagedVersion, publishVersion } from '../lib/index-releases.js';
import { validatePreparedVectors } from '../lib/approved-vectors.js';
import { readReviewPackets } from '../lib/review-packets.js';
import { buildReadyPacket, packetLocation, packetPayload, verifyReadyCandidateRows } from './source-pr-packet.mjs';

export const sourcePrReleaseRole = 'aireg_source_pr_release';

export async function checkReleaseAuthority(client) {
  const { rows: [role] } = await client.query(`
    SELECT current_user AS name,
      has_column_privilege(current_user, 'index_releases', 'version', 'INSERT') AS approve,
      has_column_privilege(current_user, 'index_state', 'version', 'UPDATE') AS publish,
      has_column_privilege(current_user, 'index_state', 'generation', 'UPDATE') AS generation,
      has_column_privilege(current_user, 'index_state', 'published_at', 'UPDATE') AS published_at,
      has_column_privilege(current_user, 'index_releases', 'first_published_at', 'UPDATE') AS first_published_at,
      has_table_privilege(current_user, 'index_release_events', 'INSERT') AS release_events,
      (has_any_column_privilege(current_user, 'index_release_events', 'UPDATE') OR
       has_table_privilege(current_user, 'index_release_events', 'DELETE,TRUNCATE')) AS rewrite_events,
      has_any_column_privilege(current_user, 'index_scope_withdrawals', 'INSERT,UPDATE') AS withdraw,
      (has_column_privilege(current_user, 'index_releases', 'version', 'UPDATE') OR
       has_column_privilege(current_user, 'index_releases', 'checksum', 'UPDATE') OR
       has_column_privilege(current_user, 'index_releases', 'reviewer', 'UPDATE') OR
       has_column_privilege(current_user, 'index_releases', 'rationale', 'UPDATE') OR
       has_column_privilege(current_user, 'index_releases', 'effective_from', 'UPDATE')) AS change_release,
      has_any_column_privilege(current_user, 'regulatory_documents', 'INSERT,UPDATE') AS change_document,
      has_column_privilege(current_user, 'regulatory_passages', 'source_text', 'UPDATE') AS change_evidence,
      has_table_privilege(current_user, 'index_releases', 'DELETE,TRUNCATE') AS delete_release,
      has_function_privilege(current_user, 'initialize_pinned_index()', 'EXECUTE') AS bootstrap,
      has_function_privilege(current_user, 'retire_historical_index_vectors(text,text,text)', 'EXECUTE') AS retire_vectors
  `);
  const required = new Set(['approve', 'publish', 'generation', 'published_at', 'first_published_at', 'release_events']);
  if (role.name !== sourcePrReleaseRole || [...required].some(field => !role[field]) ||
      Object.entries(role).some(([field, value]) => field !== 'name' && !required.has(field) && value)) {
    throw new Error('Scoped source-release database privileges are required');
  }
}

export async function publishMergedPacket(client, packet, merge, {
  readPackets = readReviewPackets,
  buildPacket = buildReadyPacket,
  verifyRows = verifyReadyCandidateRows,
  prepare,
  approve = approveStagedVersion,
  validate = validatePreparedVectors,
  publish = publishVersion,
} = {}) {
  if (typeof prepare !== 'function' || !/^[A-Za-z0-9-]{1,39}$/.test(merge?.login ?? '') ||
      !/^[a-f0-9]{40}$/.test(merge?.head ?? '') || !Number.isSafeInteger(merge?.number) || merge.number < 1) {
    throw new Error('A verified private merge and preparation function are required');
  }
  packetLocation(packet);
  const reviewer = `github:${merge.login}`;
  const rationale = `Source-change PR #${merge.number}, head ${merge.head}`;
  const input = {
    version: packet.staged.version, checksum: packet.staged.checksum,
    effectiveFrom: packet.source.effectiveFrom, operator: reviewer, rationale,
  };
  await client.query('SELECT pg_advisory_lock(21170, 2)');
  try {
    const { rows: [existing] } = await client.query(`
      SELECT checksum, effective_from::text AS date, reviewer, rationale, first_published_at
      FROM index_releases WHERE version = $1
    `, [input.version]);
    if (existing) {
      if (existing.checksum !== input.checksum || existing.date !== input.effectiveFrom ||
          existing.reviewer !== reviewer || existing.rationale !== rationale) {
        throw new Error('Existing approval was not created for this exact merge');
      }
    }
    const { rows: [state] } = await client.query('SELECT version, generation FROM index_state WHERE singleton');
    if (existing?.first_published_at) {
      const { rows: [event] } = await client.query(`
        SELECT action, previous_version, version, operator, rationale
        FROM index_release_events WHERE generation = $1
      `, [packet.base.generation + 1]);
      if (state?.version === input.version && state.generation === packet.base.generation + 1 &&
          event?.action === 'promote' && event.previous_version === packet.base.version &&
          event.version === input.version && event.operator === reviewer && event.rationale === rationale) {
        return { status: 'already_published', version: input.version, generation: state.generation, embeddedPassages: 0 };
      }
      throw new Error('Approved release was superseded or rolled back; automatic replay cannot republish it');
    }
    if (state?.version !== packet.base.version || state.generation !== packet.base.generation) {
      throw new Error('Approved base generation changed; refusing stale automatic publication');
    }
    const { rows: [{ blocked }] } = await client.query(
      'SELECT EXISTS (SELECT 1 FROM index_scope_withdrawals WHERE reversed_at IS NULL) AS blocked',
    );
    if (blocked) throw new Error('Reviewed scope withdrawal blocks automatic publication');
    const verifyCurrent = async () => {
      const result = await readPackets(client, { celex: packet.celex, limit: 1 });
      const current = buildPacket(result);
      if (!current || packetPayload(current) !== packetPayload(packet)) {
        throw new Error('Merged packet no longer matches ready staged evidence');
      }
      await verifyRows(client);
    };
    if (!existing) await verifyCurrent();
    else await verifyRows(client);
    const work = await prepare(client, input);
    if (!existing) await verifyCurrent();
    else await verifyRows(client);
    await validate(client, input);
    if (!existing) await approve(client, input);
    const publication = await publish(client, {
      ...input, action: 'promote', expectedGeneration: packet.base.generation,
    });
    return { ...work, ...publication, status: 'published' };
  } finally {
    await client.query('SELECT pg_advisory_unlock(21170, 2)');
  }
}
