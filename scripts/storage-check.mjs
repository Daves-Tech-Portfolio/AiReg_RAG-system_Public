import { randomUUID } from 'node:crypto';
import assert from 'node:assert/strict';
import pg from 'pg';

const connectionString = process.env.DATABASE_URL;
if (!connectionString) throw new Error('DATABASE_URL is required');

async function withConnection(check) {
  const client = new pg.Client({ connectionString, connectionTimeoutMillis: 5000 });
  await client.connect();
  try {
    return await check(client);
  } finally {
    await client.end();
  }
}

const id = randomUUID();
try {
  await withConnection(async (client) => {
    const { rows } = await client.query("SELECT '[1,2]'::vector <-> '[1,2]'::vector AS distance");
    assert.equal(rows[0].distance, 0);
    await client.query('INSERT INTO storage_probe (id) VALUES ($1)', [id]);
  });
  await withConnection(async (client) => {
    const { rows } = await client.query('SELECT id FROM storage_probe WHERE id = $1', [id]);
    assert.equal(rows[0]?.id, id);
  });
  console.log('Vector query and persistence across fresh database connections passed');
} finally {
  await withConnection((client) => client.query('DELETE FROM storage_probe WHERE id = $1', [id]));
}
