import { modelTraceHeaders, recordModelUsage } from './telemetry.js';
export const EMBEDDING_MODEL = 'text-embedding-3-small';
export const EMBEDDING_DIMENSIONS = 1536;

export async function embed(input, { timeoutMs = 8000 } = {}) {
  const key = process.env.WRANGLEAI_API_KEY;
  if (!key) throw new Error('Embeddings are not configured');
  const response = await fetch('https://gateway.wrangleai.com/v1/embeddings', {
    method: 'POST',
    headers: { authorization: `Bearer ${key}`, 'content-type': 'application/json', ...modelTraceHeaders() },
    redirect: 'error',
    signal: AbortSignal.timeout(timeoutMs),
    body: JSON.stringify({ model: EMBEDDING_MODEL, dimensions: EMBEDDING_DIMENSIONS, input }),
  });
  if (!response.ok) throw new Error(`Embedding provider returned HTTP ${response.status}`);
  const { data, usage } = await response.json();
  recordModelUsage(EMBEDDING_MODEL, usage, 'embeddings');
  if (!Array.isArray(data) || data.length !== input.length) throw new Error('Invalid embedding response');
  return input.map((_, index) => {
    const item = data.find((row) => row.index === index);
    if (!Array.isArray(item?.embedding) || item.embedding.length !== EMBEDDING_DIMENSIONS ||
        !item.embedding.every(Number.isFinite)) throw new Error('Invalid embedding vector');
    return JSON.stringify(item.embedding);
  });
}
