CREATE TABLE index_refresh_runs (
    id uuid PRIMARY KEY,
    kind text NOT NULL CHECK (kind IN ('snapshot', 'discovery', 'reconciliation')),
    window_key text NOT NULL,
    status text NOT NULL DEFAULT 'queued' CHECK (status IN ('queued', 'running', 'completed', 'failed')),
    attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 3),
    lease_until timestamptz,
    created_at timestamptz NOT NULL DEFAULT now(),
    finished_at timestamptz,
    result jsonb NOT NULL DEFAULT '{}',
    UNIQUE (kind, window_key)
);

CREATE INDEX index_refresh_runs_ready_idx
    ON index_refresh_runs (created_at, id)
    WHERE status IN ('queued', 'running');
