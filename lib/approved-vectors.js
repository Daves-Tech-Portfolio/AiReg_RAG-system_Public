import { embed, EMBEDDING_DIMENSIONS, EMBEDDING_MODEL } from './embedding.js';

export async function validatePreparedVectors(client, { version }) {
  const { rows: [counts] } = await client.query(`
    SELECT count(*)::int AS total,
      count(*) FILTER (WHERE embedding IS NULL OR embedding_model IS DISTINCT FROM $2)::int AS incomplete
    FROM regulatory_passages WHERE version = $1
  `, [version, EMBEDDING_MODEL]);
  if (!counts || counts.total < 1 || counts.total > 100 || counts.incomplete !== 0) {
    throw new Error('Prepared release does not have complete compatible embeddings');
  }
  return { totalPassages: counts.total };
}

// Called only after the merged review packet has been validated by the operator job.
export async function prepareReviewedVectors(client, { version, checksum }, { embedBatch = embed } = {}) {
  if (!version || !/^[0-9a-f]{64}$/.test(checksum)) throw new Error('Reviewed vector target is invalid');
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(21170, 2)');
    const { rows: [document] } = await client.query(`
      SELECT d.checksum, r.first_published_at
      FROM regulatory_documents d LEFT JOIN index_releases r USING (version)
      WHERE d.version = $1
    `, [version]);
    if (document?.checksum !== checksum) throw new Error('Reviewed vector target changed');

    const { rows: [{ total, incompatible }] } = await client.query(`
      SELECT count(*)::int AS total,
        count(*) FILTER (WHERE embedding IS NOT NULL AND embedding_model IS DISTINCT FROM $2)::int AS incompatible
      FROM regulatory_passages WHERE version = $1
    `, [version, EMBEDDING_MODEL]);
    if (total < 1 || total > 100 || incompatible) throw new Error('Reviewed passages exceed the preparation scope');
    const { rows } = await client.query(`
      SELECT provision, source_text FROM regulatory_passages
      WHERE version = $1 AND embedding IS NULL ORDER BY provision
    `, [version]);
    if (rows.some(({ source_text }) => Buffer.byteLength(source_text, 'utf8') > 16_000)) {
      throw new Error('Reviewed passage exceeds the embedding input limit');
    }
    if (rows.length && document.first_published_at) throw new Error('Reviewed vector target is already published');
    if (rows.length) await client.query('SELECT require_vector_capacity($1, 0)', [rows.length]);
    for (let offset = 0; offset < rows.length; offset += 8) {
      const batch = rows.slice(offset, offset + 8);
      const vectors = await embedBatch(batch.map((passage) => passage.source_text));
      if (!Array.isArray(vectors) || vectors.length !== batch.length) throw new Error('Reviewed embedding batch is incomplete');
      for (const [i, passage] of batch.entries()) {
        const vector = JSON.parse(vectors[i]);
        if (!Array.isArray(vector) || vector.length !== EMBEDDING_DIMENSIONS || !vector.every(Number.isFinite)) {
          throw new Error('Reviewed embedding vector is invalid');
        }
        const update = await client.query(`
          UPDATE regulatory_passages SET embedding = $3::vector, embedding_model = $4
          WHERE version = $1 AND provision = $2 AND embedding IS NULL AND source_text = $5
        `, [version, passage.provision, JSON.stringify(vector), EMBEDDING_MODEL, passage.source_text]);
        if (update.rowCount !== 1) throw new Error('Reviewed passage changed during preparation');
      }
    }
    await client.query('COMMIT');
    return { version, embeddedPassages: rows.length, totalPassages: total };
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
}
