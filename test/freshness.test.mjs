import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evidenceFreshness } from '../lib/freshness.js';
const now = new Date('2026-12-09T12:00:00Z');
const state = { lastSuccessfulSnapshotCheckAt: '2026-12-09T00:00:00Z', lastSuccessfulDiscoveryAt: '2026-12-08T00:00:00Z' };
test('current evidence requires checks and pending review clearance, historical evidence retains date boundaries', () => {
  assert.equal(evidenceFreshness(state, {}, { now }).currentLawUsable, true);
  assert.equal(evidenceFreshness({}, {}, { now }).state, 'stale');
  const pending = { ...state, pendingOfficialSourceSince: '2026-07-27' };
  assert.equal(evidenceFreshness(pending, {}, { now }).reason, 'source_update_pending_review');
  assert.equal(evidenceFreshness(pending, { asOf: '2025-02-02' }, { now }).state, 'historical');
  assert.equal(evidenceFreshness({ ...state, pendingOfficialSourceDateUnknown: true }, {}, { now }).currentLawUsable, false);
  assert.equal(evidenceFreshness({ ...state, pendingOfficialSourceDateUnknown: true }, { asOf: '2025-02-02' }, { now }).currentLawUsable, true);
  assert.equal(evidenceFreshness({ ...state, reviewedScopeWithdrawalEffectiveFrom: '2025-01-01' }, { asOf: '2025-02-02' }, { now }).state, 'withdrawn');
});
