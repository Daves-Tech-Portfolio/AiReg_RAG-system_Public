ALTER TABLE index_refresh_runs ADD COLUMN next_attempt_at timestamptz NOT NULL DEFAULT now();
