-- One metadata-only sample per UTC hour. The sampler retains eight days for a seven-day trend.
CREATE TABLE overview_storage (
  hour timestamptz PRIMARY KEY,
  sampled_at timestamptz NOT NULL,
  snapshot jsonb NOT NULL
);
