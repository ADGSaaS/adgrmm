-- Agent network allow-list (Administration > Security) and the trusted-proxy setting it relies on.
-- Additive only. The defaults change nothing: the list is off, and the proxy setting is "legacy" (what older versions did).
CREATE TABLE IF NOT EXISTS agent_network_policy (
  organization_id    uuid PRIMARY KEY,
  -- 'off' | 'log' | 'enforce'
  mode               text NOT NULL DEFAULT 'off',
  -- One address or CIDR range per line (IPv4 or IPv6). '#' starts a comment.
  allowlist          text NOT NULL DEFAULT '',
  -- 'legacy' | 'none' | 'private' | 'list': whose X-Forwarded-For / CF-Connecting-IP may be believed.
  proxy_mode         text NOT NULL DEFAULT 'legacy',
  trusted_proxies    text NOT NULL DEFAULT '',
  cloudflare_header  boolean NOT NULL DEFAULT false,
  updated_at         timestamptz NOT NULL DEFAULT now(),
  updated_by         uuid
);

-- The most recent refusals (or, in log-only mode, what would have been refused). Repeats from one address are counted in one row.
CREATE TABLE IF NOT EXISTS agent_network_refusals (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id  uuid NOT NULL,
  first_at         timestamptz NOT NULL DEFAULT now(),
  last_at          timestamptz NOT NULL DEFAULT now(),
  address          text NOT NULL,
  family           text NOT NULL,
  method           text,
  path             text,
  device_id        uuid,
  device_name      text,
  reason           text NOT NULL,
  enforced         boolean NOT NULL DEFAULT false,
  count            integer NOT NULL DEFAULT 1
);
CREATE INDEX IF NOT EXISTS agent_network_refusals_recent_idx ON agent_network_refusals (organization_id, last_at DESC);

-- The address each agent last reached the server from, so enabling the list can warn about agents it would lock out.
CREATE TABLE IF NOT EXISTS agent_network_seen (
  agent_id      uuid PRIMARY KEY,
  device_id     uuid,
  address       text NOT NULL,
  last_seen_at  timestamptz NOT NULL DEFAULT now()
);
