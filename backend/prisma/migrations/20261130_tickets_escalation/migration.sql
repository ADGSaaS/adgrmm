-- Escalation with levels (L1 > L2 > L3).
-- Every existing ticket starts at level 1, so nothing changes for them until somebody escalates one.

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS escalation_level smallint NOT NULL DEFAULT 1;
ALTER TABLE tickets ADD COLUMN IF NOT EXISTS escalated_at timestamptz;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_constraint WHERE conname = 'tickets_escalation_level_chk') THEN
    ALTER TABLE tickets ADD CONSTRAINT tickets_escalation_level_chk CHECK (escalation_level BETWEEN 1 AND 3);
  END IF;
END $$;
CREATE INDEX IF NOT EXISTS tickets_escalated_idx ON tickets (organization_id) WHERE escalation_level > 1;

-- How escalation behaves for the organization. Off until an administrator turns it on.
CREATE TABLE IF NOT EXISTS ticket_escalation_config (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  enabled         boolean NOT NULL DEFAULT false,
  raise_priority  boolean NOT NULL DEFAULT false,
  require_reason  boolean NOT NULL DEFAULT false,
  notify          boolean NOT NULL DEFAULT true,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- The levels. A row with no customer is the default for every customer; a row with a customer replaces the target
-- of that level for that customer only (the names are always the default row's).
CREATE TABLE IF NOT EXISTS ticket_escalation_levels (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  client_id       uuid REFERENCES clients(id) ON DELETE CASCADE,
  level           smallint NOT NULL CHECK (level BETWEEN 1 AND 3),
  name            text NOT NULL,
  target_kind     text NOT NULL DEFAULT 'none' CHECK (target_kind IN ('user', 'group', 'role', 'none')),
  target_id       uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ticket_escalation_levels_default_uidx ON ticket_escalation_levels (organization_id, level) WHERE client_id IS NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ticket_escalation_levels_client_uidx ON ticket_escalation_levels (client_id, level) WHERE client_id IS NOT NULL;

-- What happened to a ticket, newest first on the ticket.
CREATE TABLE IF NOT EXISTS ticket_escalations (
  id                    uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  ticket_id             uuid NOT NULL REFERENCES tickets(id) ON DELETE CASCADE,
  organization_id       uuid NOT NULL,
  direction             text NOT NULL CHECK (direction IN ('up', 'down')),
  from_level            smallint NOT NULL,
  to_level              smallint NOT NULL,
  from_level_name       text,
  to_level_name         text,
  reason                text,
  actor_user_id         uuid,
  actor_name            text,
  from_assignee_user_id uuid,
  to_assignee_user_id   uuid,
  from_priority         text,
  to_priority           text,
  created_at            timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS ticket_escalations_ticket_idx ON ticket_escalations (ticket_id, created_at DESC);

-- Who may escalate, and who may move a ticket back down. Administrators and operators may escalate; moving back down
-- (for team leads) is for administrators until it is granted to other roles in the Roles screen.
INSERT INTO permissions (permission_key, label, group_key, group_label, description)
VALUES
  ('tickets.escalate', 'Escalate tickets', 'tickets', 'Tickets', 'Move a ticket up one level (L1 to L2 to L3).'),
  ('tickets.deescalate', 'De-escalate tickets', 'tickets', 'Tickets', 'Move a ticket back down one level.')
ON CONFLICT (permission_key) DO NOTHING;

INSERT INTO role_permissions (role_id, permission_key)
SELECT r.id, 'tickets.escalate' FROM roles r WHERE lower(r.name) IN ('admin', 'operator')
ON CONFLICT DO NOTHING;
INSERT INTO role_permissions (role_id, permission_key)
SELECT r.id, 'tickets.deescalate' FROM roles r WHERE lower(r.name) IN ('admin')
ON CONFLICT DO NOTHING;
