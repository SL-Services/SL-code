CREATE TABLE users (
  id bigserial PRIMARY KEY,
  github_id bigint NOT NULL UNIQUE,
  login text NOT NULL,
  name text,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE sessions (
  token_hash text PRIMARY KEY,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at timestamptz NOT NULL
);

CREATE TABLE orgs (
  id bigserial PRIMARY KEY,
  github_login text NOT NULL UNIQUE,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE org_members (
  org_id bigint NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  user_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role text NOT NULL CHECK (role IN ('admin', 'member')),
  PRIMARY KEY (org_id, user_id)
);

CREATE TABLE projects (
  id bigserial PRIMARY KEY,
  org_id bigint NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  name text NOT NULL,
  repo_url text,
  UNIQUE (org_id, name)
);

-- project_id NULL = org-level skill
CREATE TABLE skills (
  id bigserial PRIMARY KEY,
  org_id bigint NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project_id bigint REFERENCES projects(id) ON DELETE CASCADE,
  name text NOT NULL,
  content text NOT NULL,
  version int NOT NULL DEFAULT 1,
  updated_by bigint NOT NULL REFERENCES users(id),
  updated_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX skills_unique_name ON skills (org_id, COALESCE(project_id, 0), name);
