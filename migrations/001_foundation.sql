CREATE EXTENSION IF NOT EXISTS vector;

CREATE TABLE IF NOT EXISTS storage_probe (
    id uuid PRIMARY KEY,
    created_at timestamptz NOT NULL DEFAULT now()
);
