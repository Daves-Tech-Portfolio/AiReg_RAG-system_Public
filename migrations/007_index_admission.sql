CREATE TABLE index_admission_counts (
    workload text NOT NULL CHECK (workload IN ('lexical', 'vector', 'answer')),
    window_start timestamptz NOT NULL,
    caller_key text NOT NULL,
    used integer NOT NULL DEFAULT 0 CHECK (used >= 0),
    PRIMARY KEY (workload, window_start, caller_key)
);

CREATE FUNCTION admit_index_request(workload_name text, visitor text, global_limit integer, visitor_limit integer)
RETURNS boolean LANGUAGE plpgsql AS $$
DECLARE
    window_at timestamptz := date_trunc('minute', now());
    global_used integer;
    visitor_used integer;
BEGIN
    IF visitor !~ '^[0-9a-f]{64}$' OR global_limit < 1 OR visitor_limit < 1 THEN
        RAISE EXCEPTION 'Invalid admission settings';
    END IF;
    INSERT INTO index_admission_counts (workload, window_start, caller_key)
    VALUES (workload_name, window_at, 'global') ON CONFLICT DO NOTHING;
    SELECT used INTO global_used FROM index_admission_counts
    WHERE workload = workload_name AND window_start = window_at AND caller_key = 'global' FOR UPDATE;
    IF global_used >= global_limit THEN RETURN false; END IF;
    SELECT used INTO visitor_used FROM index_admission_counts
    WHERE workload = workload_name AND window_start = window_at AND caller_key = visitor;
    IF COALESCE(visitor_used, 0) >= visitor_limit THEN RETURN false; END IF;
    INSERT INTO index_admission_counts (workload, window_start, caller_key, used)
    VALUES (workload_name, window_at, visitor, 1)
    ON CONFLICT (workload, window_start, caller_key) DO UPDATE SET used = index_admission_counts.used + 1;
    UPDATE index_admission_counts SET used = used + 1
    WHERE workload = workload_name AND window_start = window_at AND caller_key = 'global';
    RETURN true;
END;
$$;
