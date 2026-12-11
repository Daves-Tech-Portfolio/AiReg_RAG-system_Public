import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';
import { runFixedEvidenceExperiment } from '../lib/answer-experiment.js';

const input = { query: 'When do Chapters I and II apply?', jurisdiction: 'EU', asOf: '2025-02-02' };
const evidence = [{
  provision: 'art_113/a', version: 'original', text: 'Chapters I and II shall apply from 2 February 2025.',
  title: 'Entry into force and application', url: 'https://eur-lex.europa.eu/eli/reg/2024/1689/oj#art_113',
}];
const firstClaim = {
  kind: 'exception_application', text: 'Chapters I and II apply from 2 February 2025.',
  support: [{ evidenceId: 1, quote: evidence[0].text }],
};
const accepted = { status: 'answered', claims: [firstClaim], assumptions: [] };
const audit = (coverage = 'complete', verdict = 'supported') => ({ coverage, claims: [{ id: 1, verdict }] });

function fake(responses, received) {
  return async (messages, options) => {
    const data = JSON.parse(messages[1].content);
    assert.equal(Object.hasOwn(data, 'expectedClaims'), false);
    assert.deepEqual(data.evidence.map(({ text }) => text), [evidence[0].text]);
    received.push({ data, options });
    const candidate = responses.shift();
    assert(candidate, 'Experiment exceeded its call budget');
    return { candidate, model: options.model ?? 'test-drafter', usage: { prompt_tokens: 50, completion_tokens: 10 } };
  };
}

test('current uses production synthesis and returns comparable stage metadata', async () => {
  const result = await runFixedEvidenceExperiment(input, evidence, {
    mode: 'current', currentComplete(query, selected) {
      assert.equal(query.query, input.query);
      assert.deepEqual(selected, evidence);
      return { candidate: { status: 'answered', claims: [{ text: firstClaim.text, citations: [1] }], assumptions: [] },
        model: 'test-current' };
    },
  });
  assert.equal(result.status, 'answered');
  assert.equal(result.experiment.calls[0].model, 'test-current');
  assert.equal(result.experiment.repairUsed, false);
  assert.equal(result.experiment.repairPolicy, 'serving');
});

test('current preserves serving repair while single_pass is an explicitly different control', async () => {
  for (const mode of ['current', 'single_pass']) {
    const requests = [];
    const result = await runFixedEvidenceExperiment(input, evidence, {
      mode, currentComplete(_query, selected, options) {
        assert.deepEqual(selected, evidence);
        requests.push(options);
        const date = options.repairReason ? '2 February 2025' : '2 February 2026';
        return { candidate: { status: 'answered',
          claims: [{ text: `Chapters I and II apply from ${date}.`, citations: [1] }], assumptions: [] } };
      },
    });
    assert.equal(result.status, mode === 'current' ? 'answered' : 'insufficient_evidence');
    assert.equal(requests.length, mode === 'current' ? 2 : 1);
    assert.equal(result.experiment.repairUsed, mode === 'current');
    if (mode === 'current') {
      assert.equal(requests[1].repairReason, 'unsupported_citation_date');
      assert.deepEqual(result.experiment.calls.map(call => call.stage), ['draft', 'repair']);
    }
  }
});

test('a failed serving repair preserves the first safe rejection and stops after two calls', async () => {
  let calls = 0;
  const result = await runFixedEvidenceExperiment(input, evidence, {
    mode: 'current', currentComplete() {
      if (++calls === 2) throw new Error('private provider body');
      return { candidate: { status: 'answered', claims: [{
        text: 'Chapters I and II apply from 2 February 2026.', citations: [1],
      }], assumptions: [] } };
    },
  });
  assert.equal(calls, 2);
  assert.equal(result.status, 'insufficient_evidence');
  assert.equal(result.reason, 'unsupported_citation_date');
  assert.equal(result.experiment.calls[1].outcome, 'provider_unavailable');
  assert.doesNotMatch(JSON.stringify(result), /private provider body/);
});

test('structured requires a verbatim cited quote and retains server-owned citation metadata', async () => {
  const seen = [];
  const pass = await runFixedEvidenceExperiment(input, evidence, { mode: 'structured', call: fake([accepted], seen) });
  assert.equal(pass.status, 'answered');
  assert.equal(pass.claims[0].citations[0].url, evidence[0].url);
  assert.equal(pass.experiment.calls.length, 1);
  const badQuote = { ...firstClaim, support: [{ evidenceId: 1, quote: 'Chapters I and II are already in force.' }] };
  const fail = await runFixedEvidenceExperiment(input, evidence, {
    mode: 'structured', call: fake([{ ...accepted, claims: [badQuote] }], []),
  });
  assert.equal(fail.reason, 'invalid_structured_draft');
  assert.deepEqual(fail.claims, []);
});

test('verification separates support and coverage, repairs at most once, and rechecks the repair', async () => {
  const seen = [];
  const result = await runFixedEvidenceExperiment(input, evidence, {
    mode: 'verified_repair', verifierModel: 'test-auditor',
    call: fake([accepted, audit('complete', 'unsupported'), accepted, audit()], seen),
  });
  assert.equal(result.status, 'answered');
  assert.deepEqual(result.experiment.calls.map(({ stage }) => stage), ['draft', 'verify', 'repair', 'reverify']);
  assert.equal(result.experiment.repairUsed, true);
  assert.equal(seen[1].options.model, 'test-auditor');
  assert.equal(seen[3].options.maxTokens, 450);
  assert.deepEqual(seen[2].data.review, {
    reason: 'independent_claim_rejected', coverage: 'complete', claims: [{ id: 1, verdict: 'unsupported' }],
  });

  const staysIncomplete = await runFixedEvidenceExperiment(input, evidence, {
    mode: 'verified_repair', call: fake([accepted, audit('incomplete'), accepted, audit('incomplete')], []),
  });
  assert.equal(staysIncomplete.reason, 'independent_coverage_incomplete');
  assert.equal(staysIncomplete.experiment.calls.length, 4);
  assert.deepEqual(staysIncomplete.claims, []);
});

test('malformed or unavailable verifier fails closed and scope abstentions are unbilled', async () => {
  const malformed = await runFixedEvidenceExperiment(input, evidence, {
    mode: 'verified_repair', call: fake([accepted, { coverage: 'complete', claims: [] }], []),
  });
  assert.equal(malformed.reason, 'invalid_independent_verification');
  assert.equal(malformed.experiment.calls.length, 2);

  const unavailable = await runFixedEvidenceExperiment(input, evidence, {
    mode: 'verified_repair', call: async () => { throw new Error('unexpected sensitive provider body'); },
  });
  assert.equal(unavailable.reason, 'experimental_provider_unavailable');
  assert.doesNotMatch(JSON.stringify(unavailable), /sensitive/);
  const result = await runFixedEvidenceExperiment({ ...input, jurisdiction: 'UK' }, evidence, {
    mode: 'verified_repair', call: async () => assert.fail('Out of scope used a model'),
  });
  assert.equal(result.reason, 'out_of_scope');
  assert.deepEqual(result.experiment.calls, []);
});

test('fixed-evidence stdin opts into metadata without changing the old output', () => {
  const scoped = { input: { ...input, jurisdiction: 'UK' }, evidence };
  for (const synthesis of [undefined, 'verified_repair']) {
    const child = spawnSync(process.execPath, ['scripts/answer-fixed-evidence.mjs'], {
      input: JSON.stringify({ ...scoped, synthesis }), encoding: 'utf8',
    });
    assert.equal(child.status, 0, child.stderr);
    const result = JSON.parse(child.stdout);
    assert.equal(result.reason, 'out_of_scope');
    assert.equal(result.experiment?.mode, synthesis);
  }
});

test('fixed-evidence runner forwards a longer budget and records deadline expiry', async (t) => {
  const previous = process.env.INDEX_EXPERIMENT_TIMEOUT_MS;
  process.env.INDEX_EXPERIMENT_TIMEOUT_MS = '60000';
  t.after(() => {
    if (previous === undefined) delete process.env.INDEX_EXPERIMENT_TIMEOUT_MS;
    else process.env.INDEX_EXPERIMENT_TIMEOUT_MS = previous;
  });
  let timeout;
  const result = await runFixedEvidenceExperiment(input, evidence, {
    mode: 'current',
    currentComplete(_query, _selected, options) {
      timeout = options.timeout;
      throw new DOMException('Test deadline expired', 'TimeoutError');
    },
  });
  assert.equal(timeout, 60000);
  assert.equal(result.experiment.calls[0].outcome, 'provider_timeout');
  assert.equal(result.status, 'insufficient_evidence');
});

test('the evaluation output cap and evidence selection are measured separately', async (t) => {
  const previous = process.env.INDEX_EXPERIMENT_OUTPUT_TOKENS;
  process.env.INDEX_EXPERIMENT_OUTPUT_TOKENS = '8192';
  t.after(() => {
    if (previous === undefined) delete process.env.INDEX_EXPERIMENT_OUTPUT_TOKENS;
    else process.env.INDEX_EXPERIMENT_OUTPUT_TOKENS = previous;
  });
  const overflow = { ...evidence[0], provision: 'art_2', text: 'Oversized evidence.' };
  const result = await runFixedEvidenceExperiment(input, [...evidence, overflow], {
    mode: 'current',
    contextBudget: { limit: 10, unit: 'test_tokens', measure: () => 10 },
    currentComplete(_query, selected, options) {
      assert.equal(options.maxTokens, 8192);
      assert.deepEqual(selected, evidence);
      return {
        candidate: accepted, model: 'test', finishReason: 'stop', parseStatus: 'parsed',
        usage: { completion_tokens: 101, reasoning_tokens: 43 },
      };
    },
  });
  assert.equal(result.experiment.calls[0].finishReason, 'stop');
  assert.equal(result.experiment.calls[0].usage.reasoning_tokens, 43);
  assert.deepEqual(result.experiment.evidenceBudget.omitted, [{
    provision: 'art_2', version: overflow.version, reason: 'context_budget',
  }]);
});
