-- Product-wide network access list (Administration > Security > Network access). Additive only.
-- It replaces the agent network list: one list, one place. The old table stays (unread) so an older release can still start.
CREATE TABLE IF NOT EXISTS network_access_policy (
  organization_id   uuid PRIMARY KEY,
  -- 'off' | 'log' | 'enforce'
  mode              text NOT NULL DEFAULT 'off',
  -- {"agents":bool,"web":bool,"portal":bool,"public":bool,"websockets":bool}
  scopes            jsonb NOT NULL,
  -- [{"cidr":"203.0.113.0/24","label":"","group":"","note":""}]
  entries           jsonb NOT NULL,
  emergency_list    text NOT NULL DEFAULT '',
  monitoring_list   text NOT NULL DEFAULT '',
  proxy_mode        text NOT NULL DEFAULT 'legacy',
  trusted_proxies   text NOT NULL DEFAULT '',
  cloudflare_header boolean NOT NULL DEFAULT false,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  updated_by        uuid
);

-- The refusal log now covers every scope, and says who asked when that is known.
ALTER TABLE agent_network_refusals ADD COLUMN IF NOT EXISTS scope      text NOT NULL DEFAULT 'agents';
ALTER TABLE agent_network_refusals ADD COLUMN IF NOT EXISTS user_id    uuid;
ALTER TABLE agent_network_refusals ADD COLUMN IF NOT EXISTS user_email text;

-- Carry an existing agent network setting over unchanged: the same mode, the same addresses (one row each, comments become the label),
-- the same proxy setting, and the Agents scope only, so nothing but agent traffic is judged. Installs that never used it get no row
-- (the default is Off). Safe to run twice: an existing row is left alone.
INSERT INTO network_access_policy (organization_id, mode, scopes, entries, emergency_list, monitoring_list, proxy_mode, trusted_proxies, cloudflare_header, updated_at, updated_by)
SELECT p.organization_id,
       p.mode,
       '{"agents":true,"web":false,"portal":false,"public":false,"websockets":false}'::jsonb,
       COALESCE((
         SELECT jsonb_agg(jsonb_build_object(
                  'cidr',  btrim(split_part(l.line, '#', 1)),
                  'label', CASE WHEN strpos(l.line, '#') > 0 THEN left(btrim(substr(l.line, strpos(l.line, '#') + 1)), 80) ELSE '' END,
                  'group', 'Agent network (migrated)',
                  'note',  '') ORDER BY l.ord)
         FROM regexp_split_to_table(p.allowlist, E'\r?\n') WITH ORDINALITY AS l(line, ord)
         WHERE btrim(split_part(l.line, '#', 1)) <> ''
       ), '[]'::jsonb),
       '', '',
       p.proxy_mode, p.trusted_proxies, p.cloudflare_header, p.updated_at, p.updated_by
FROM agent_network_policy p
ON CONFLICT (organization_id) DO NOTHING;
