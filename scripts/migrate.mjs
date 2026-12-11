import { readFile, readdir } from 'node:fs/promises';
import pg from 'pg';

const connectionString = process.env.DATABASE_MIGRATION_URL;
if (!connectionString) throw new Error('DATABASE_MIGRATION_URL is required');
const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });
await client.connect();
try {
  await client.query('BEGIN');
  try {
    await client.query('SELECT pg_advisory_xact_lock(21170, 1)');
    const directory = new URL('../migrations/', import.meta.url);
    const migrations = (await readdir(directory)).filter((file) => /^\d+_.+\.sql$/.test(file)).sort();
    await client.query('CREATE TABLE IF NOT EXISTS index_schema_migrations (name text PRIMARY KEY)');
    const { rows } = await client.query('SELECT name FROM index_schema_migrations');
    const applied = new Set(rows.map((row) => row.name));
    for (const file of migrations) {
      if (applied.has(file)) continue;
      await client.query(await readFile(new URL(file, directory), 'utf8'));
      await client.query('INSERT INTO index_schema_migrations (name) VALUES ($1)', [file]);
    }
    await client.query('COMMIT');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  }
  console.log('Foundation migration applied');
} finally {
  await client.end();
}
