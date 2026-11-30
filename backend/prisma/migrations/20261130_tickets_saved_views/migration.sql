-- Saved views on the Tickets list: a name for a set of filters, kept on the server for each person.
-- A view belongs to the person who made it, and can be shared with the rest of the team (read only for them).
-- "My default" is stored apart from the view, so one person can make a shared view their own default
-- without changing it for anybody else.

CREATE TABLE IF NOT EXISTS ticket_saved_views (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name            text NOT NULL,
  filters         jsonb NOT NULL DEFAULT '{}'::jsonb,
  shared          boolean NOT NULL DEFAULT false,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX IF NOT EXISTS ticket_saved_views_user_name_uidx ON ticket_saved_views (user_id, lower(name));
CREATE INDEX IF NOT EXISTS ticket_saved_views_org_idx ON ticket_saved_views (organization_id, shared);

CREATE TABLE IF NOT EXISTS ticket_saved_view_defaults (
  user_id    uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  view_id    uuid NOT NULL REFERENCES ticket_saved_views(id) ON DELETE CASCADE,
  updated_at timestamptz NOT NULL DEFAULT now()
);
