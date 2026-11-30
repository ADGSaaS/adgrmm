-- One email template engine: every system email renders through the same registry and the same frame.
-- Additive only. A row in email_templates stays exactly as it was (its wording is plain text, which is what the new column says),
-- and a template without a row keeps using the built-in wording.

-- What format a saved wording is written in. Everything saved before this migration is plain text.
ALTER TABLE email_templates ADD COLUMN IF NOT EXISTS body_format text NOT NULL DEFAULT 'text';
ALTER TABLE email_templates ADD COLUMN IF NOT EXISTS version integer NOT NULL DEFAULT 1;

-- Every saved change to a template: who, when, and the wording it became (reset rows hold the built-in wording as an empty body).
CREATE TABLE IF NOT EXISTS email_template_versions (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  key             text NOT NULL,
  version         integer NOT NULL,
  subject         text NOT NULL,
  body            text NOT NULL,
  body_format     text NOT NULL DEFAULT 'text',
  action          text NOT NULL,
  changed_by      uuid,
  changed_by_name text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS email_template_versions_key_idx ON email_template_versions (organization_id, key, created_at);

-- Wordings an administrator saved before versions existed become the first version of their template, unchanged.
INSERT INTO email_template_versions (organization_id, key, version, subject, body, body_format, action, changed_by, created_at)
SELECT t.organization_id, t.key, 1, t.subject, t.body, 'text', 'baseline', t.updated_by, t.updated_at
  FROM email_templates t
 WHERE NOT EXISTS (SELECT 1 FROM email_template_versions v WHERE v.organization_id = t.organization_id AND v.key = t.key);

-- The frame every email is wrapped in. No row (or a null column) means: take it from Branding and the company profile.
CREATE TABLE IF NOT EXISTS email_frame (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  enabled         boolean NOT NULL DEFAULT true,
  accent_color    text,
  logo_url        text,
  header_html     text,
  footer_html     text,
  signature       text NOT NULL DEFAULT '',
  company_details text,
  footer_note     text NOT NULL DEFAULT '',
  updated_by      uuid,
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Which ticket emails are sent, to whom, with which template. scope is 'all' (the default for every customer) or a customer's id.
-- A missing row means the behaviour from before this table existed (see ticket-mail-core.ts): only the reply to the requester is on.
CREATE TABLE IF NOT EXISTS ticket_email_rules (
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  scope           text NOT NULL DEFAULT 'all',
  event           text NOT NULL,
  enabled         boolean NOT NULL,
  to_requester    boolean NOT NULL DEFAULT true,
  to_assignee     boolean NOT NULL DEFAULT false,
  extra_addresses text[] NOT NULL DEFAULT '{}',
  template_key    text,
  updated_by      uuid,
  updated_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, scope, event)
);
