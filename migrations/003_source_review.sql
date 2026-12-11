CREATE TABLE IF NOT EXISTS source_checks (
    id uuid PRIMARY KEY,
    trigger_kind text NOT NULL CHECK (trigger_kind IN ('fixture', 'official')),
    status text NOT NULL CHECK (status IN ('completed', 'failed')),
    detail jsonb NOT NULL,
    checked_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS source_candidates (
    celex text PRIMARY KEY,
    subject text NOT NULL,
    relationship text NOT NULL CHECK (relationship IN ('amends', 'corrects')),
    official_urls text[] NOT NULL,
    first_check uuid NOT NULL REFERENCES source_checks(id),
    last_check uuid NOT NULL REFERENCES source_checks(id),
    status text NOT NULL DEFAULT 'pending_review'
        CHECK (status IN ('pending_review', 'rejected'))
);

CREATE TABLE IF NOT EXISTS source_review_events (
    id uuid PRIMARY KEY,
    celex text NOT NULL REFERENCES source_candidates(celex),
    action text NOT NULL CHECK (action = 'reject'),
    reason text NOT NULL,
    reviewer text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT now()
);
