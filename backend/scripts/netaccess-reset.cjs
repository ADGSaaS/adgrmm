#!/usr/bin/env node
"use strict";
// Recovery tool for Administration > Security > Network access. Sets the mode back to Off straight in the database, for the day the list
// locks everybody out (including you) and nobody can reach the console to change it. It does not touch the list itself: once you can sign in
// again, fix the addresses and turn it back on.
//
//   node scripts/netaccess-reset.cjs            set the mode to Off (the list is kept)
//   node scripts/netaccess-reset.cjs --status   show the mode, scopes and counts, change nothing
//   node scripts/netaccess-reset.cjs --clear    also empty the main list, the emergency list and the monitoring list
//
// It needs only DATABASE_URL (read from the environment or from backend/.env) and does not use the web app, the API or install.sh:
//   packaged install, Docker:   docker compose -f /opt/adgrmm/docker-compose.yml --env-file /opt/adgrmm/config/compose.env exec adg-backend node scripts/netaccess-reset.cjs
//   packaged install, native:   cd /opt/adgrmm/current/backend && set -a && . /opt/adgrmm/config/adgrmm.env && set +a && ../runtime/bin/node scripts/netaccess-reset.cjs
//   from a source checkout:     cd backend && node scripts/netaccess-reset.cjs
// The API and the web app notice within about ten seconds. The faster alternative is ADG_IGNORE_NETWORK_ALLOWLIST=1 plus a restart.

const path = require("node:path");

try { require(path.join(__dirname, "..", "node_modules", "dotenv")).config({ path: path.join(__dirname, "..", ".env"), quiet: true }); } catch { /* the environment is enough */ }
const { Client } = require("pg");

const args = new Set(process.argv.slice(2));
const raw = process.env.DATABASE_URL || process.env.PG_URL || "";
if (!raw) { console.error("DATABASE_URL is not set."); process.exit(2); }

// Prisma's ?schema=public is not something Postgres understands.
const url = raw.replace(/([?&])schema=[^&]*&?/, "$1").replace(/[?&]$/, "");
const ssl = /^(1|true|yes|on|require)$/i.test(String(process.env.DATABASE_SSL ?? "")) ? { rejectUnauthorized: false } : undefined;

(async () => {
    const db = new Client({ connectionString: url, ssl });
    await db.connect();
    try {
        const exists = await db.query("SELECT to_regclass('public.network_access_policy') AS t");
        if (!exists.rows[0].t) { console.log("There is no network access setting in this database (the migration has not run): nothing to reset."); return; }
        const rows = (await db.query("SELECT organization_id, mode, scopes, jsonb_array_length(entries) AS entries, emergency_list <> '' AS emergency, monitoring_list <> '' AS monitoring FROM network_access_policy")).rows;
        if (!rows.length) { console.log("The network access list was never configured: it is Off."); return; }
        for (const r of rows) {
            const on = Object.entries(r.scopes || {}).filter(([, v]) => v).map(([k]) => k).join(", ") || "none";
            console.log(`organization ${r.organization_id}: mode ${r.mode}, scopes ${on}, ${r.entries} network(s), emergency list ${r.emergency ? "set" : "empty"}, monitoring list ${r.monitoring ? "set" : "empty"}`);
        }
        if (args.has("--status")) return;
        const clear = args.has("--clear");
        const res = clear
            ? await db.query("UPDATE network_access_policy SET mode = 'off', entries = '[]'::jsonb, emergency_list = '', monitoring_list = '', updated_at = now() RETURNING organization_id")
            : await db.query("UPDATE network_access_policy SET mode = 'off', updated_at = now() WHERE mode <> 'off' RETURNING organization_id");
        // A trace in the audit log, best effort (the table or the columns may differ on a very old install).
        try {
            await db.query(
                "INSERT INTO audit_events (action, category, outcome, target_type, target_id, details) VALUES ('network_access.recovery_reset', 'settings', 'success', 'organization', $1, $2::jsonb)",
                [String(rows[0].organization_id), JSON.stringify({ via: "scripts/netaccess-reset.cjs", cleared: clear })],
            );
        } catch { /* optional */ }
        console.log(res.rowCount ? `Done: the mode is now Off${clear ? " and the lists are empty" : ""}. The server notices within about ten seconds.` : "The mode was already Off.");
    } finally {
        await db.end();
    }
})().catch((e) => { console.error(`Could not reset: ${e.message}`); process.exit(1); });
