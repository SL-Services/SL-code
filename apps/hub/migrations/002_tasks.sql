-- Who may ask what of whom. peer_id NULL = default for everyone else in the org.
CREATE TABLE policies (
  owner_id bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  org_id bigint NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  peer_id bigint REFERENCES users(id) ON DELETE CASCADE,
  qa boolean NOT NULL DEFAULT false,
  delegation text NOT NULL DEFAULT 'deny' CHECK (delegation IN ('deny', 'ask', 'auto')),
  hide_globs text[] NOT NULL DEFAULT ARRAY['**/.env*', '**/*.pem', '**/*.key']
);
CREATE UNIQUE INDEX policies_unique ON policies (owner_id, org_id, COALESCE(peer_id, 0));

CREATE TABLE tasks (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id bigint NOT NULL REFERENCES orgs(id) ON DELETE CASCADE,
  project text,
  kind text NOT NULL CHECK (kind IN ('qa', 'delegate')),
  from_user bigint NOT NULL REFERENCES users(id),
  to_user bigint NOT NULL REFERENCES users(id),
  prompt text NOT NULL,
  status text NOT NULL CHECK (status IN ('offered', 'accepted', 'refused', 'running', 'done', 'failed')),
  result text,
  branch text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

-- Durable queue: an event stays here until the recipient's node acks it.
CREATE TABLE outbox (
  id bigserial PRIMARY KEY,
  to_user bigint NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  event text NOT NULL,
  payload jsonb NOT NULL,
  delivered_at timestamptz
);
CREATE INDEX outbox_pending ON outbox (to_user, id) WHERE delivered_at IS NULL;
