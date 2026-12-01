-- Importing BookStack content into the knowledge base: the saved connection (token sealed by the application before it is
-- stored), which BookStack page became which article (so running an import again updates and skips instead of duplicating),
-- and the import runs with their progress, log and what they changed.
CREATE TABLE IF NOT EXISTS kb_bookstack_connections (
  organization_id uuid PRIMARY KEY REFERENCES organizations(id) ON DELETE CASCADE,
  base_url        text NOT NULL,
  token_id        text NOT NULL,
  token_secret    text NOT NULL,
  allow_lan       boolean NOT NULL DEFAULT false,
  last_test_at    timestamptz,
  last_test_ok    boolean,
  last_test_message text,
  updated_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS kb_external_links (
  organization_id     uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source              text NOT NULL,
  kind                text NOT NULL,
  external_id         text NOT NULL,
  local_id            uuid,
  external_updated_at text,
  imported_version    integer,
  content_hash        text,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, source, kind, external_id)
);
CREATE INDEX IF NOT EXISTS kb_external_links_local_id_idx ON kb_external_links (local_id);

CREATE TABLE IF NOT EXISTS kb_import_jobs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  source          text NOT NULL DEFAULT 'bookstack',
  dry_run         boolean NOT NULL DEFAULT false,
  status          text NOT NULL CHECK (status IN ('running', 'completed', 'failed', 'cancelled', 'interrupted')),
  options         jsonb NOT NULL DEFAULT '{}'::jsonb,
  progress        jsonb NOT NULL DEFAULT '{}'::jsonb,
  summary         jsonb NOT NULL DEFAULT '{}'::jsonb,
  log             jsonb NOT NULL DEFAULT '[]'::jsonb,
  message         text,
  undone_at       timestamptz,
  created_by      uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at      timestamptz NOT NULL DEFAULT now(),
  started_at      timestamptz,
  finished_at     timestamptz,
  updated_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS kb_import_jobs_organization_id_created_at_idx ON kb_import_jobs (organization_id, created_at DESC);

-- Who may import. Administrators get it; the owner holds every permission by rule.
INSERT INTO permissions (permission_key, label, group_key, group_label) VALUES
  ('kb.import', 'Import into the knowledge base', 'kb', 'Knowledge base')
ON CONFLICT (permission_key) DO NOTHING;
INSERT INTO role_permissions (role_id, permission_key)
SELECT r.id, 'kb.import' FROM roles r WHERE lower(r.name) IN ('admin')
ON CONFLICT DO NOTHING;
