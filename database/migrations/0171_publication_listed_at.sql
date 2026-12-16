-- Existing pool entries have no recorded first public time. Editing one must not simulate an arrival.
ALTER TABLE publications ADD COLUMN listed_at timestamptz;
