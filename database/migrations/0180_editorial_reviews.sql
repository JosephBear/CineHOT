-- One current private decision per publication. The existing audit log records prior versions.
CREATE TABLE IF NOT EXISTS editorial_reviews (
  article_id text PRIMARY KEY REFERENCES publications(article_id) ON DELETE CASCADE,
  evidence text NOT NULL,
  revision integer NOT NULL DEFAULT 1,
  decision text NOT NULL CHECK(decision IN ('read', 'brief', 'verify', 'combine', 'normal')),
  reason text NOT NULL,
  related_id text REFERENCES publications(article_id) ON DELETE SET NULL,
  reviewed_at timestamptz NOT NULL DEFAULT now()
);
