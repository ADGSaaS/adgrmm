-- User groups as assignment teams, and a tag editor for tickets. All additive: nothing existing is changed or removed.
--
--  * tickets.assigned_group_id: the team a ticket was handed to. It lives beside assignee_user_id: a ticket may have a team, a
--    person, both (a member picked it up) or neither. Deleting a group takes the ticket out of the team, never deletes the ticket.
--  * user_groups.color: an optional colour for the team's badge. (description already exists.)
--  * ticket_group_settings: whether the people of a team get an in-app notice when a ticket is handed to it. The email is a
--    ticket email rule (event group_assigned), like the other ticket emails.
--  * ticket_user_prefs: a person's own choice to have "My tickets" include tickets waiting for their groups.
--  * ticket_tag_defs: the per-organization tag list: an optional colour for a tag. Tags themselves stay in ticket_tags (existing
--    rows keep working); a tag with no row here is a plain tag.

ALTER TABLE tickets ADD COLUMN IF NOT EXISTS assigned_group_id uuid NULL REFERENCES user_groups(id) ON DELETE SET NULL;
CREATE INDEX IF NOT EXISTS tickets_assigned_group_idx ON tickets (assigned_group_id) WHERE assigned_group_id IS NOT NULL;

ALTER TABLE user_groups ADD COLUMN IF NOT EXISTS color text NULL;

CREATE TABLE IF NOT EXISTS ticket_group_settings (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  in_app          boolean NOT NULL DEFAULT true,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ticket_user_prefs (
  user_id              uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  mine_includes_groups boolean NOT NULL DEFAULT false,
  updated_at           timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS ticket_tag_defs (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  tag_key         text NOT NULL,
  color           text NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, tag_key)
);

-- The tag filter and the tag list look tags up case-blind.
CREATE INDEX IF NOT EXISTS ticket_tags_lower_idx ON ticket_tags (lower(tag));
