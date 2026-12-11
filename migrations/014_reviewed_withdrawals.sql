ALTER TABLE source_candidates DROP CONSTRAINT source_candidates_relationship_check;
ALTER TABLE source_candidates ADD CHECK (relationship IN ('amends', 'corrects', 'repeals'));

CREATE TABLE index_scope_withdrawals (
    celex text PRIMARY KEY REFERENCES source_candidates(celex),
    effective_from date NOT NULL,
    reviewed_sha256 text NOT NULL CHECK (reviewed_sha256 ~ '^[a-f0-9]{64}$'),
    reviewed_by text NOT NULL,
    review_reason text NOT NULL,
    reviewed_at timestamptz NOT NULL DEFAULT now(),
    reversed_at timestamptz,
    reversed_by text,
    reversal_reason text,
    CHECK ((reversed_at IS NULL AND reversed_by IS NULL AND reversal_reason IS NULL)
        OR (reversed_at IS NOT NULL AND reversed_by IS NOT NULL AND reversal_reason IS NOT NULL))
);
