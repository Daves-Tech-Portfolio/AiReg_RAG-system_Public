CREATE FUNCTION index_storage_limit_bytes() RETURNS bigint
LANGUAGE sql IMMUTABLE AS $$ SELECT 900000000::bigint $$;

ALTER TABLE index_vector_capacity
    DROP CONSTRAINT index_vector_capacity_vector_count_check,
    DROP CONSTRAINT index_vector_capacity_payload_bytes_check,
    ADD CHECK (vector_count >= 0),
    ADD CHECK (payload_bytes BETWEEN 0 AND index_storage_limit_bytes());

CREATE OR REPLACE FUNCTION enforce_vector_capacity() RETURNS trigger LANGUAGE plpgsql AS $$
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
          AND payload_bytes + new_bytes - old_bytes <= index_storage_limit_bytes();
        IF NOT FOUND THEN
            RAISE EXCEPTION 'Index vector capacity exceeded' USING ERRCODE = 'check_violation';
        END IF;
        IF new_bytes > old_bytes AND pg_database_size(current_database()) > index_storage_limit_bytes() THEN
            RAISE EXCEPTION 'Index database storage ceiling exceeded' USING ERRCODE = 'check_violation';
        END IF;
    END IF;
    RETURN NULL;
END;
$$;

DROP FUNCTION require_vector_capacity(integer);

CREATE FUNCTION require_vector_capacity(added_count integer, estimated_passage_bytes bigint DEFAULT 0)
RETURNS void LANGUAGE plpgsql AS $$
DECLARE
    current_payload bigint;
    added_bytes bigint := added_count::bigint * (8 + 4 * 1536);
BEGIN
    SELECT payload_bytes INTO STRICT current_payload FROM index_vector_capacity WHERE singleton FOR UPDATE;
    IF added_count < 0 OR estimated_passage_bytes < 0 OR current_payload + added_bytes > index_storage_limit_bytes() THEN
        RAISE EXCEPTION 'Index vector capacity exceeded' USING ERRCODE = 'check_violation';
    END IF;
    IF pg_database_size(current_database()) + added_bytes + estimated_passage_bytes > index_storage_limit_bytes() THEN
        RAISE EXCEPTION 'Index database storage ceiling exceeded' USING ERRCODE = 'check_violation';
    END IF;
END;
$$;
