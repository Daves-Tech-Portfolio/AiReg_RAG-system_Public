const yesNoUnknown = new Set(['yes', 'no', 'unknown']);

const options = {
  role: new Set(['provider', 'deployer', 'unknown']),
  stage: new Set(['development', 'testing', 'deployment', 'in_use', 'unknown']),
  highRisk: yesNoUnknown,
  profiling: yesNoUnknown,
  outputUsedInEU: yesNoUnknown,
  controlsInputData: yesNoUnknown,
  providesPublicServices: yesNoUnknown,
  aiInteractionObvious: yesNoUnknown,
  editorialReview: yesNoUnknown,
};

const questions = {
  role: 'Are you developing or supplying the system as a provider, or using it as a deployer?',
  useCase: 'What will the AI system do, and who will use or be affected by it?',
  stage: 'Is the system in development, testing, being deployed, or already in use?',
  highRisk: 'Has the system been classified as high-risk under the EU AI Act?',
  profiling: 'Does the system profile natural persons?',
  outputUsedInEU: 'Will the AI system’s output be used in the EU?',
  controlsInputData: 'Does your organisation control the input data used by this system?',
  providesPublicServices: 'Does your organisation provide public services in this use case?',
  aiInteractionObvious: 'Would it be obvious to a reasonably informed person that they are interacting with AI?',
  editorialReview: 'Is the text subject to human review or editorial control, with someone taking editorial responsibility for publication?',
};

export function parseAnswerContext(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const context = {};
  for (const [field, entry] of Object.entries(value)) {
    if (field === 'useCase') {
      if (typeof entry !== 'string' || !entry.trim() || entry.length > 300) return null;
      context.useCase = entry.trim();
    } else if (Object.hasOwn(options, field) && options[field].has(entry)) {
      context[field] = entry;
    } else {
      return null;
    }
  }
  return context;
}

export function clarificationFor(candidate, context) {
  if (candidate?.status !== 'clarification_required' ||
      !Array.isArray(candidate.claims) || candidate.claims.length ||
      !Array.isArray(candidate.assumptions) || candidate.assumptions.length) return null;
  const field = candidate.missingField;
  if (typeof field !== 'string' || !Object.hasOwn(questions, field) || (context?.[field] && context[field] !== 'unknown')) return null;
  return {
    status: 'clarification_required', reason: 'missing_scenario_fact',
    claims: [], assumptions: [], clarification: { field, question: questions[field] },
  };
}

// These conditions are evidenced by the selected provision. Only apply them
// to scenario questions where the missing fact changes the requested result.
export function focusedClarification(input, evidence) {
  const query = input.query ?? '';
  const context = input.context ?? {};
  const statesScenario = /\b(?:we|our|my|us|a\s+\w+\s+office|staff prepared)\b/i.test(query);
  if (!statesScenario) return null;
  const has = (provision, wording) => evidence.some(row =>
    row.provision === provision && wording.test(row.text));
  let field;
  if (/\b(?:article\s+4|AI literacy)\b/i.test(query) &&
      /\b(?:vendor|supplier|contractor|third.party)\b/i.test(query) &&
      !/\b(?:on (?:our|my) behalf|under (?:our|my) authority)\b/i.test(query) &&
      !context.useCase && has('art_4', /on their behalf/i)) {
    field = 'useCase';
  } else if (/\bAnnex\s+III\b/i.test(query) &&
      /\b(?:not high.risk|derogation|exception|conclusively clear|narrow preparatory task|narrow procedural task)\b/i.test(query) &&
      !/\b(?:does not profile|profiles natural persons|profiling of natural persons|no profiling)\b/i.test(query) &&
      (!context.profiling || context.profiling === 'unknown') &&
      has('art_6/3', /profiling of natural persons/i)) {
    field = 'profiling';
  } else if (/\b(?:third.country|outside the (?:EU|Union)|(?:only|solely) there)\b/i.test(query) &&
      /\b(?:scope|cover|article\s+2)\b/i.test(query) &&
      !/\boutput\b.{0,55}\b(?:EU|Union)\b/i.test(query) &&
      (!context.outputUsedInEU || context.outputUsedInEU === 'unknown') &&
      has('art_2/1', /output produced by the AI system is used in the Union/i)) {
    field = 'outputUsedInEU';
  } else if (/\b(?:inputs?|input data|training data|data)\b/i.test(query) &&
      /\b(?:representative|representativeness)\b/i.test(query) &&
      !/\b(?:can control|control the input|control over the input|do not control|have no control)\b/i.test(query) &&
      (!context.controlsInputData || context.controlsInputData === 'unknown') &&
      has('art_26/4', /exercises control over the input data/i)) {
    field = 'controlsInputData';
  } else if (/\bprivate\b/i.test(query) &&
      /\b(?:article\s+27|(?:fundamental rights|perform|conduct)\b.{0,45}\bassessment)\b/i.test(query) &&
      !/\b(?:public services?|public body|credit scoring|life insurance|health insurance)\b/i.test(query) &&
      (!context.providesPublicServices || context.providesPublicServices === 'unknown') &&
      has('art_27/1', /private entities providing public services/i)) {
    field = 'providesPublicServices';
  } else if (/\b(?:furnish|provide|supply)\b.{0,30}\binstructions\b/i.test(query) &&
      !/\b(?:we|our (?:company|business))\s+(?:are|is|act(?:s)? as)\s+(?:an?\s+)?(?:provider|deployer)\b/i.test(query) &&
      (!context.role || context.role === 'unknown') &&
      has('art_13/2', /instructions for use/i)) {
    field = 'role';
  } else if (/\binteract(?:ing|s)?\s+(?:directly\s+)?with\b/i.test(query) &&
      /\b(?:tell|notify|explicitly say|disclos)/i.test(query) &&
      !/\bobvious\b/i.test(query) && (!context.aiInteractionObvious || context.aiInteractionObvious === 'unknown') &&
      has('art_50/1', /unless this is obvious/i)) {
    field = 'aiInteractionObvious';
  } else if (/\b(?:public interest|public-interest)\b/i.test(query) &&
      /\b(?:text|article|news)\b/i.test(query) && /\bdisclos/i.test(query) &&
      !/\b(?:editorial control|editorial responsibility|human review)\b/i.test(query) &&
      (!context.editorialReview || context.editorialReview === 'unknown') &&
      has('art_50/4', /subjected to human review or editorial control/i)) {
    field = 'editorialReview';
  }
  if (field === 'useCase') return {
    status: 'clarification_required', reason: 'missing_scenario_fact', claims: [], assumptions: [],
    clarification: { field, question: 'Do the vendor staff operate or use the AI system on your organisation’s behalf?' },
  };
  return field ? clarificationFor({
    status: 'clarification_required', claims: [], assumptions: [], missingField: field,
  }, context) : null;
}
