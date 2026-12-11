import { createHmac } from 'node:crypto';
import { isIP } from 'node:net';
import { database } from './search.js';

const limits = {
  lexical: { global: 120, visitor: 20 },
  vector: { global: 30, visitor: 5 },
  answer: { global: 12, visitor: 3 },
};

export async function admit(request, workload, { env = process.env, getDatabase = database } = {}) {
  const hosted = env.VERCEL_ENV === 'preview' || env.VERCEL_ENV === 'production';
  // Local fixtures and protected preview lexical checks require no model quota.
  if (!hosted || (env.VERCEL_ENV === 'preview' && workload === 'lexical')) return 'allowed';
  const secret = env.INDEX_ADMISSION_SECRET;
  const ip = request.headers?.['x-vercel-forwarded-for'];
  if (!limits[workload] || !secret || secret.length < 32 || typeof ip !== 'string' || !isIP(ip)) {
    return 'unavailable';
  }
  const caller = createHmac('sha256', secret).update(ip).digest('hex');
  const budget = limits[workload];
  try {
    const { rows: [result] } = await getDatabase().query(
      'SELECT admit_index_request($1, $2, $3, $4) AS admitted',
      [workload, caller, budget.global, budget.visitor],
    );
    return result?.admitted === true ? 'allowed' : 'limited';
  } catch {
    return 'unavailable';
  }
}
