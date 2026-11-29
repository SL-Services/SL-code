-- One webhook per project. The secret is stored as-is because verifying a signature needs it.
CREATE TABLE review_hooks (
  key uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  project_id bigint NOT NULL UNIQUE REFERENCES projects(id) ON DELETE CASCADE,
  provider text NOT NULL CHECK (provider IN ('github', 'gitlab')),
  secret text NOT NULL,
  -- NULL = the PR author's agent reviews
  reviewer_id bigint REFERENCES users(id) ON DELETE SET NULL,
  auto_approve boolean NOT NULL DEFAULT false
);

-- A (PR, head commit) pair is reviewed once, however often the forge redelivers.
CREATE TABLE review_runs (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  hook_key uuid NOT NULL REFERENCES review_hooks(key) ON DELETE CASCADE,
  number int NOT NULL,
  head_sha text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (hook_key, number, head_sha)
);
