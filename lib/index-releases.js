import original from '../fixtures/eu-ai-act-source.json' with { type: 'json' };
import amendment from '../fixtures/eu-ai-act-amendment.json' with { type: 'json' };

function operatorAction(input) {
  if (typeof input?.operator !== 'string' || !input.operator.trim() || input.operator.length > 100 ||
      typeof input.rationale !== 'string' || !input.rationale.trim() || input.rationale.length > 1000) {
    throw new Error('An operator and review rationale are required');
  }
  return [input.operator.trim(), input.rationale.trim()];
}

async function withLockedState(client, operation) {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(21170, 2)');
    const { rows: [state] } = await client.query(
      'SELECT version, generation FROM index_state WHERE singleton FOR UPDATE',
    );
    if (!state) throw new Error('Index state has not been initialized');
    const value = await operation(state);
    await client.query('COMMIT');
    return value;
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}

export async function approveStagedVersion(client, input) {
  const [reviewer, rationale] = operatorAction(input);
  if (!input.version || !/^[0-9a-f]{64}$/.test(input.checksum) || !/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveFrom)) {
    throw new Error('Approval requires a staged version, a reviewed SHA-256 and an effective date');
  }
  return withLockedState(client, async () => {
    const { rows: [document] } = await client.query(`
      SELECT checksum, jurisdiction FROM regulatory_documents
      WHERE version = $1 AND $2::date >= publication_date AND EXISTS (SELECT 1 FROM regulatory_passages WHERE version = $1)
    `, [input.version, input.effectiveFrom]);
    if (!document || document.jurisdiction !== 'EU' || document.checksum !== input.checksum) {
      throw new Error('Version is incomplete, out of scope, or does not match the reviewed checksum');
    }
    await client.query(`
      INSERT INTO index_releases (version, checksum, reviewer, rationale, effective_from) VALUES ($1, $2, $3, $4, $5)
    `, [input.version, input.checksum, reviewer, rationale, input.effectiveFrom]);
    return { version: input.version, status: 'approved' };
  });
}

export async function publishVersion(client, input) {
  const [operator, rationale] = operatorAction(input);
  if (!['promote', 'rollback'].includes(input.action) ||
      !Number.isSafeInteger(input.expectedGeneration) || input.expectedGeneration < 0 || !input.version) {
    throw new Error('Publication requires a version and the expected index generation');
  }
  return withLockedState(client, async (state) => {
    if (state.generation !== input.expectedGeneration) throw new Error('Index generation changed');
    if (state.version === input.version) throw new Error('Version is already active');
    const { rows: [release] } = await client.query(
      `SELECT first_published_at, EXISTS (
        SELECT 1 FROM index_vector_retirements WHERE version = $1
      ) AS vectors_retired FROM index_releases WHERE version = $1`,
      [input.version],
    );
    if (release?.vectors_retired) throw new Error('Release vectors have been retired');
    if (!release || (input.action === 'rollback' && !release.first_published_at)) {
      throw new Error('Version is not eligible for this publication action');
    }
    const generation = state.generation + 1;
    await client.query(
      'UPDATE index_state SET version = $1, generation = $2, published_at = now() WHERE singleton',
      [input.version, generation],
    );
    await client.query(
      'UPDATE index_releases SET first_published_at = COALESCE(first_published_at, now()) WHERE version = $1',
      [input.version],
    );
    await client.query(`
      INSERT INTO index_release_events (generation, action, previous_version, version, operator, rationale)
      VALUES ($1, $2, $3, $4, $5, $6)
    `, [generation, input.action, state.version, input.version, operator, rationale]);
    return { version: input.version, generation, action: input.action };
  });
}

export async function getIndexStatus(client, { date = null, jurisdiction = null, version = null } = {}) {
  const { rows: [state] } = await client.query(`
    WITH pending_official AS (
      SELECT CASE WHEN c.celex = $1 AND c.relationship = 'amends' THEN $2::date ELSE (
        SELECT min(d.publication_date) FROM regulatory_documents d WHERE d.discovery_celex = c.celex
      ) END AS publication_date
      FROM source_candidates c JOIN source_checks checked ON checked.id = c.last_check
      WHERE c.subject = '32024R1689' AND c.relationship IN ('amends', 'corrects', 'repeals')
        AND c.status = 'pending_review' AND checked.status = 'completed' AND checked.trigger_kind = 'official'
        AND NOT EXISTS (SELECT 1 FROM index_scope_withdrawals w WHERE w.celex = c.celex)
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(CASE WHEN jsonb_typeof(checked.detail->'provenance') = 'array'
            THEN checked.detail->'provenance' ELSE '[]'::jsonb END) AS entry
          WHERE entry->>'uri' = ANY(c.official_urls)
            AND entry->>'uri' LIKE 'https://publications.europa.eu/resource/%'
            AND entry->>'sha256' ~ '^[a-f0-9]{64}$'
        )
    )
    SELECT state.version, state.generation, state.published_at AS "lastPublishedAt",
      (SELECT r.version FROM index_releases r JOIN regulatory_documents d USING (version)
       WHERE $3::date IS NOT NULL AND d.jurisdiction = $4 AND r.first_published_at IS NOT NULL
         AND d.publication_date <= $3::date AND r.effective_from <= $3::date
         AND ($5::text IS NULL OR r.version = $5)
       ORDER BY (r.version = state.version) DESC,
         (SELECT max(e.generation) FROM index_release_events e WHERE e.version = r.version) DESC NULLS LAST,
         r.effective_from DESC, r.first_published_at DESC, r.version
       LIMIT 1) AS "resolvedVersion",
      (SELECT min(publication_date)::text FROM pending_official) AS "pendingOfficialSourceSince",
      EXISTS (SELECT 1 FROM pending_official WHERE publication_date IS NULL) AS "pendingOfficialSourceDateUnknown",
      (SELECT min(d.publication_date)::text FROM regulatory_documents d
       LEFT JOIN index_releases r USING (version)
       LEFT JOIN source_candidates c ON c.celex = d.discovery_celex
       WHERE r.first_published_at IS NULL AND c.status IS DISTINCT FROM 'rejected') AS "unpublishedCandidateSince",
      GREATEST(
        (SELECT max(checked_at) FROM source_checks
         WHERE trigger_kind = 'official' AND status = 'completed'),
        (SELECT max(checked_at) FROM source_snapshot_checks WHERE source_url = $6 AND status <> 'failed')
      ) AS "lastSuccessfulSourceCheckAt",
      (SELECT max(checked_at) FROM source_snapshot_checks WHERE source_url = $6 AND status <> 'failed') AS "lastSuccessfulSnapshotCheckAt",
      (SELECT max(checked_at) FROM source_checks WHERE trigger_kind = 'official' AND status = 'completed')
        AS "lastSuccessfulDiscoveryAt",
      (SELECT min(effective_from)::text FROM index_scope_withdrawals WHERE reversed_at IS NULL)
        AS "reviewedScopeWithdrawalEffectiveFrom",
      (SELECT status FROM source_snapshot_checks WHERE source_url = $6 ORDER BY checked_at DESC, id DESC LIMIT 1) = 'changed'
        AS "unresolvedSnapshotChange",
      (SELECT jsonb_build_object('status', status, 'finishedAt', finished_at, 'result', result)
       FROM index_refresh_runs WHERE kind = 'reconciliation' ORDER BY created_at DESC, id DESC LIMIT 1)
        AS "monthlyReconciliation"
    FROM index_state state WHERE singleton
  `, [amendment.celex, amendment.publication_date, date, jurisdiction, version, original.source.snapshot_url]);
  if (state && !date) delete state.resolvedVersion;
  return state;
}

export async function retireHistoricalVectors(client, input) {
  const [operator, rationale] = operatorAction(input);
  const { rows: [result] } = await client.query(
    'SELECT retire_historical_index_vectors($1, $2, $3) AS "retiredVectors"',
    [input.version, operator, rationale],
  );
  return { version: input.version, ...result };
}

export async function reviewScopeWithdrawal(client, input) {
  const [operator, rationale] = operatorAction(input);
  if (input.action === 'withdraw' && (!/^\d{4}-\d{2}-\d{2}$/.test(input.effectiveFrom) ||
      !/^[0-9a-f]{64}$/.test(input.checksum))) {
    throw new Error('Withdrawal requires a reviewed SHA-256 and an effective date');
  }
  return withLockedState(client, async (state) => {
    if (state.generation !== input.expectedGeneration) throw new Error('Index generation changed');
    if (input.action === 'withdraw') {
      const { rows: [lead] } = await client.query(`
        SELECT c.celex FROM source_candidates c JOIN source_checks s ON s.id = c.last_check
        WHERE c.celex = $1 AND c.subject = '32024R1689' AND c.relationship = 'repeals'
          AND c.status = 'pending_review' AND s.trigger_kind = 'official' AND s.status = 'completed'
          AND EXISTS (
            SELECT 1 FROM jsonb_array_elements(COALESCE(s.detail->'provenance', '[]'::jsonb)) entry
            WHERE entry->>'uri' = ANY(c.official_urls) AND entry->>'sha256' ~ '^[a-f0-9]{64}$'
          )
        FOR UPDATE OF c
      `, [input.celex]);
      if (!lead) throw new Error('An unrejected, verified official repeal lead is required');
      const { rowCount } = await client.query(`
        INSERT INTO index_scope_withdrawals (celex, effective_from, reviewed_sha256, reviewed_by, review_reason)
        SELECT $1, $2, $3, $4, $5 WHERE NOT EXISTS (
          SELECT 1 FROM index_scope_withdrawals WHERE reversed_at IS NULL
        ) ON CONFLICT (celex) DO NOTHING
      `, [input.celex, input.effectiveFrom, input.checksum, operator, rationale]);
      if (!rowCount) throw new Error('A reviewed withdrawal already exists');
    } else if (input.action === 'reverse-withdrawal') {
      const { rowCount } = await client.query(`
        UPDATE index_scope_withdrawals SET reversed_at = now(), reversed_by = $2, reversal_reason = $3
        WHERE celex = $1 AND reversed_at IS NULL
      `, [input.celex, operator, rationale]);
      if (!rowCount) throw new Error('No active reviewed withdrawal for this lead');
    } else {
      throw new Error('Unsupported withdrawal action');
    }
    return { celex: input.celex, action: input.action, generation: state.generation };
  });
}
