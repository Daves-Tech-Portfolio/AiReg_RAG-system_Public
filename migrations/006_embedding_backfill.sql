CREATE OR REPLACE FUNCTION protect_reviewed_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    affected_version text := CASE WHEN TG_OP = 'INSERT' THEN NEW.version ELSE OLD.version END;
BEGIN
    IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'regulatory_passages' THEN
        IF OLD.embedding IS NULL AND NEW.embedding IS NOT NULL
           AND NEW.embedding_model = 'text-embedding-3-small'
           AND (to_jsonb(OLD) - ARRAY['embedding', 'embedding_model', 'searchable'])
               = (to_jsonb(NEW) - ARRAY['embedding', 'embedding_model', 'searchable']) THEN
            RETURN NEW;
        END IF;
    END IF;
    IF EXISTS (SELECT 1 FROM index_releases WHERE version = affected_version)
       OR (TG_OP = 'UPDATE' AND NEW.version IS DISTINCT FROM OLD.version AND
           EXISTS (SELECT 1 FROM index_releases WHERE version = NEW.version)) THEN
        RAISE EXCEPTION 'Reviewed evidence is immutable';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;
