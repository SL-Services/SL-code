-- Control: a teammate's agent works in the owner's real checkout, for projects the owner allows.
ALTER TABLE policies
  ADD COLUMN control text NOT NULL DEFAULT 'deny' CHECK (control IN ('deny', 'ask', 'auto')),
  ADD COLUMN control_projects text[] NOT NULL DEFAULT '{}';

ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_kind_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_kind_check CHECK (kind IN ('qa', 'delegate', 'control'));
ALTER TABLE tasks DROP CONSTRAINT IF EXISTS tasks_status_check;
ALTER TABLE tasks ADD CONSTRAINT tasks_status_check
  CHECK (status IN ('offered', 'accepted', 'refused', 'running', 'done', 'failed', 'cancelled'));

-- Instructions of one control session share an id, so the agent keeps its conversation.
ALTER TABLE tasks ADD COLUMN session uuid;

CREATE INDEX tasks_by_sender ON tasks (from_user, created_at DESC);
CREATE INDEX tasks_by_recipient ON tasks (to_user, created_at DESC);
