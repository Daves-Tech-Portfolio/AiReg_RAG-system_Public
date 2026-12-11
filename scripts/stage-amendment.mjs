import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import assert from 'node:assert/strict';
import pg from 'pg';
import { buildAmendedCandidate, candidateScope, verifyStoredCandidate } from '../lib/candidate-manifest.mjs';

const [originalPath, amendmentPack, ...extra] = process.argv.slice(2);
const connectionString = process.env.SOURCE_REVIEW_DATABASE_URL || process.env.DATABASE_MIGRATION_URL;
if (!originalPath || !amendmentPack || extra.length) {
  throw new Error('Usage: npm run index:stage-amendment -- <original.xhtml> <verified amendment pack>');
}
if (!connectionString || !['127.0.0.1', 'localhost'].includes(new URL(connectionString).hostname)) {
  throw new Error('Amendment staging is currently restricted to a local database');
}
const [originalSnapshot, amendmentSnapshot, verifiedComparison] = await Promise.all([
  readFile(originalPath),
  readFile(join(amendmentPack, 'raw/eu-ai-act-amendment-2026-1744-en.xhtml')),
  readFile(join(amendmentPack, 'expected-amendment.json')),
]);
const { candidate, passages } = buildAmendedCandidate(originalSnapshot, amendmentSnapshot, verifiedComparison);
const { version, checksum, source, discovery } = candidate;
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
await client.connect();
try {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(21170, 2)');
    const { rows: [lead] } = await client.query(`
      SELECT candidate.celex FROM source_candidates AS candidate
      JOIN source_checks AS checked ON checked.id = candidate.last_check
      WHERE candidate.celex = $1 AND candidate.subject = $2
        AND candidate.relationship = $3 AND candidate.status = 'pending_review'
        AND checked.trigger_kind = 'official' AND checked.status = 'completed'
        AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(checked.detail->'provenance', '[]'::jsonb)) AS entry
          WHERE entry->>'uri' = ANY(candidate.official_urls) AND entry->>'sha256' ~ '^[a-f0-9]{64}$'
        )
      FOR UPDATE OF candidate
    `, [source.celex, discovery.subject, discovery.relationship]);
    assert.ok(lead, 'A pending, verified official discovery lead is required');
    const { rowCount: existing } = await client.query(
      'SELECT 1 FROM regulatory_documents WHERE version = $1', [version],
    );
    if (!existing) {
      const estimatedBytes = Buffer.byteLength(JSON.stringify(passages));
      await client.query('SELECT require_vector_capacity(0, $1)', [estimatedBytes]);
      await client.query(`
        INSERT INTO regulatory_documents
          (version, checksum, jurisdiction, source_title, source_url, publication_date, discovery_celex)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
      `, [version, checksum, candidateScope.jurisdiction, candidate.documentTitle, source.url,
        source.publishedOn, lead.celex]);
      for (const p of passages) {
        await client.query(`
          INSERT INTO regulatory_passages
            (version, provision, title, source_text, source_url, applies_from,
             evidence_version, evidence_title, evidence_publication_date)
          VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
        `, [version, p.provision, p.title, p.text, p.url, p.appliesFrom,
          p.evidenceVersion, p.evidenceTitle, p.evidencePublishedOn]);
      }
    }
    await verifyStoredCandidate(client, candidate);
    await client.query('COMMIT');
    console.log(JSON.stringify({ version, checksum, effectiveFrom: candidate.indexEffectiveFrom,
      passages: passages.map(({ provision, evidenceVersion, url }) => ({ provision, evidenceVersion, url })),
      status: 'staged' }));
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
} finally {
  await client.end();
}
