-- One UUID per occurrence. Only active or unresolved occurrences need another pass.
CREATE TABLE IF NOT EXISTS alert_mail_incidents (
  id uuid PRIMARY KEY,
  site text NOT NULL,
  scope text NOT NULL,
  object_key text NOT NULL,
  snapshot jsonb NOT NULL,
  recovered_at timestamptz,
  done boolean NOT NULL
);
