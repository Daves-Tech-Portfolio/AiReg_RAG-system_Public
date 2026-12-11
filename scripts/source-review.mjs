import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import pg from 'pg';
import { discoverOfficial } from '../lib/discovery.js';
import { recordDiscovery, rejectCandidate } from '../lib/source-review.js';
import { recordSnapshotCheck } from '../lib/snapshot-monitor.js';
import { beginIndexTrace } from '../lib/telemetry.js';

const [action, ...args] = process.argv.slice(2);
const configuration = {
  'replay-fixture': 0, discover: 0, 'check-snapshot': 0, list: 0, reject: 3,
};
if (!Object.hasOwn(configuration, action) || args.length !== configuration[action]) {
  throw new Error('Usage: npm run source:review -- replay-fixture|discover|check-snapshot|list|reject <celex> <reviewer> <reason>');
}
const connectionString = process.env.SOURCE_REVIEW_DATABASE_URL || process.env.DATABASE_MIGRATION_URL;
if (!connectionString) throw new Error('SOURCE_REVIEW_DATABASE_URL or DATABASE_MIGRATION_URL is required');
if (action === 'replay-fixture' && !['127.0.0.1', 'localhost'].includes(new URL(connectionString).hostname)) {
  throw new Error('Discovery fixture replay requires an isolated local database');
}
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000, statement_timeout: 10000 });
await client.connect();
const telemetry = beginIndexTrace('index.source_review', randomUUID());
try {
  if (action === 'list') {
    const result = await client.query(`
      SELECT celex, subject, relationship, official_urls, status FROM source_candidates ORDER BY celex
    `);
    console.log(JSON.stringify(result.rows));
  } else if (action === 'check-snapshot') {
    const { source } = JSON.parse(await readFile(new URL('../fixtures/eu-ai-act-source.json', import.meta.url), 'utf8'));
    const result = await telemetry.stage('index.check_snapshot', () => recordSnapshotCheck(client, source));
    console.log(JSON.stringify({ ...result, traceId: telemetry.traceId }));
  } else if (action === 'reject') {
    console.log(JSON.stringify(await rejectCandidate(client, ...args)));
  } else {
    const kind = action === 'discover' ? 'official' : 'fixture';
    try {
      const batch = kind === 'official' ? await telemetry.stage('index.discover', discoverOfficial) : JSON.parse(await readFile(
        new URL('../fixtures/cellar-discovery.json', import.meta.url), 'utf8',
      ));
      const result = await telemetry.stage('index.record_discovery', () => recordDiscovery(client, batch, kind));
      console.log(JSON.stringify({ ...result, traceId: telemetry.traceId }));
    } catch (error) {
      await client.query(
        "INSERT INTO source_checks (id, trigger_kind, status, detail) VALUES ($1, $2, 'failed', $3)",
        [randomUUID(), kind, { error: 'discovery_failed' }],
      );
      throw error;
    }
  }
  await telemetry.finish('ok');
} catch (error) {
  await telemetry.finish('source_review_failed', true);
  throw error;
} finally {
  await client.end();
}
