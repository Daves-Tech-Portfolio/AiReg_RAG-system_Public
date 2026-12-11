import assert from 'node:assert/strict';
import { test } from 'node:test';

import { claimGroundingReason } from '../lib/claim-facts.js';

const literacy = {
  provision: 'art_4',
  text: 'Providers and deployers of AI systems shall take measures to ensure, to their best extent, a sufficient level of AI literacy of their staff.',
  appliesFrom: '2025-02-02',
};
const early = { provision: 'art_113/a', text: 'Chapters I and II shall apply from 2 February 2025;' };
const general = { provision: 'art_113/default', text: 'It shall apply from 2 August 2026.' };
const entryRule = {
  provision: 'art_113/entry-into-force',
  text: 'This Regulation shall enter into force on the twentieth day following that of its publication in the Official Journal of the European Union.',
  appliesFrom: '2024-08-01',
};
const replacement = {
  provision: 'art_113/a',
  text: 'Chapters I and II shall apply from 2 February 2025, with the exception of Article 5(1), points (h) and (i), and Article 5(2), (3), (4), (5), (6) and (7), which shall apply from 2 December 2026.',
};

test('accepts independently supported dates and original-edition applicability', () => {
  const citations = [literacy, early, general];
  const valid = [
    'The general application date is August 2, 2026.',
    'Article 4 falls in Chapter I and applies from 2025-02-02.',
    'Article 4 applies from 2 February 2025, earlier than the general application date.',
    'The general application date is 2 August 2026, whereas Chapter I applies from 2 February 2025.',
    'Providers and deployers must take measures to ensure sufficient AI literacy for relevant staff.',
    'Chapters I and II apply from 2 February 2025.',
  ];
  for (const claim of valid) assert.equal(claimGroundingReason(claim, citations), null, claim);
  assert.equal(claimGroundingReason(
    'The Regulation enters into force on the twentieth day following publication.', [entryRule],
  ), null);
});

test('rejects a supported calendar date used for a different legal event or rule', () => {
  const citations = [literacy, early, general, entryRule];
  const invalid = [
    ['The general application date is 2 February 2025.', 'contradictory_application_date'],
    ['The Regulation applies from 2 February 2025.', 'contradictory_application_date'],
    ['Article 4 applies from 2 February 2025, later than the general application date.', 'contradictory_application_date'],
    ['The Regulation enters into force on 2 August 2026.', 'unsupported_applicability_scope'],
    ['Article 4 applies from 2 August 2026.', 'unsupported_applicability_scope'],
    ['Chapter III applies from 2 February 2025.', 'unsupported_applicability_scope'],
    ['The Regulation enters into force on 1 August 2024.', 'unsupported_citation_date'],
    ['Article 4 applies from 2025-02-30.', 'unsupported_citation_date'],
  ];
  for (const [claim, reason] of invalid) assert.equal(claimGroundingReason(claim, citations), reason, claim);
  assert.equal(claimGroundingReason('Article 4 applies from 2 February 2025.', [literacy]), 'unsupported_citation_date');
  assert.equal(claimGroundingReason('Article 4 applies from 2 February 2025.', [early]), 'unsupported_applicability_scope');
});

test('validates supported original Article 4 operators and rejects shifted duty', () => {
  assert.equal(claimGroundingReason('Article 4 requires importers to ensure AI literacy.', [literacy]), 'unsupported_claim_role');
  assert.equal(claimGroundingReason('Only providers have the Article 4 AI literacy obligation.', [literacy]), 'unsupported_claim_role');
  assert.equal(claimGroundingReason('Deployers must take AI literacy measures for their staff.', [literacy]), null);
  assert.equal(claimGroundingReason(
    'Providers are not required to take measures to ensure AI literacy.', [literacy],
  ), 'unsupported_claim_role');
});

test('the replacement point separates general Chapter I timing from specified Article 5 provisions', () => {
  const citations = [literacy, replacement];
  assert.equal(claimGroundingReason('Article 4 applies from 2 February 2025.', citations), null);
  assert.equal(claimGroundingReason('The specified Article 5 provisions apply from 2 December 2026.', citations), null);
  assert.equal(claimGroundingReason('Article 5 applies from 2 December 2026.', citations), 'unsupported_applicability_scope');
  assert.equal(claimGroundingReason('Article 4 applies from 2 December 2026.', citations), 'unsupported_applicability_scope');
  assert.equal(claimGroundingReason('Chapter II applies from 2 December 2026.', citations), 'unsupported_applicability_scope');
});

test('recognizes indexed Annex III locators only for their matching point', () => {
  const infrastructure = {
    provision: 'anx_III/2',
    text: 'Critical infrastructure: safety components for road traffic.',
  };
  assert.equal(claimGroundingReason('Road traffic safety components fall under Annex III point 2.', [infrastructure]), null);
  assert.equal(claimGroundingReason('Road traffic safety components fall under Annex III point 20.', [infrastructure]),
    'unsupported_annex_classification');
  assert.equal(claimGroundingReason('Annex III point 2 and Annex III point 4 apply.', [infrastructure]),
    'unsupported_annex_classification');
});
