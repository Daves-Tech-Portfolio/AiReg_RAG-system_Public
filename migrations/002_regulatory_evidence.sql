CREATE TABLE IF NOT EXISTS regulatory_documents (
    version text PRIMARY KEY,
    checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
    jurisdiction text NOT NULL,
    source_title text NOT NULL,
    source_url text NOT NULL,
    publication_date date NOT NULL
);

CREATE TABLE IF NOT EXISTS regulatory_passages (
    version text NOT NULL REFERENCES regulatory_documents(version),
    provision text NOT NULL,
    title text NOT NULL,
    source_text text NOT NULL,
    source_url text NOT NULL,
    applies_from date,
    embedding vector(1536),
    embedding_model text,
    searchable tsvector GENERATED ALWAYS AS (
        setweight(to_tsvector('english', title), 'A') ||
        setweight(to_tsvector('english', source_text), 'B')
    ) STORED,
    PRIMARY KEY (version, provision),
    CHECK ((embedding IS NULL) = (embedding_model IS NULL))
);

CREATE INDEX IF NOT EXISTS regulatory_passages_searchable_idx
    ON regulatory_passages USING gin (searchable);
