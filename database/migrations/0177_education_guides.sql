-- A draft can coexist with a live version. A null live pointer hides every version.
CREATE TABLE education_guides (
  slug text PRIMARY KEY,
  revision integer NOT NULL DEFAULT 0,
  draft jsonb,
  current_version integer,
  FOREIGN KEY (slug, current_version) REFERENCES education_versions (slug, version)
);
