-- Apply after the staging relations and roles exist. No release is activated.
DO $$
DECLARE
    reader constant text := 'aireg_source_pr_read';
    publisher constant text := 'aireg_source_pr_release';
    role_name text;
BEGIN
    IF to_regclass('corpus_stage.release') IS NULL OR
       to_regclass('corpus_stage.membership') IS NULL OR
       to_regclass('corpus_stage.payload') IS NULL OR
       to_regclass('corpus_stage.vector') IS NULL THEN
        RETURN;
    END IF;

    FOREACH role_name IN ARRAY ARRAY[reader, publisher] LOOP
        IF to_regrole(role_name) IS NULL THEN CONTINUE; END IF;
        EXECUTE format('GRANT USAGE ON SCHEMA corpus_stage TO %I', role_name);
        EXECUTE format('GRANT SELECT ON corpus_stage.release, corpus_stage.membership,
                        corpus_stage.payload, corpus_stage.vector TO %I', role_name);
        EXECUTE format('GRANT SELECT ON public.expanded_release_state TO %I', role_name);
    END LOOP;

    IF to_regrole(publisher) IS NOT NULL THEN
        EXECUTE format('GRANT UPDATE (release_id, generation, published_at)
                        ON public.expanded_release_state TO %I', publisher);
        EXECUTE format('GRANT SELECT, INSERT ON public.expanded_release_events TO %I', publisher);
        EXECUTE format('GRANT EXECUTE ON FUNCTION public.index_storage_limit_bytes() TO %I', publisher);
    END IF;
END
$$;
