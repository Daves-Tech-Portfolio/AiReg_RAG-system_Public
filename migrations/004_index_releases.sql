CREATE TABLE index_releases (
    version text PRIMARY KEY REFERENCES regulatory_documents(version),
    checksum text NOT NULL CHECK (checksum ~ '^[0-9a-f]{64}$'),
    reviewer text NOT NULL,
    rationale text NOT NULL,
    approved_at timestamptz NOT NULL DEFAULT now(),
    first_published_at timestamptz
);

CREATE TABLE index_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    version text REFERENCES index_releases(version),
    generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
    published_at timestamptz
);

CREATE TABLE index_release_events (
    generation integer PRIMARY KEY,
    action text NOT NULL CHECK (action IN ('bootstrap', 'promote', 'rollback')),
    previous_version text REFERENCES index_releases(version),
    version text NOT NULL REFERENCES index_releases(version),
    operator text NOT NULL,
    rationale text NOT NULL,
    occurred_at timestamptz NOT NULL DEFAULT now()
);

INSERT INTO index_state (singleton) VALUES (true);

CREATE FUNCTION initialize_pinned_index() RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    pinned_version constant text := '32024R1689-oj-en-2024-07-12';
    pinned_checksum constant text := '8f0b656302f9864cc87e040c371f209a9d65ae1a6cecc25ca5eb737e872d721a';
    current_generation integer;
BEGIN
    SELECT generation INTO current_generation FROM index_state WHERE singleton FOR UPDATE;
    IF current_generation <> 0 OR NOT EXISTS (
        SELECT 1 FROM regulatory_documents
        WHERE version = pinned_version AND checksum = pinned_checksum
    ) OR (SELECT array_agg(provision ORDER BY provision) FROM regulatory_passages WHERE version = pinned_version)
        IS DISTINCT FROM ARRAY['art_113/a', 'art_113/default', 'art_113/entry-into-force', 'art_4'] THEN
        RETURN;
    END IF;
    INSERT INTO index_releases (version, checksum, reviewer, rationale, first_published_at)
    VALUES (pinned_version, pinned_checksum, 'fixture bootstrap', 'Pinned original Official Journal fixture', now());
    UPDATE index_state SET version = pinned_version, generation = 1, published_at = now() WHERE singleton;
    INSERT INTO index_release_events (generation, action, version, operator, rationale)
    VALUES (1, 'bootstrap', pinned_version, 'fixture bootstrap', 'Pinned original Official Journal fixture');
END;
$$;

SELECT initialize_pinned_index();

CREATE FUNCTION protect_reviewed_evidence() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    affected_version text := CASE WHEN TG_OP = 'INSERT' THEN NEW.version ELSE OLD.version END;
BEGIN
    IF EXISTS (SELECT 1 FROM index_releases WHERE version = affected_version)
       OR (TG_OP = 'UPDATE' AND NEW.version IS DISTINCT FROM OLD.version AND
           EXISTS (SELECT 1 FROM index_releases WHERE version = NEW.version)) THEN
        RAISE EXCEPTION 'Reviewed evidence is immutable';
    END IF;
    IF TG_OP = 'DELETE' THEN RETURN OLD; END IF;
    RETURN NEW;
END;
$$;

CREATE TRIGGER protect_reviewed_documents
BEFORE INSERT OR UPDATE OR DELETE ON regulatory_documents
FOR EACH ROW EXECUTE FUNCTION protect_reviewed_evidence();

CREATE TRIGGER protect_reviewed_passages
BEFORE INSERT OR UPDATE OR DELETE ON regulatory_passages
FOR EACH ROW EXECUTE FUNCTION protect_reviewed_evidence();
