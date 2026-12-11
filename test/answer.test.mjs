import assert from 'node:assert/strict';
import { test } from 'node:test';
import { answer, verifyAnswer } from '../lib/answer.js';
import { handleAnswer } from '../api/answer.js';

const evidence = [{ provision: 'art_113/a', version: 'original', url: 'https://example.test/#art_113',
  text: 'Chapters I and II shall apply from 2 February 2025;' }];
const draft = { status: 'answered', claims: [{ text: 'Chapters I and II apply from 2 February 2025.',
  citations: [1] }], assumptions: [] };

test('citations resolve to verified evidence and retain version', () => {
  const result = verifyAnswer(draft, evidence);
  assert.equal(result.status, 'answered');
  assert.deepEqual(result.claims[0].citations[0], {
    provision: 'art_113/a', version: 'original', url: evidence[0].url, quote: evidence[0].text,
  });
});

test('invalid references and unsupported conflict states fail closed', () => {
  const retries = [
    { ...draft, claims: [{ ...draft.claims[0], citations: [2] }] },
    { ...draft, claims: [{ ...draft.claims[0], citations: ['1'] }] },
    { ...draft, status: 'conflicting_evidence' },
    undefined,
  ];
  for (const output of retries) {
    const result = verifyAnswer(output, evidence);
    assert.equal(result.status, 'insufficient_evidence');
    assert.deepEqual(result.claims, []);
  }
});

test('unsupported scope and empty retrieval use no model calls', async () => {
  const unexpected = () => assert.fail('Unexpected downstream call');
  assert.equal((await answer({ jurisdiction: 'UK' }, { retrieve: unexpected, complete: unexpected })).reason, 'out_of_scope');
  assert.equal((await answer({ jurisdiction: 'EU' }, { retrieve: async () => [], complete: unexpected })).reason,
    'no_retrieved_evidence');
});

test('an unpublished change blocks current answers before invoking the model', async () => {
  const result = await answer({ jurisdiction: 'EU', query: 'What applies now?' }, {
    retrieve: async () => evidence,
    readStatus: async () => ({ unpublishedCandidateSince: '2026-07-24' }),
    complete: () => assert.fail('The model must not run for potentially stale evidence'),
  });
  assert.equal(result.reason, 'source_update_pending_review');
  assert.deepEqual(result.claims, []);
});

test('HTTP endpoint is opt-in and forwards only validated inputs', async () => {
  async function invoke(body, options, method = 'POST') {
    const response = {
      setHeader() {},
      end(value) { this.body = JSON.parse(value); },
    };
    await handleAnswer({ method, body, headers: { 'content-type': 'application/json' } }, response, options);
    return response;
  }
  const run = async (input) => {
    assert.equal(input.jurisdiction, 'EU');
    assert.equal(input.asOf, '2025-02-02');
    return verifyAnswer(draft, evidence);
  };
  const options = { run, enabled: true };
  assert.equal((await invoke({}, { ...options, enabled: false })).statusCode, 503);
  assert.equal((await invoke({ query: 'example', model: 'unexpected' }, options)).statusCode, 400);
  assert.equal((await invoke({ query: 'example', asOf: '2025-02-29' }, options)).statusCode, 400);
  assert.equal((await invoke({}, options, 'GET')).statusCode, 405);
  const result = await invoke({ query: 'When does it apply?', asOf: '2025-02-02' }, options);
  assert.equal(result.statusCode, 200);
  assert.equal(result.body.contract, 'index.answer.v1');
  assert.equal(result.body.status, 'answered');
});

test('enabled freshness checks abstain for current law and preserve explicit historical answers', async () => {
  const checks = {
    requireFreshness: true,
    now: () => new Date('2026-12-09T12:00:00Z'),
    retrieve: async () => evidence,
    readStatus: async () => ({
      lastSuccessfulSnapshotCheckAt: '2026-12-07T11:59:00Z',
      lastSuccessfulDiscoveryAt: '2026-12-08T00:00:00Z',
    }),
    complete: async () => ({ candidate: draft, model: 'fixture' }),
  };
  assert.equal((await answer({ jurisdiction: 'EU' }, checks)).reason, 'source_checks_stale');
  assert.equal((await answer({ jurisdiction: 'EU', asOf: '2025-02-02' }, checks)).status, 'answered');
  assert.equal((await answer({ jurisdiction: 'EU' }, {
    ...checks, readStatus: async () => ({ unresolvedSnapshotChange: true }),
  })).reason, 'source_update_pending_review');
});

test('clear EU AI Act date questions separate application from entry into force', async () => {
  const source = ['art_4', 'art_113/entry-into-force', 'art_113/default', 'art_113/a'].map((provision) => ({
    provision, version: '32024R1689-oj-en-2024-07-12', text: 'Fixture', url: 'https://example.test',
  }));
  const cases = [
    ['Does the requirement start on the general application date?', ['art_4', 'art_113/default', 'art_113/a']],
    ['How does the Regulation enter into force?', ['art_4', 'art_113/entry-into-force']],
    ['When does it enter into force and when does it apply?', source.map(({ provision }) => provision)],
  ];
  for (const [query, expected] of cases) {
    await answer({ query, jurisdiction: 'EU' }, {
      retrieve: async () => source,
      readStatus: async () => null,
      complete: async (_, selected) => {
        assert.deepEqual(selected.map(({ provision }) => provision), expected);
        return { candidate: { status: 'insufficient_evidence', claims: [], assumptions: [] }, model: 'fixture' };
      },
    });
  }
});

test('rejects a wrong general application date even when the answer also gives the correct date', () => {
  const original = '32024R1689-oj-en-2024-07-12';
  const passages = [
    { ...evidence[0], version: original },
    { ...evidence[0], provision: 'art_113/default', version: original, text: 'It shall apply from 2 August 2026.' },
  ];
  const baseline = { ...draft, claims: [
    { text: 'The overall general application date is 2026-08-02.', citations: [2] },
    { text: 'Chapter I applies earlier from 2 February 2025.', citations: [1] },
  ] };
  assert.equal(verifyAnswer(baseline, passages).status, 'answered');
  assert.equal(verifyAnswer({ ...baseline, claims: [
    ...baseline.claims,
    { text: 'The obligation begins on the general application date of 2 February 2025.', citations: [1] },
  ] }, passages).reason, 'contradictory_application_date');
});


test('a correct date in metadata cannot substitute for cited legal wording', () => {
  const literacy = { provision: 'art_4', version: 'original', url: 'https://example.test/#art_4', text: 'Providers and deployers shall ensure AI literacy.', appliesFrom: '2025-02-02' };
  const dated = { status: 'answered', claims: [{ text: 'Article 4 applies from February 2, 2025.', citations: [1] }], assumptions: [] };
  assert.equal(verifyAnswer(dated, [literacy]).reason, 'unsupported_citation_date');
  const supported = { ...dated, claims: [{ ...dated.claims[0], citations: [1, 2] }] };
  assert.equal(verifyAnswer(supported, [literacy, ...evidence]).status, 'answered');
});

test('an official pending lead with a known publication date blocks only affected dates', async () => {
  const options = {
    now: () => new Date('2026-12-09T12:00:00Z'),
    retrieve: async () => evidence,
    readStatus: async () => ({ pendingOfficialSourceSince: '2026-07-24' }),
  };
  const unavailable = { ...options, complete: () => assert.fail('A pending lead must block generation') };
  for (const asOf of [undefined, '2026-07-24', '2026-12-09']) {
    assert.equal((await answer({ jurisdiction: 'EU', asOf }, unavailable)).reason, 'source_update_pending_review');
  }
  const historical = await answer({ jurisdiction: 'EU', asOf: '2026-07-23' }, {
    ...options, complete: async () => ({ candidate: draft, model: 'fixture' }),
  });
  assert.equal(historical.status, 'answered');
});

test('an unresolved official lead of unknown publication date blocks current law only', async () => {
  const options = {
    now: () => new Date('2026-12-09T12:00:00Z'),
    retrieve: async () => evidence,
    readStatus: async () => ({ pendingOfficialSourceDateUnknown: true }),
  };
  for (const asOf of [undefined, '2026-12-09', '2026-12-10']) {
    const result = await answer({ jurisdiction: 'EU', asOf }, {
      ...options, complete: () => assert.fail('An undated official lead must block current-law generation'),
    });
    assert.equal(result.reason, 'source_update_pending_review');
  }
  const historical = await answer({ jurisdiction: 'EU', asOf: '2026-12-08' }, {
    ...options, complete: async () => ({ candidate: draft, model: 'fixture' }),
  });
  assert.equal(historical.status, 'answered');
});

test('clarification asks only for a supported missing field and never returns the model text', async () => {
  const draft = { status: 'clarification_required', claims: [], assumptions: [],
    missingField: 'profiling', question: 'untrusted text' };
  const fixture = { retrieve: async () => evidence, readStatus: async () => ({}),
    requireFreshness: false, complete: async () => ({ candidate: draft }) };
  const input = { query: 'Can the exception apply to our system?', jurisdiction: 'EU', asOf: '2025-02-02' };
  const answerWithGap = await answer(input, fixture);
  assert.equal(answerWithGap.status, 'clarification_required');
  assert.deepEqual(answerWithGap.clarification, {
    field: 'profiling', question: 'Does the system profile natural persons?',
  });
  assert.equal((await answer({ ...input, context: { profiling: 'no' } }, fixture)).reason,
    'invalid_model_output');
});

test('one citation repair reuses the same pinned evidence and keeps the original rejection on provider failure', async () => {
  const input = { query: 'When do Chapters I and II apply?', jurisdiction: 'EU', asOf: '2025-02-02' };
  const bad = { ...draft, claims: [{ ...draft.claims[0], citations: [99] }] };
  const options = { retrieve: async () => evidence, readStatus: async () => ({}),
    requireFreshness: false, repair: true };
  let calls = 0;
  const repaired = await answer(input, { ...options,
    complete: async (_, pinned, retry) => {
      calls++;
      assert.deepEqual(pinned, evidence);
      if (calls === 1) return { candidate: bad };
      assert.equal(retry.repairReason, 'invalid_citation');
      return { candidate: draft };
    },
  });
  assert.equal(calls, 2);
  assert.equal(repaired.status, 'answered');
  const failure = await answer(input, { ...options,
    complete: async (_, pinned, retry) => {
      if (retry) throw new Error('Model unavailable');
      return { candidate: bad };
    },
  });
  assert.equal(failure.reason, 'invalid_citation');
});

test('rejects an unsupported Annex point, early Article 50 date and reversal of a documentation duty', () => {
  const candidate = (text) => ({ status: 'answered', claims: [{ text, citations: [1] }], assumptions: [] });
  assert.equal(verifyAnswer(candidate('Credit scoring falls under Annex III point 2.'), evidence).reason,
    'unsupported_annex_classification');
  assert.equal(verifyAnswer(candidate('Article 50 applies from 2 February 2025.'), evidence).reason,
    'unsupported_applicability_scope');
  assert.equal(verifyAnswer(candidate('The provider does not need to document the assessment.'), [{
    ...evidence[0], provision: 'art_6/4', text: 'The provider shall document its assessment.',
  }]).reason, 'contradictory_documentation_requirement');
});

test('asks about a vendor relationship before making a model call when that fact controls Article 4', async () => {
  const result = await answer({
    jurisdiction: 'EU', asOf: '2025-02-02',
    query: 'Must our Article 4 measures cover our vendor staff?',
  }, {
    retrieve: async () => [{
      ...evidence[0], provision: 'art_4',
      text: 'Providers and deployers shall take measures covering persons using the systems on their behalf.',
    }],
    readStatus: async () => ({}), requireFreshness: false,
    complete: () => assert.fail('A recognized factual dependency does not need a model'),
  });
  assert.equal(result.clarification.field, 'useCase');
});

test('asks about control of input data only when Article 26(4) is present and the fact is missing', async () => {
  const input = { jurisdiction: 'EU', asOf: '2025-02-02',
    query: 'Are we responsible for input data representativeness under Article 26?' };
  const options = { retrieve: async () => [{
    ...evidence[0], provision: 'art_26/4', text: 'To the extent the deployer exercises control over the input data.',
  }], readStatus: async () => ({}), requireFreshness: false };
  const result = await answer(input, { ...options, complete: () => assert.fail('Resolved without generation') });
  assert.equal(result.clarification.field, 'controlsInputData');
  const resolved = await answer({ ...input, context: { controlsInputData: 'yes' } }, {
    ...options, complete: async () => ({ candidate: { status: 'insufficient_evidence', claims: [], assumptions: [] } }),
  });
  assert.equal(resolved.reason, 'insufficient_support');
});
