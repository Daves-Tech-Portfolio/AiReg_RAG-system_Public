ALTER TABLE source_candidates DROP CONSTRAINT source_candidates_status_check;
ALTER TABLE source_candidates
    ADD CHECK (status IN ('pending_review', 'rejected', 'approved'));

ALTER TABLE regulatory_documents
    ADD COLUMN discovery_celex text REFERENCES source_candidates(celex);

-- Attach the existing isolated staging candidate created before this column existed.
UPDATE regulatory_documents AS document SET discovery_celex = candidate.celex
FROM source_candidates AS candidate
WHERE document.version = 'eu-ai-act-selected-snapshot-2026-07-27'
  AND document.source_url = 'https://eur-lex.europa.eu/eli/reg/2026/1744/oj/eng'
  AND candidate.celex = '32026R1744'
  AND NOT EXISTS (SELECT 1 FROM index_releases WHERE version = document.version);

CREATE FUNCTION approve_release_candidate() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    linked_celex text;
    approved_celex text;
BEGIN
    SELECT discovery_celex INTO linked_celex FROM regulatory_documents WHERE version = NEW.version;
    IF linked_celex IS NULL THEN
        IF NEW.version = 'eu-ai-act-selected-snapshot-2026-07-27' THEN
            RAISE EXCEPTION 'The staged amendment requires a verified discovery lead';
        END IF;
        RETURN NEW;
    END IF;

    -- Updating the same candidate row serializes approval against concurrent rejection.
    UPDATE source_candidates AS candidate SET status = 'approved'
    FROM source_checks AS checked
    WHERE candidate.celex = linked_celex
      AND candidate.status = 'pending_review'
      AND candidate.relationship IN ('amends', 'corrects')
      AND checked.id = candidate.last_check
      AND checked.trigger_kind = 'official'
      AND checked.status = 'completed'
      AND EXISTS (
          SELECT 1 FROM jsonb_array_elements(COALESCE(checked.detail->'provenance', '[]'::jsonb)) AS entry
          WHERE entry->>'uri' = ANY(candidate.official_urls) AND entry->>'sha256' ~ '^[a-f0-9]{64}$'
      )
    RETURNING candidate.celex INTO approved_celex;

    IF approved_celex IS NULL THEN
        RAISE EXCEPTION 'Approval requires a pending, verified official discovery lead';
    END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER approve_release_candidate
BEFORE INSERT ON index_releases
FOR EACH ROW EXECUTE FUNCTION approve_release_candidate();
