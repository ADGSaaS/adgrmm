-- Update checker and one-click upgrade. Additive only: new tables and one new permission.
-- One row of settings (the check can be switched off, the optional automatic upgrade and its window).
CREATE TABLE IF NOT EXISTS update_settings (
  id                smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  check_enabled     boolean NOT NULL DEFAULT true,
  auto_upgrade      boolean NOT NULL DEFAULT false,
  auto_scope        text NOT NULL DEFAULT 'patch' CHECK (auto_scope IN ('patch', 'minor', 'all')),
  window_start_hour smallint NOT NULL DEFAULT 2 CHECK (window_start_hour BETWEEN 0 AND 23),
  window_end_hour   smallint NOT NULL DEFAULT 5 CHECK (window_end_hour BETWEEN 0 AND 23),
  window_days       text NOT NULL DEFAULT '0,1,2,3,4,5,6',
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        text
);
INSERT INTO update_settings (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- What the last check found (one row), kept so the answer survives a restart and the release source is not asked on every page view.
CREATE TABLE IF NOT EXISTS update_check_state (
  id             smallint PRIMARY KEY DEFAULT 1 CHECK (id = 1),
  checked_at     timestamptz,
  ok             boolean NOT NULL DEFAULT false,
  error          text,
  source         text,
  latest_version text,
  release        jsonb,
  next_check_at  timestamptz
);
INSERT INTO update_check_state (id) VALUES (1) ON CONFLICT (id) DO NOTHING;

-- Who dismissed the banner for which version.
CREATE TABLE IF NOT EXISTS update_dismissals (
  user_id      uuid NOT NULL,
  version      text NOT NULL,
  dismissed_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (user_id, version)
);

-- Every upgrade that was asked for (by a person or by the automatic upgrade) and how it ended.
CREATE TABLE IF NOT EXISTS update_runs (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  requested_at timestamptz NOT NULL DEFAULT now(),
  requested_by text,
  requested_by_id uuid,
  kind         text NOT NULL CHECK (kind IN ('manual', 'auto')),
  from_version text NOT NULL,
  to_version   text NOT NULL,
  nonce        text NOT NULL,
  outcome      text NOT NULL DEFAULT 'requested' CHECK (outcome IN ('requested', 'running', 'succeeded', 'failed', 'not_picked_up')),
  finished_at  timestamptz,
  exit_code    integer,
  rolled_back  boolean,
  message      text,
  notified     boolean NOT NULL DEFAULT false
);
CREATE INDEX IF NOT EXISTS update_runs_requested_idx ON update_runs (requested_at DESC);

-- The right to start an upgrade. Held by Owner by rule; an administrator is given it explicitly in the Roles screen.
INSERT INTO permissions (permission_key, label, group_key, group_label) VALUES
  ('system.upgrade', 'Upgrade the server', 'settings', 'Settings')
ON CONFLICT (permission_key) DO NOTHING;
