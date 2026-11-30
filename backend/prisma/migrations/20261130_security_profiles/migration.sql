-- Selectable security baseline profiles. Additive only: the default profile ("MSP hygiene") keeps using device_security_scans untouched.
-- Custom (imported) profiles. The built-in CIS-style profile lives in code, not here.
CREATE TABLE IF NOT EXISTS security_profiles (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  key              text NOT NULL,
  name             text NOT NULL,
  definition       jsonb NOT NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  created_by       uuid,
  UNIQUE (organization_id, key)
);

-- Which profile applies: scope 'global' (scope_id '') or 'customer' (scope_id is the customer's id). No row means the default profile.
CREATE TABLE IF NOT EXISTS security_profile_assignments (
  organization_id  uuid NOT NULL,
  scope            text NOT NULL,
  scope_id         text NOT NULL DEFAULT '',
  profile_key      text NOT NULL,
  updated_at       timestamptz NOT NULL DEFAULT now(),
  updated_by       uuid,
  PRIMARY KEY (organization_id, scope, scope_id)
);

-- The latest result of a device for a profile, and the scan that is waiting for an answer.
CREATE TABLE IF NOT EXISTS device_profile_scans (
  device_id        uuid NOT NULL,
  profile_key      text NOT NULL,
  profile_version  integer NOT NULL DEFAULT 1,
  scanned_at       timestamptz,
  attempted_at     timestamptz NOT NULL DEFAULT now(),
  ok               boolean NOT NULL DEFAULT false,
  score            integer,
  grade            text,
  counts           jsonb,
  results          jsonb,
  message          text,
  pending_job_id   uuid,
  pending_at       timestamptz,
  PRIMARY KEY (device_id, profile_key)
);

-- One line per finished scan, so results stay comparable over time within one profile and version.
CREATE TABLE IF NOT EXISTS device_profile_scan_history (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  device_id        uuid NOT NULL,
  profile_key      text NOT NULL,
  profile_version  integer NOT NULL,
  scanned_at       timestamptz NOT NULL,
  score            integer,
  grade            text,
  passed           integer NOT NULL DEFAULT 0,
  failed           integer NOT NULL DEFAULT 0,
  unknown          integer NOT NULL DEFAULT 0,
  not_applicable   integer NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS device_profile_scan_history_idx ON device_profile_scan_history (device_id, profile_key, scanned_at DESC);
