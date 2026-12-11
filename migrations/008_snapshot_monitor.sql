CREATE TABLE source_snapshot_checks (
    id uuid PRIMARY KEY,
    source_url text NOT NULL,
    status text NOT NULL CHECK (status IN ('unchanged', 'changed', 'failed')),
    observed_sha256 text CHECK (observed_sha256 ~ '^[0-9a-f]{64}$'),
    etag text,
    last_modified text,
    checked_at timestamptz NOT NULL DEFAULT now(),
    CHECK ((status = 'failed') = (observed_sha256 IS NULL))
);

CREATE INDEX source_snapshot_checks_latest_idx
    ON source_snapshot_checks (source_url, checked_at DESC);
