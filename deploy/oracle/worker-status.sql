-- Read through psql with the inspected worker's host, container start time and image release.
SELECT CASE
  WHEN NOT EXISTS (
    SELECT 1 FROM settings WHERE key = 'heartbeat.worker'
      AND value->>'host' = :'host' AND value->>'release' = :'release'
      AND (value->>'startedAt')::timestamptz >= date_trunc('milliseconds', :'started'::timestamptz)
      AND updated_at >= :'started'::timestamptz
      AND updated_at > now() - interval '2 minutes'
  ) THEN 'starting'
  WHEN :'models' <> 'true' THEN 'disabled'
  WHEN EXISTS (
    SELECT 1 FROM analyses a JOIN articles ON articles.id = a.article_id AND articles.revision = a.input_revision
    WHERE a.created_at >= :'started'::timestamptz AND a.origin = 'model' AND a.score IS NOT NULL
      AND EXISTS (
        SELECT 1 FROM receipts r JOIN receipt_attempts t ON t.receipt_id = r.id
        WHERE r.id = ANY(a.receipt_ids) AND r.purpose = 'score_article'
          AND r.status = 'completed'
          AND t.origin = 'live' AND t.status = 'received' AND t.started_at >= :'started'::timestamptz
      )
  ) THEN 'scored'
  WHEN EXISTS (SELECT 1 FROM articles WHERE processing_state = 'new'
    OR (processing_state = 'failed' AND created_at >= :'started'::timestamptz)) THEN 'waiting'
  -- A terminal failure from before the upgrade cannot be retried by the sweep.
  WHEN EXISTS (SELECT 1 FROM articles WHERE processing_state = 'failed') THEN 'idle_with_failures'
  ELSE 'idle'
END;
