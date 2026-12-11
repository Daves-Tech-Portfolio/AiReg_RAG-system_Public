/** Eligibility for claims about law at the requested date; evidence remains inspectable. */
export function evidenceFreshness(state, input, { now = new Date(), requireChecks = true } = {}) {
  const today = now.toISOString().slice(0, 10);
  const asOf = input.asOf ?? today;
  const result = (status, usable, reason) => ({ state: status, currentLawUsable: usable, asOf, reason });
  if (!state) return result('unknown', false, 'source_status_unavailable');
  if (state.reviewedScopeWithdrawalEffectiveFrom && asOf >= state.reviewedScopeWithdrawalEffectiveFrom) {
    return result('withdrawn', false, 'source_withdrawn');
  }
  if ([state.unpublishedCandidateSince, state.pendingOfficialSourceSince].some((date) => date && asOf >= date)
      || (state.pendingOfficialSourceDateUnknown && asOf >= today)) {
    return result('review_pending', false, 'source_update_pending_review');
  }
  if (asOf < today) return result('historical', true, 'historical_edition');
  if (state.unresolvedSnapshotChange) return result('review_pending', false, 'source_update_pending_review');
  if (requireChecks) {
    const snapshot = Date.parse(state.lastSuccessfulSnapshotCheckAt);
    const discovery = Date.parse(state.lastSuccessfulDiscoveryAt);
    if (!Number.isFinite(snapshot) || !Number.isFinite(discovery)
        || +now - snapshot > 48 * 60 * 60_000 || +now - discovery > 8 * 24 * 60 * 60_000) {
      return result('stale', false, 'source_checks_stale');
    }
  }
  return result('checked', true, 'source_checks_current');
}
