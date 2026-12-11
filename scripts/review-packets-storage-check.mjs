import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';
import handleReviewPackets from '../api/review-packets.js';
import { readReviewPackets } from '../lib/review-packets.js';
import { getIndexStatus } from '../lib/index-releases.js';
import { checkReviewReadPrivileges, grantReviewReads } from './review-read-privileges.mjs';

const ownerUrl = process.env.DATABASE_MIGRATION_URL;
if (!ownerUrl || !['127.0.0.1', 'localhost'].includes(new URL(ownerUrl).hostname)) {
  throw new Error('Review packet checks require an isolated local database');
}
const suffix = randomUUID().replaceAll('-', '');
const schema = `review_packets_${suffix}`;
const role = `review_read_${suffix}`;
const password = randomBytes(32).toString('hex');
const scopedUrl = new URL(ownerUrl);
scopedUrl.username = role;
scopedUrl.password = password;
const owner = new pg.Client({ connectionString: ownerUrl, connectionTimeoutMillis: 5000 });
const scoped = new pg.Client({ connectionString: scopedUrl.href, connectionTimeoutMillis: 5000 });
const checksum = 'a'.repeat(64);
let createdRole = false;
let createdSchema = false;
await owner.connect();

async function insertLead(celex, { status = 'pending_review', kind = 'official', provenance = true } = {}) {
  const check = randomUUID();
  const url = `https://publications.europa.eu/resource/celex/${celex}`;
  const links = [url, 'https://example.test/unverified'];
  const detail = { provenance: provenance ? [
    { uri: url, sha256: checksum },
    { uri: 'https://example.test/unverified', sha256: checksum },
    { uri: 'https://publications.europa.eu/resource/unrelated', sha256: checksum },
  ] : [] };
  await owner.query('INSERT INTO source_checks (id, trigger_kind, status, detail) VALUES ($1, $2, $3, $4)',
    [check, kind, 'completed', detail]);
  await owner.query(`
    INSERT INTO source_candidates (celex, subject, relationship, official_urls, first_check, last_check, status)
    VALUES ($1, '32024R1689', 'amends', $2, $3, $3, $4)
  `, [celex, links, check, status]);
}

const activeUrl = 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj/eng';
const stagedUrl = 'https://eur-lex.europa.eu/eli/reg/2099/1744/oj/eng';
async function insertExcerpt(version, provision, text, url, attribution = {}) {
  await owner.query(`
    INSERT INTO regulatory_passages (version, provision, title, source_text, source_url, applies_from,
      evidence_version, evidence_title, evidence_publication_date)
    VALUES ($1, $2, 'Synthetic fixture', $3, $4, NULL, $5, $6, $7)
  `, [version, provision, text, url, attribution.version ?? null, attribution.title ?? null, attribution.date ?? null]);
}

try {
  await owner.query(`CREATE SCHEMA ${schema}`);
  createdSchema = true;
  await owner.query(`SET search_path TO ${schema}, public`);
  const migrations = new URL('../migrations/', import.meta.url);
  for (const file of (await readdir(migrations)).filter((name) => /^\d+_.+\.sql$/.test(name) && !name.startsWith('001_')).sort()) {
    await owner.query(await readFile(new URL(file, migrations), 'utf8'));
  }
  const { rows: [{ sql }] } = await owner.query(
    "SELECT format('CREATE ROLE %I LOGIN NOINHERIT NOCREATEROLE NOCREATEDB NOREPLICATION PASSWORD %L', $1::text, $2::text) AS sql",
    [role, password],
  );
  await owner.query(sql);
  createdRole = true;
  await grantReviewReads(owner, schema, role);

  const withText = '32099R1744';
  const withoutText = '32099R1745';
  const rejected = '32099R1746';
  const approved = '32099R1747';
  const fixture = '32099R1748';
  const unverified = '32099R1749';
  await insertLead(withText);
  await insertLead(withoutText);
  await insertLead(rejected, { status: 'rejected' });
  await insertLead(approved, { status: 'approved' });
  await insertLead(fixture, { kind: 'fixture' });
  await insertLead(unverified, { provenance: false });

  for (const [version, url, date, celex] of [
    ['fixture-live', activeUrl, '2024-07-12', null],
    ['fixture-staged', stagedUrl, '2026-07-24', withText],
    ['fixture-future', stagedUrl, '2099-07-24', null],
    ['fixture-hidden', stagedUrl, '2026-07-24', rejected],
  ]) {
    await owner.query(`
      INSERT INTO regulatory_documents (version, checksum, jurisdiction, source_title, source_url,
        publication_date, discovery_celex)
      VALUES ($1, $2, 'EU', 'Synthetic fixture', $3, $4, $5)
    `, [version, checksum, url, date, celex]);
  }
  await insertExcerpt('fixture-live', 'art_01', 'Unchanged wording', activeUrl + '#art_1');
  await insertExcerpt('fixture-staged', 'art_01', 'Unchanged wording', activeUrl + '#art_1', {
    version: 'fixture-live', title: 'Synthetic fixture', date: '2024-07-12',
  });
  await insertExcerpt('fixture-live', 'art_02', 'Prior wording', activeUrl + '#art_2');
  await insertExcerpt('fixture-staged', 'art_02', 'New candidate wording', stagedUrl + '#art_2');
  await insertExcerpt('fixture-staged', 'art_03', 'x'.repeat(2000), stagedUrl + '#art_3');
  await insertExcerpt('fixture-staged', 'art_04', 'Untrusted candidate wording', 'https://example.test/not-official');
  await insertExcerpt('fixture-hidden', 'art_02', 'Rejected wording', stagedUrl + '#art_2');
  for (const provision of ['art_05', 'art_06', 'art_07', 'art_08', 'art_09', 'art_10', 'art_11']) {
    await insertExcerpt('fixture-staged', provision, 'More candidate wording', stagedUrl + `#${provision}`);
  }
  await owner.query(`
    INSERT INTO index_releases (version, checksum, reviewer, rationale, first_published_at, effective_from)
    VALUES ('fixture-live', $1, 'fixture', 'local', now(), '2024-07-12'),
           ('fixture-future', $1, 'fixture', 'local', now(), '2099-07-24')
  `, [checksum]);
  await owner.query("UPDATE index_state SET version = 'fixture-future', generation = 2, published_at = now()");
  await owner.query(`
    INSERT INTO index_release_events (generation, action, previous_version, version, operator, rationale)
    VALUES (2, 'promote', 'fixture-live', 'fixture-future', 'fixture', 'local')
  `);

  await scoped.connect();
  await scoped.query(`SET search_path TO ${schema}, public`);
  await checkReviewReadPrivileges(scoped, schema);
  await assert.rejects(scoped.query("UPDATE source_candidates SET status = 'approved'"), /permission denied/);
  await assert.rejects(scoped.query('SELECT embedding FROM regulatory_passages'), /permission denied/);
  await assert.rejects(scoped.query('SELECT initialize_pinned_index()'), /permission denied/);

  const leadOnly = await readReviewPackets(scoped, { celex: withoutText, limit: 1 });
  assert.equal(leadOnly.packets[0].stagedVersion, null);
  assert.deepEqual(leadOnly.packets[0].before, []);
  assert.deepEqual(leadOnly.packets[0].after, []);
  assert.deepEqual(leadOnly.packets[0].uncertainty, ['pending_operator_review', 'no_reviewed_staged_text']);
  assert.deepEqual(leadOnly.packets[0].provenance, [{
    uri: `https://publications.europa.eu/resource/celex/${withoutText}`, sha256: checksum,
  }]);
  assert.equal((await readReviewPackets(scoped, { celex: null, limit: 5 })).packets.length, 2);
  assert.equal((await readReviewPackets(scoped, { celex: null, limit: 1 })).hasMore, true);
  for (const celex of [rejected, approved, fixture, unverified]) {
    assert.deepEqual((await readReviewPackets(scoped, { celex, limit: 1 })).packets, []);
  }

  const auth = 'review-route-test-'.padEnd(36, 'x');
  const settings = {
    INDEX_REVIEW_READ_ENABLED: '1', INDEX_REVIEW_READ_SECRET: auth, INDEX_REVIEW_READ_PASSWORD: password,
    VERCEL_ENV: 'preview', DATABASE_URL_UNPOOLED: ownerUrl,
  };
  async function invoke(token) {
    const response = { setHeader() {}, end(body) { this.body = JSON.parse(body); } };
    await handleReviewPackets({
      method: 'GET', url: `/api/review-packets?celex=${withText}&limit=1`,
      headers: { authorization: `Bearer ${token}` },
    }, response, {
      env: settings,
      connect: async () => ({ query: scoped.query.bind(scoped), end: async () => {} }),
    });
    return response;
  }
  assert.equal((await invoke('bad-token')).statusCode, 401);
  const response = await invoke(auth);
  assert.equal(response.statusCode, 200);
  assert.equal(response.body.contract, 'index.review.v1');
  assert.match(response.body.asOf, /^\d{4}-\d{2}-\d{2}$/);
  assert.equal(response.body.activeVersion.version, 'fixture-live');
  assert.equal(response.body.activeVersion.checksum, checksum);
  const packet = response.body.packets[0];
  assert.equal(packet.stagedVersion.version, 'fixture-staged');
  assert.equal(packet.stagedVersion.effectiveFrom, null);
  assert.equal(packet.stagedVersion.checksum, checksum);
  assert.match(packet.checkedAt, /^\d{4}-\d{2}-\d{2}T.*Z$/);
  assert.deepEqual(packet.before.map((p) => p.provision), ['art_02']);
  assert.equal(packet.before[0].text, 'Prior wording');
  assert.equal(packet.before[0].indexVersion, 'fixture-live');
  assert.equal(packet.after[0].text, 'New candidate wording');
  assert.equal(packet.after[0].indexVersion, 'fixture-staged');
  assert.equal(packet.after.find((p) => p.provision === 'art_03').text.length, 1800);
  assert.equal(packet.after.find((p) => p.provision === 'art_03').truncated, true);
  assert.ok(packet.uncertainty.includes('comparison_capped'));
  assert.ok(packet.uncertainty.includes('invalid_evidence_origin'));
  assert.doesNotMatch(JSON.stringify(packet), /Unchanged wording|Untrusted candidate wording|Rejected wording|example\.test/);
  assert.equal((await owner.query("SELECT status FROM source_candidates WHERE celex = $1", [withText])).rows[0].status,
    'pending_review');
  let freshness = await getIndexStatus(owner);
  assert.equal(freshness.pendingOfficialSourceSince, '2026-07-24');
  assert.equal(freshness.pendingOfficialSourceDateUnknown, true);
  await owner.query("UPDATE source_candidates SET status = 'rejected' WHERE celex = ANY($1::text[])",
    [[withoutText, withText]]);
  freshness = await getIndexStatus(owner);
  assert.equal(freshness.pendingOfficialSourceSince, null, 'Fixture-only and unverified leads must not block answers');
  assert.equal(freshness.pendingOfficialSourceDateUnknown, false);
  const knownAmendment = '32026R1744';
  await insertLead(knownAmendment);
  freshness = await getIndexStatus(owner);
  assert.equal(freshness.pendingOfficialSourceSince, '2026-07-24', 'Verified dated lead blocks even without a staged document');
  assert.equal(freshness.pendingOfficialSourceDateUnknown, false);
  await owner.query("UPDATE source_candidates SET status = 'rejected' WHERE celex = $1", [knownAmendment]);
  freshness = await getIndexStatus(owner);
  assert.equal(freshness.pendingOfficialSourceSince, null);
  assert.equal(freshness.pendingOfficialSourceDateUnknown, false);
  console.log('Review packet authorization, official provenance, staged isolation, freshness gates, bounded comparison and denied writes passed');
} finally {
  await scoped.end().catch(() => {});
  try {
    if (createdSchema) await owner.query(`DROP SCHEMA ${schema} CASCADE`);
    if (createdRole) await owner.query(`DROP ROLE ${role}`);
  } finally {
    await owner.end();
  }
}
