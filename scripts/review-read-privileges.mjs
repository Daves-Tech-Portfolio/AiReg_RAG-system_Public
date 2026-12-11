export const sourcePrReadRole = 'aireg_source_pr_read';

export const reviewReadColumns = {
  index_state: ['singleton', 'version', 'generation'],
  index_release_events: ['generation', 'previous_version'],
  index_releases: ['version', 'effective_from', 'first_published_at'],
  index_scope_withdrawals: ['effective_from', 'reversed_at'],
  source_candidates: ['celex', 'subject', 'relationship', 'status', 'official_urls', 'last_check'],
  source_snapshot_checks: ['id', 'source_url', 'checked_at', 'status', 'observed_sha256'],
  source_checks: ['id', 'status', 'trigger_kind', 'checked_at', 'detail'],
  regulatory_documents: ['version', 'checksum', 'source_url', 'publication_date', 'jurisdiction', 'discovery_celex', 'source_title'],
  regulatory_passages: ['version', 'provision', 'title', 'source_text', 'source_url', 'evidence_version',
    'evidence_publication_date', 'applies_from', 'evidence_title'],
};

const writableTables = [...Object.keys(reviewReadColumns), 'source_review_events',
  'index_refresh_runs', 'index_vector_capacity', 'index_vector_retirements', 'index_admission_counts'];

function identifier(value) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(value)) throw new Error('Invalid database identifier');
  return `"${value}"`;
}

export async function grantReviewReads(owner, schema, role) {
  const qualifiedSchema = identifier(schema);
  const quotedRole = identifier(role);
  await owner.query(`GRANT USAGE ON SCHEMA ${qualifiedSchema} TO ${quotedRole}`);
  for (const [table, columns] of Object.entries(reviewReadColumns)) {
    await owner.query(`GRANT SELECT (${columns.map(identifier).join(', ')})
      ON ${qualifiedSchema}.${identifier(table)} TO ${quotedRole}`);
  }
}

export async function checkReviewReadPrivileges(client, schema) {
  const { rows } = await client.query(`
    SELECT table_name,
      has_table_privilege(current_user, table_name, 'DELETE, TRUNCATE, TRIGGER') AS table_write,
      has_any_column_privilege(current_user, table_name, 'INSERT, UPDATE, REFERENCES') AS column_write
    FROM unnest($1::text[]) table_name
  `, [writableTables.map((table) => `${identifier(schema)}.${identifier(table)}`)]);
  const { rows: [settings] } = await client.query(`
    SELECT has_schema_privilege(current_user, $1, 'CREATE') AS schema_create,
      has_function_privilege(current_user, $2, 'EXECUTE') AS retire_vectors,
      has_function_privilege(current_user, $3, 'EXECUTE') AS bootstrap
  `, [schema, `${identifier(schema)}.retire_historical_index_vectors(text,text,text)`,
    `${identifier(schema)}.initialize_pinned_index()`]);
  if (rows.some((row) => row.table_write || row.column_write) || settings.schema_create ||
      settings.retire_vectors || settings.bootstrap) {
    throw new Error('Review role has write access');
  }
}
