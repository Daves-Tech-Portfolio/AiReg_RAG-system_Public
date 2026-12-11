CREATE TABLE index_vector_capacity (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    vector_count integer NOT NULL CHECK (vector_count BETWEEN 0 AND 10000),
    payload_bytes bigint NOT NULL CHECK (payload_bytes BETWEEN 0 AND 134217728)
);

INSERT INTO index_vector_capacity (vector_count, payload_bytes)
SELECT count(*) FILTER (WHERE embedding IS NOT NULL),
       COALESCE(sum(8 + 4 * vector_dims(embedding)), 0)
FROM regulatory_passages;

CREATE FUNCTION enforce_vector_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
DECLARE
    old_bytes integer := 0;
    new_bytes integer := 0;
BEGIN
    IF TG_OP <> 'INSERT' AND OLD.embedding IS NOT NULL THEN
        old_bytes := 8 + 4 * vector_dims(OLD.embedding);
    END IF;
    IF TG_OP <> 'DELETE' AND NEW.embedding IS NOT NULL THEN
        new_bytes := 8 + 4 * vector_dims(NEW.embedding);
    END IF;
    IF old_bytes <> new_bytes THEN
        UPDATE index_vector_capacity
        SET vector_count = vector_count + (new_bytes > 0)::integer - (old_bytes > 0)::integer,
            payload_bytes = payload_bytes + new_bytes - old_bytes
        WHERE singleton
          AND vector_count + (new_bytes > 0)::integer - (old_bytes > 0)::integer <= 10000
          AND payload_bytes + new_bytes - old_bytes <= 134217728;
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Index vector capacity exceeded' USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

CREATE TRIGGER regulate_vector_capacity
AFTER INSERT OR UPDATE OF embedding OR DELETE ON regulatory_passages
FOR EACH ROW EXECUTE FUNCTION enforce_vector_capacity();

CREATE FUNCTION require_vector_capacity(added_count integer) RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    capacity index_vector_capacity%ROWTYPE;
BEGIN
    SELECT * INTO STRICT capacity FROM index_vector_capacity WHERE singleton FOR UPDATE;
    IF added_count < 0 OR capacity.vector_count + added_count > 10000
       OR capacity.payload_bytes + added_count::bigint * (8 + 4 * 1536) > 134217728 THEN
        RAISE EXCEPTION 'Index vector capacity exceeded' USING ERRCODE = 'check_violation';
    END IF;
END;
$$;
