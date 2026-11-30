-- Windows software inventory: the stable id of each program's Uninstall key, and the facts about how it could be removed.
-- The id is a hash the agent makes from the key (scope, user, registry view, key name). It is how a removal names its target;
-- the server never stores or sends an uninstall command.
ALTER TABLE agent_software ADD COLUMN IF NOT EXISTS reg_id text;
ALTER TABLE agent_software ADD COLUMN IF NOT EXISTS uninstall_info jsonb;
CREATE INDEX IF NOT EXISTS idx_agent_software_reg_id ON agent_software (agent_id, reg_id);
