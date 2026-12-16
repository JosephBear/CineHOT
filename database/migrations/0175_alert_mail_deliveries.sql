CREATE TABLE IF NOT EXISTS alert_mail_deliveries (
  id uuid PRIMARY KEY,
  incident_id uuid NOT NULL REFERENCES alert_mail_incidents(id),
  channel text NOT NULL DEFAULT 'email',
  kind text NOT NULL CHECK (kind IN ('open','escalation','reminder','recovery')),
  sequence integer NOT NULL DEFAULT 0,
  level text NOT NULL CHECK (level IN ('now','today')),
  status text NOT NULL CHECK (status IN ('pending','sending','sent','failed','unknown','cancelled')),
  attempts integer NOT NULL,
  attempted_at timestamptz,
  sent_at timestamptz,
  UNIQUE (incident_id, channel, kind, sequence)
);
