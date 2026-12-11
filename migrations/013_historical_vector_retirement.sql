CREATE TABLE index_vector_retirements (
    version text PRIMARY KEY REFERENCES index_releases(version),
    operator text NOT NULL,
    rationale text NOT NULL,
    retired_at timestamptz NOT NULL DEFAULT now(),
    retirement_txid bigint NOT NULL
);

REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON index_vector_retirements FROM PUBLIC;

CREATE OR REPLACE FUNCTION protect_reviewed_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    affected_version text := CASE WHEN TG_OP = 'INSERT' THEN NEW.version ELSE OLD.version END;
BEGIN
    IF TG_OP = 'UPDATE' AND TG_TABLE_NAME = 'regulatory_passages' THEN
        IF OLD.embedding IS NOT NULL AND NEW.embedding IS NULL AND NEW.embedding_model IS NULL
           AND (to_jsonb(OLD) - ARRAY['embedding', 'embedding_model', 'searchable'])
               = (to_jsonb(NEW) - ARRAY['embedding', 'embedding_model', 'searchable'])
           AND EXISTS (
               SELECT 1 FROM index_vector_retirements
               WHERE version = OLD.version AND retirement_txid = txid_current()
           ) THEN
            RETURN NEW;
        END IF;
        IF OLD.embedding IS NULL AND NEW.embedding IS NOT NULL
           AND NEW.embedding_model = 'text-embedding-3-small'
           AND NOT EXISTS (SELECT 1 FROM index_vector_retirements WHERE version = OLD.version)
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

CREATE FUNCTION retire_historical_index_vectors(target_version text, actor text, reason text)
RETURNS integer LANGUAGE plpgsql AS $$
DECLARE
    state index_state%ROWTYPE;
    removed integer;
BEGIN
    IF actor IS NULL OR length(btrim(actor)) NOT BETWEEN 1 AND 100 OR
       reason IS NULL OR length(btrim(reason)) NOT BETWEEN 1 AND 1000 THEN
        RAISE EXCEPTION 'Retirement requires an operator and rationale';
    END IF;
    PERFORM pg_advisory_xact_lock(21170, 2);
    SELECT * INTO STRICT state FROM index_state WHERE singleton FOR UPDATE;
    IF state.version IS NULL OR target_version = state.version OR EXISTS (
        SELECT 1 FROM index_release_events
        WHERE generation = state.generation AND previous_version = target_version
    ) OR NOT EXISTS (
        SELECT 1 FROM index_releases WHERE version = target_version AND first_published_at IS NOT NULL
    ) THEN
        RAISE EXCEPTION 'Only an older published release outside the rollback slot can retire vectors';
    END IF;

    INSERT INTO index_vector_retirements (version, operator, rationale, retirement_txid)
    VALUES (target_version, btrim(actor), btrim(reason), txid_current())
    ON CONFLICT (version) DO NOTHING;
    IF NOT FOUND THEN RETURN 0; END IF;

    UPDATE regulatory_passages SET embedding = NULL, embedding_model = NULL
    WHERE version = target_version AND embedding IS NOT NULL;
    GET DIAGNOSTICS removed = ROW_COUNT;
    RETURN removed;
END;
$$;

REVOKE EXECUTE ON FUNCTION retire_historical_index_vectors(text, text, text) FROM PUBLIC;
