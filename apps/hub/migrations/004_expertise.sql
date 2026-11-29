-- Each member's own commit counts per directory, reported by their node from local git history.
CREATE TABLE expertise (
  project_id bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  dir text NOT NULL,
  commits int NOT NULL CHECK (commits > 0),
  PRIMARY KEY (project_id, user_id, dir)
);

-- Areas a member declares as theirs, regardless of history.
CREATE TABLE member_domains (
  project_id bigint NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  domains text[] NOT NULL,
  PRIMARY KEY (project_id, user_id)
);
