-- Save only editorial guidance and identifiers, never article text or copied media.
CREATE TABLE education_versions (
  slug text NOT NULL,
  version integer NOT NULL CHECK (version >= 0),
  content jsonb NOT NULL,
  published_at timestamptz,
  PRIMARY KEY (slug, version)
);
