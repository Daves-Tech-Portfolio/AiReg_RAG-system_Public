-- The scheduled proposal reads observations. It cannot change the refresh ledger.
DO $$
BEGIN
  IF to_regrole('aireg_source_pr_read') IS NOT NULL THEN
    GRANT SELECT (id, source_url, checked_at, status, observed_sha256)
      ON source_snapshot_checks TO aireg_source_pr_read;
  END IF;
END;
$$;
