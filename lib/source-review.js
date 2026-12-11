import { randomUUID } from 'node:crypto';
import { normalizeObservations } from './discovery.js';

export class DiscoveryInputError extends Error {}

export async function recordDiscovery(client, batch, kind, id = randomUUID()) {
  let normalized;
  try {
    normalized = normalizeObservations(batch.observations);
  } catch (error) {
    throw new DiscoveryInputError('Invalid discovery observations', { cause: error });
  }
  const { known, duplicates, candidates } = normalized;
  await client.query('BEGIN');
  try {
    const detail = { known, duplicates, candidates: candidates.length, newCandidates: 0, provenance: batch.provenance,
      ...(batch.monitoring && { monitoring: batch.monitoring }) };
    await client.query(
      "INSERT INTO source_checks (id, trigger_kind, status, detail) VALUES ($1, $2, 'completed', $3)",
      [id, kind, detail],
    );
    for (const candidate of candidates) {
      const result = await client.query(`
        INSERT INTO source_candidates (celex, subject, relationship, official_urls, first_check, last_check)
        VALUES ($1, $2, $3, $4, $5, $5)
        ON CONFLICT (celex) DO UPDATE SET
          official_urls = ARRAY(SELECT DISTINCT unnest(source_candidates.official_urls || EXCLUDED.official_urls) ORDER BY 1),
          last_check = EXCLUDED.last_check
        WHERE source_candidates.subject = EXCLUDED.subject AND source_candidates.relationship = EXCLUDED.relationship
        RETURNING first_check = $5 AS inserted
      `, [candidate.celex, candidate.subject, candidate.relationship, candidate.urls, id]);
      if (result.rowCount !== 1) throw new DiscoveryInputError('Candidate identity changed across source checks');
      if (result.rows[0].inserted) detail.newCandidates++;
    }
    await client.query('UPDATE source_checks SET detail = $2 WHERE id = $1', [id, detail]);
    await client.query('COMMIT');
    return { id, ...detail };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function rejectCandidate(client, celex, reviewer, reason) {
  if (typeof celex !== 'string' || !celex ||
      typeof reviewer !== 'string' || !reviewer.trim() || reviewer.length > 100 ||
      typeof reason !== 'string' || !reason.trim() || reason.length > 1000) {
    throw new Error('Rejection requires a CELEX ID, operator name and review reason');
  }
  const { rows } = await client.query(`
    WITH rejected AS (
      UPDATE source_candidates SET status = 'rejected'
      WHERE celex = $1 AND status = 'pending_review' RETURNING celex
    )
    INSERT INTO source_review_events (id, celex, action, reviewer, reason)
    SELECT $2, celex, 'reject', $3, $4 FROM rejected RETURNING celex, action
  `, [celex, randomUUID(), reviewer.trim(), reason.trim()]);
  if (!rows.length) throw new Error('Candidate is missing or already reviewed');
  return rows[0];
}
