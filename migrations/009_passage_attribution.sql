ALTER TABLE regulatory_passages
    ADD COLUMN evidence_version text,
    ADD COLUMN evidence_title text,
    ADD COLUMN evidence_publication_date date,
    ADD CONSTRAINT evidence_attribution_complete CHECK (
        (evidence_version IS NULL AND evidence_title IS NULL AND evidence_publication_date IS NULL) OR
        (evidence_version IS NOT NULL AND evidence_title IS NOT NULL AND evidence_publication_date IS NOT NULL)
    );
