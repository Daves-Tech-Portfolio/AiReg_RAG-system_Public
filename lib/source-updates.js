/** Publication ledger projection for the Index UI. */
export async function listSourceUpdates(client, { before = null, limit = 10 } = {}) {
  const { rows } = await client.query(`
    SELECT e.generation, e.action, e.version, e.previous_version AS "previousVersion",
      e.occurred_at AS "publishedAt", r.effective_from::text AS "effectiveDate",
      d.source_title AS "sourceTitle", d.source_url AS "rootSourceUrl",
      COALESCE(changes.items, '[]'::jsonb) AS changes
    FROM index_release_events e
    JOIN index_releases r ON r.version = e.version
    JOIN regulatory_documents d ON d.version = e.version
    LEFT JOIN LATERAL (
      SELECT jsonb_agg(to_jsonb(change) ORDER BY change.provision) AS items
      FROM (
        SELECT COALESCE(next.provision, prior.provision) AS provision,
          CASE WHEN prior.provision IS NULL THEN 'added'
               WHEN next.provision IS NULL THEN 'removed' ELSE 'updated' END AS action,
          COALESCE(next.title, prior.title) AS title,
          next.source_url AS "sourceUrl", prior.source_url AS "previousSourceUrl",
          COALESCE(next.evidence_version, next.version) AS "sourceVersion",
          COALESCE(prior.evidence_version, prior.version) AS "previousSourceVersion"
        FROM (SELECT * FROM regulatory_passages WHERE version = e.version) next
        FULL JOIN (SELECT * FROM regulatory_passages WHERE version = e.previous_version) prior USING (provision)
        WHERE (next.source_text, next.title, next.source_url, next.applies_from,
               COALESCE(next.evidence_version, next.version))
          IS DISTINCT FROM
              (prior.source_text, prior.title, prior.source_url, prior.applies_from,
               COALESCE(prior.evidence_version, prior.version))
      ) change
    ) changes ON true
    WHERE ($1::integer IS NULL OR e.generation < $1::integer)
    ORDER BY e.generation DESC
    LIMIT $2
  `, [before, limit + 1]);
  const updates = rows.slice(0, limit);
  return { updates, nextBefore: rows.length > limit ? updates.at(-1).generation : null };
}
