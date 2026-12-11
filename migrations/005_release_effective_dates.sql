ALTER TABLE index_releases ADD COLUMN effective_from date;
UPDATE index_releases AS release SET effective_from = document.publication_date
FROM regulatory_documents AS document WHERE document.version = release.version;
ALTER TABLE index_releases ALTER COLUMN effective_from SET NOT NULL;

-- The pinned bootstrap routine remains callable from deterministic ingest.
ALTER TABLE index_releases ALTER COLUMN effective_from SET DEFAULT DATE '2024-07-12';
