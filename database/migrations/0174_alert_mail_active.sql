CREATE UNIQUE INDEX CONCURRENTLY IF NOT EXISTS alert_mail_active
  ON alert_mail_incidents (site, scope, object_key) WHERE recovered_at IS NULL;
