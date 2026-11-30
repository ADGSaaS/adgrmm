-- Public API keys (per user, scoped), test devices for draft script runs, and the extra columns script history needs to label test runs and API runs.
-- Additive only: nothing existing changes meaning.

-- A device that may be the target of a "Test on device" run from the script editor. Off for every existing device.
ALTER TABLE public.devices ADD COLUMN IF NOT EXISTS is_test_device boolean NOT NULL DEFAULT false;
ALTER TABLE public.devices ADD COLUMN IF NOT EXISTS test_device_set_at timestamptz;
CREATE INDEX IF NOT EXISTS devices_is_test_device_idx ON public.devices (is_test_device) WHERE is_test_device;

-- script_runs: 'test' marks a run of an unsaved draft from the editor; draft_hash is the SHA-256 of what ran; api_key_id names the key that started a run through /api/v1.
ALTER TABLE public.script_runs ADD COLUMN IF NOT EXISTS kind text;
ALTER TABLE public.script_runs ADD COLUMN IF NOT EXISTS draft_hash text;
ALTER TABLE public.script_runs ADD COLUMN IF NOT EXISTS api_key_id uuid;
CREATE INDEX IF NOT EXISTS script_runs_api_key_idx ON public.script_runs (api_key_id) WHERE api_key_id IS NOT NULL;

-- API keys. The secret is never stored: secret_hash is the SHA-256 of a 256-bit random value, and key_id (shown in the console, and part of the
-- token) finds the row in constant time. A key never holds more than its owner: the owner's rights are read again on every call.
CREATE TABLE IF NOT EXISTS public.api_keys (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  key_id            text NOT NULL UNIQUE,
  user_id           uuid NOT NULL REFERENCES public.users(id) ON DELETE CASCADE,
  name              text NOT NULL,
  secret_hash       text NOT NULL,
  scopes            text[] NOT NULL DEFAULT '{}',
  script_ids        uuid[],
  customer_ids      uuid[],
  device_ids        uuid[],
  ip_allow          text[],
  rate_limit_per_min integer NOT NULL DEFAULT 60 CHECK (rate_limit_per_min BETWEEN 1 AND 1000),
  expires_at        timestamptz,
  created_at        timestamptz NOT NULL DEFAULT now(),
  last_used_at      timestamptz,
  last_used_ip      text,
  use_count         bigint NOT NULL DEFAULT 0,
  revoked_at        timestamptz,
  revoked_by        uuid,
  rotated_from_id   uuid
);
CREATE INDEX IF NOT EXISTS api_keys_user_idx ON public.api_keys (user_id);

-- Idempotency-Key support on POST /api/v1/scripts/{id}/run: the same key and the same request answer with the same run.
CREATE TABLE IF NOT EXISTS public.api_idempotency (
  api_key_id    uuid NOT NULL REFERENCES public.api_keys(id) ON DELETE CASCADE,
  idem_key      text NOT NULL,
  request_hash  text NOT NULL,
  run_ids       uuid[] NOT NULL DEFAULT '{}',
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (api_key_id, idem_key)
);
CREATE INDEX IF NOT EXISTS api_idempotency_created_idx ON public.api_idempotency (created_at);
