import { grantReviewReads } from './review-read-privileges.mjs';
import { sourcePrReleaseRole } from './source-pr-prepare.mjs';

export async function grantSourcePrRelease(owner, schema) {
  if (!/^[a-z_][a-z0-9_]{0,62}$/.test(schema)) throw new Error('Invalid source review schema');
  const role = sourcePrReleaseRole;
  const target = `"${schema}"`;
  await grantReviewReads(owner, schema, role);
  await owner.query(`
    GRANT UPDATE (singleton, version, generation, published_at) ON ${target}.index_state TO ${role};
    GRANT INSERT (version, checksum, reviewer, rationale, effective_from),
      SELECT (checksum, reviewer, rationale) ON ${target}.index_releases TO ${role};
    GRANT UPDATE (first_published_at) ON ${target}.index_releases TO ${role};
    GRANT SELECT (action, version, operator, rationale), INSERT
      ON ${target}.index_release_events TO ${role};
    GRANT UPDATE (status) ON ${target}.source_candidates TO ${role};
    GRANT SELECT (embedding, embedding_model), UPDATE (embedding, embedding_model)
      ON ${target}.regulatory_passages TO ${role};
    GRANT SELECT (singleton, vector_count, payload_bytes), UPDATE (vector_count, payload_bytes)
      ON ${target}.index_vector_capacity TO ${role};
    GRANT SELECT (version) ON ${target}.index_vector_retirements TO ${role};
    GRANT EXECUTE ON FUNCTION ${target}.require_vector_capacity(integer, bigint) TO ${role};
  `);
}
