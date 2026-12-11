import { chinaArticles, japanArticles, uaeArticles, australiaGuidance, nistFunctions, saudiArticles, indiaSections } from '../lib/international-evidence.mjs';
import { execFileSync } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import pg from 'pg';
import { europeanSections, usCodeSection, usCodeSection45, parsePinnedSource, digest, passageProfile } from '../lib/staged-corpus.mjs';

import { approvedCanonical, approvedCapture, ukEnactedSections, councilTreatyArticles, singaporePdpaSections } from '../lib/global-sources.mjs';

function pdf(parser, mode = '-layout') {
  return (snapshot, source) => parser(execFileSync('pdftotext', [mode, '-nopgbrk', '-', '-'], {
    input: snapshot, encoding: 'utf8', timeout: 10_000, maxBuffer: 2_000_000,
  }), source);
}

const [manifestPath, snapshotDirectory, ...extra] = process.argv.slice(2);
const binding = process.env.AIREG_CORPUS_STAGE_DATABASE_URL;
if (!manifestPath || !snapshotDirectory || extra.length || !binding) {
  throw new Error('Supply a source manifest, protected snapshots directory and the local staging database binding');
}
const target = new URL(binding);
if (!['postgres:', 'postgresql:'].includes(target.protocol) ||
    !['127.0.0.1', 'localhost'].includes(target.hostname) ||
    target.pathname !== '/aireg_corpus_stage' || target.search || target.hash) {
  throw new Error('The corpus importer requires a dedicated local aireg_corpus_stage database');
}

const parsers = {
  'eu-oj': europeanSections, 'uscode-45': usCodeSection45, 'uscode-section': usCodeSection,
  'sa-pdpl-pdf': pdf(saudiArticles), 'in-dpdp-pdf': pdf(indiaSections, '-raw'),
  'cn-cac-html': chinaArticles, 'jp-ppc-pdf': pdf(japanArticles), 'ae-pdpl-pdf': pdf(uaeArticles),
  'au-oaic-guidance-html': australiaGuidance, 'nist-rmf-pdf': pdf(nistFunctions),
  'uk-enacted-xml': ukEnactedSections, 'sg-act-pdf': pdf(singaporePdpaSections), 'coe-treaty-pdf': pdf(councilTreatyArticles),
};
const { profile, purpose, sources: registeredSources } = JSON.parse(await readFile(manifestPath, "utf8"));
const manifest = { profile, purpose, sources: registeredSources };
if (manifest.profile !== passageProfile || !manifest.sources?.length ||
    new Set(manifest.sources.map(source => source.id)).size !== manifest.sources.length) {
  throw new Error('Invalid starter corpus manifest');
}
manifest.sources.sort((a, b) => a.id.localeCompare(b.id, 'en'));
const members = [];
const sources = [];
for (const source of manifest.sources) {
  const extract = Object.hasOwn(parsers, source.format) && parsers[source.format];
  const canonical = new URL(source.canonicalUrl);
  const capture = new URL(source.captureUrl);
  const hosts = source.format === 'eu-oj' ? ['eur-lex.europa.eu', 'publications.europa.eu']
    : source.format.startsWith('uscode-') ? ['www.govinfo.gov'] : null;
  const authentic = hosts ? [canonical, capture].every(link => link.protocol === 'https:' &&
    hosts.includes(link.hostname) && !link.username && !link.password && !link.port && !link.hash)
    : approvedCapture(source.format, capture) && approvedCanonical(source.format, canonical, capture);
  if (!extract || !authentic || !/^[a-z0-9][a-z0-9-]*$/.test(source.id) || !/^[a-z0-9][a-z0-9.-]*$/.test(source.file) ||
      !/^[a-f0-9]{64}$/.test(source.sha256) || !Number.isSafeInteger(source.bytes) || source.bytes > 5_000_000) {
    throw new Error('Invalid pinned source record');
  }
  const candidate = parsePinnedSource(await readFile(join(snapshotDirectory, source.file)), source, extract);
  members.push(...candidate.members);
  sources.push({ id: source.id, sections: candidate.counts, passages: candidate.members.length });
}
const payloads = [...new Map(members.map(({ payloadHash, text }) => [payloadHash, { payloadHash, text }])).values()];
const { sources: records } = manifest;
const releaseId = digest(JSON.stringify({ profile: passageProfile, records, members: members.map(({ text, ...row }) => row) }));

const client = new pg.Client({ connectionString: binding, connectionTimeoutMillis: 5_000, statement_timeout: 15_000 });
await client.connect();
try {
  await client.query('BEGIN');
  await client.query('SELECT pg_advisory_xact_lock(21170, 30)');
  const { rows: [guard] } = await client.query(`
    SELECT current_database() AS name, to_regclass('public.index_state') AS serving
  `);
  if (guard.name !== 'aireg_corpus_stage' || guard.serving) throw new Error('Unsafe corpus staging database');
  await client.query(`
    CREATE SCHEMA IF NOT EXISTS corpus_stage;
    CREATE TABLE IF NOT EXISTS corpus_stage.release (
      id text PRIMARY KEY, source_manifest jsonb NOT NULL, staged_at timestamptz NOT NULL DEFAULT now()
    );
    CREATE TABLE IF NOT EXISTS corpus_stage.payload (
      hash text PRIMARY KEY, body text NOT NULL
    );
    CREATE TABLE IF NOT EXISTS corpus_stage.membership (
      release_id text NOT NULL REFERENCES corpus_stage.release,
      source_id text NOT NULL, locator text NOT NULL, kind text NOT NULL,
      ordinal integer NOT NULL CHECK (ordinal > 0), citation_url text NOT NULL,
      payload_hash text NOT NULL REFERENCES corpus_stage.payload,
      PRIMARY KEY (release_id, source_id, locator, ordinal)
    )
  `);
  const release = await client.query(`
    INSERT INTO corpus_stage.release (id, source_manifest) VALUES ($1, $2) ON CONFLICT DO NOTHING
  `, [releaseId, JSON.stringify(manifest)]);
  const inserted = await client.query(`
    INSERT INTO corpus_stage.payload (hash, body)
    SELECT "payloadHash", text FROM jsonb_to_recordset($1::jsonb) AS p("payloadHash" text, text text)
    ON CONFLICT DO NOTHING
  `, [JSON.stringify(payloads)]);
  // Read back the canonical payloads before linking them. A stale or altered row
  // with a matching key must never silently change a stored citation.
  const { rows: [payloadCheck] } = await client.query(`
    SELECT count(*)::int AS valid
    FROM jsonb_to_recordset($1::jsonb) AS p("payloadHash" text, text text)
    JOIN corpus_stage.payload AS stored ON stored.hash = p."payloadHash" AND stored.body = p.text
  `, [JSON.stringify(payloads)]);
  if (payloadCheck.valid !== payloads.length) throw new Error('Stored payload failed exact-text verification');
  await client.query(`
    INSERT INTO corpus_stage.membership
    SELECT $1, "sourceId", locator, kind, ordinal, url, "payloadHash"
    FROM jsonb_to_recordset($2::jsonb) AS m(
      "sourceId" text, locator text, kind text, ordinal integer, url text, "payloadHash" text
    ) ON CONFLICT DO NOTHING
  `, [releaseId, JSON.stringify(members)]);
  const { rows: [membershipCheck] } = await client.query(`
    SELECT count(*)::int AS valid,
      (SELECT count(*)::int FROM corpus_stage.membership WHERE release_id = $1) AS total,
      (SELECT source_manifest = $3::jsonb FROM corpus_stage.release WHERE id = $1) AS exact_manifest
    FROM jsonb_to_recordset($2::jsonb) AS m(
      "sourceId" text, locator text, kind text, ordinal integer, url text, "payloadHash" text
    ) JOIN corpus_stage.membership AS stored ON stored.release_id = $1 AND stored.source_id = m."sourceId"
      AND stored.locator = m.locator AND stored.ordinal = m.ordinal AND stored.kind = m.kind
      AND stored.citation_url = m.url AND stored.payload_hash = m."payloadHash"
  `, [releaseId, JSON.stringify(members), JSON.stringify(manifest)]);
  if (!membershipCheck.exact_manifest || membershipCheck.valid !== members.length ||
      membershipCheck.total !== members.length) throw new Error('Stored release failed citation verification');
  await client.query('COMMIT');
  console.log(JSON.stringify({
    status: release.rowCount ? 'staged' : 'already_staged', releaseId, sources,
    passages: members.length, uniquePayloads: payloads.length, newPayloads: inserted.rowCount,
  }, null, 2));
} catch (error) {
  await client.query('ROLLBACK');
  throw error;
} finally {
  await client.end();
}
