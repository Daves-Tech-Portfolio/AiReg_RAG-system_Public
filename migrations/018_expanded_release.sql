-- Separate from the legacy serving pointer. Applying this migration activates nothing.
CREATE TABLE IF NOT EXISTS public.expanded_release_state (
    singleton boolean PRIMARY KEY DEFAULT true CHECK (singleton),
    release_id text CHECK (release_id ~ '^[0-9a-f]{64}$'),
    generation integer NOT NULL DEFAULT 0 CHECK (generation >= 0),
    published_at timestamptz
);
INSERT INTO public.expanded_release_state (singleton) VALUES (true) ON CONFLICT DO NOTHING;

CREATE TABLE IF NOT EXISTS public.expanded_release_events (
    generation integer PRIMARY KEY CHECK (generation > 0),
    action text NOT NULL CHECK (action IN ('publish', 'rollback')),
    previous_release_id text CHECK (previous_release_id ~ '^[0-9a-f]{64}$'),
    release_id text CHECK (release_id ~ '^[0-9a-f]{64}$'),
    packet jsonb,
    packet_sha256 text CHECK (packet_sha256 ~ '^[0-9a-f]{64}$'),
    content_sha256 text CHECK (content_sha256 ~ '^[0-9a-f]{64}$'),
    merge_identity text UNIQUE CHECK (merge_identity ~ '^[0-9a-f]{64}$'),
    verified_merge jsonb,
    operator text NOT NULL CHECK (length(operator) BETWEEN 1 AND 100),
    rationale text NOT NULL CHECK (length(rationale) BETWEEN 1 AND 1000),
    occurred_at timestamptz NOT NULL DEFAULT now(),
    CHECK (release_id IS DISTINCT FROM previous_release_id),
    CHECK ((action = 'publish' AND release_id IS NOT NULL AND packet IS NOT NULL
        AND packet_sha256 IS NOT NULL AND content_sha256 IS NOT NULL
        AND merge_identity IS NOT NULL AND verified_merge IS NOT NULL)
        OR (action = 'rollback' AND packet IS NULL AND packet_sha256 IS NULL
        AND content_sha256 IS NULL AND merge_identity IS NULL AND verified_merge IS NULL))
);

CREATE OR REPLACE FUNCTION public.protect_expanded_release_events() RETURNS trigger
LANGUAGE plpgsql AS $$
BEGIN
    RAISE EXCEPTION 'Expanded release audit is append-only';
END;
$$;
DROP TRIGGER IF EXISTS protect_expanded_release_events ON public.expanded_release_events;
CREATE TRIGGER protect_expanded_release_events
BEFORE UPDATE OR DELETE OR TRUNCATE ON public.expanded_release_events
FOR EACH STATEMENT EXECUTE FUNCTION public.protect_expanded_release_events();

REVOKE ALL ON public.expanded_release_state, public.expanded_release_events FROM PUBLIC;
REVOKE ALL ON FUNCTION public.protect_expanded_release_events() FROM PUBLIC;
