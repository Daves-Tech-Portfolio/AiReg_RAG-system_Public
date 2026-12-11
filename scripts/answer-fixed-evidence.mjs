import { readFileSync } from 'node:fs';
import { answer } from '../lib/answer.js';
import { runFixedEvidenceExperiment, SYNTHESIS_MODES } from '../lib/answer-experiment.js';

// An offline evaluation entry point. The production API chooses its own
// evidence from the active Index and never accepts these caller inputs.
const { input, evidence, synthesis } = JSON.parse(readFileSync(0, 'utf8'));
const rawBudget = process.env.INDEX_EXPERIMENT_EVIDENCE_TOKENS;
const tokenBudget = rawBudget === undefined ? undefined : Number(rawBudget);
if (tokenBudget !== undefined && (!['current', 'single_pass'].includes(synthesis) || !Number.isInteger(tokenBudget) ||
    tokenBudget < 1 || tokenBudget > 32768)) throw new Error('Invalid experimental evidence token budget');
if ((synthesis !== undefined && !SYNTHESIS_MODES.includes(synthesis)) ||
    !input || typeof input.query !== 'string' || input.query.length > 800 ||
    !Array.isArray(evidence) || evidence.length > (tokenBudget === undefined ? 5 : 20) ||
    !evidence.every((passage) => ['provision', 'version', 'text', 'url', 'title'].every(
      (field) => typeof passage?.[field] === 'string' && passage[field].length > 0,
    ))) {
  throw new Error('Invalid fixed answer evidence fixture');
}
let contextBudget;
if (tokenBudget !== undefined) {
  const { getEncoding } = await import('js-tiktoken');
  const encoding = getEncoding('o200k_base');
  contextBudget = {
    limit: tokenBudget, unit: 'o200k_base_tokens',
    measure: (value) => encoding.encode(value, [], []).length,
  };
}
const result = synthesis !== undefined
  ? await runFixedEvidenceExperiment(input, evidence, { mode: synthesis, contextBudget })
  : await answer(input, {
    retrieve: async () => evidence,
    // Fixed evidence already pins the edition. Live freshness is tested through HTTP.
    readStatus: async () => ({}),
    requireFreshness: false,
  });
console.log(JSON.stringify(result));
