#!/usr/bin/env node
// Escalation levels, saved ticket views, inline edits (priority and assignee) and the People of a customer,
// through the real sign-in. Run against a throwaway backend and database only:
//
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3901 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/tickets-http.e2e.cjs
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const { Client } = require("pg");
const jwt = require("jsonwebtoken");

const BASE = process.env.BASE_URL || "http://127.0.0.1:3901";
const DB_URL = process.env.DATABASE_URL || "";
const SECRET = process.env.JWT_SECRET || "";
const COOKIE = process.env.AUTH_COOKIE_NAME || "auth_token";

if (process.env.ADG_E2E_ALLOW !== "1" || !/e2e/.test(new URL(DB_URL).pathname) || !SECRET) {
    console.error("Refusing to run: set ADG_E2E_ALLOW=1, JWT_SECRET, and a DATABASE_URL naming an e2e database.");
    process.exit(2);
}

const uuid = () => crypto.randomUUID();
const sha256 = (s) => crypto.createHash("sha256").update(s).digest("hex");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures = [];
async function test(name, fn) {
    try { await fn(); passed++; console.log(`  ok    ${name}`); } catch (e) { failures.push(name); console.log(`  FAIL  ${name}\n        ${e?.message ?? e}`); }
}

const call = (path, { method = "GET", token, body } = {}) =>
    fetch(`${BASE}${path}`, { method, headers: { ...(body ? { "content-type": "application/json" } : {}), ...(token ? { cookie: `${COOKIE}=${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
const api = async (path, opts) => { const r = await call(path, opts); let j = null; try { j = await r.json(); } catch { /* empty */ } return { status: r.status, body: j }; };

async function main() {
    const db = new Client({ connectionString: DB_URL });
    await db.connect();
    const q = (sql, params) => db.query(sql, params);
    const org = (await q(`INSERT INTO organizations (name, slug) VALUES ('Default Organization','default') ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id`)).rows[0].id;
    const otherOrg = (await q(`INSERT INTO organizations (name, slug) VALUES ('Other e2e','other-e2e-${Date.now()}') RETURNING id`)).rows[0].id;
    for (const k of ["tickets.read", "tickets.write", "tickets.escalate", "tickets.deescalate", "customers.read", "customers.write", "settings.read", "settings.write"]) await q(`INSERT INTO permissions (permission_key, label, group_key, group_label) VALUES ($1,$1,'x','x') ON CONFLICT DO NOTHING`, [k]);

    const users = [], roles = [], clients = [];
    async function user(label, permissions, orgId = org) {
        const id = uuid(); users.push(id);
        const email = `${label}-${id}@example.test`;
        await q(`INSERT INTO users (id, organization_id, email, first_name, last_name, status, password_hash) VALUES ($1,$2,$3,'E2E',$4,'active','x')`, [id, orgId, email, label]);
        const role = uuid(); roles.push(role);
        await q(`INSERT INTO roles (id, organization_id, scope, name) VALUES ($1,$2,'organization',$3)`, [role, orgId, `e2e-${label}-${id}`]);
        for (const p of permissions) await q(`INSERT INTO role_permissions (role_id, permission_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [role, p]);
        await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)`, [id, role]);
        const jti = uuid();
        await q(`INSERT INTO sessions (id, user_id, refresh_token) VALUES ($1,$2,$3)`, [jti, id, sha256(jti)]);
        return { id, email, token: jwt.sign({ sub: id, email, jti }, SECRET, { expiresIn: "1h" }) };
    }
    const client = async (name) => { const id = uuid(); clients.push(id); await q(`INSERT INTO clients (id, organization_id, name) VALUES ($1,$2,$3)`, [id, org, `${name} ${id.slice(0, 6)}`]); return id; };

    const TECH = ["tickets.read", "tickets.write", "customers.read"];
    const admin = await user("admin", [...TECH, "tickets.escalate", "tickets.deescalate", "settings.read", "settings.write", "customers.write"]);
    const tech = await user("tech", [...TECH, "tickets.escalate"]);
    const plain = await user("plain", TECH);
    const lead = await user("lead", [...TECH, "tickets.escalate", "tickets.deescalate"]);
    const engineer = await user("engineer", TECH);
    const specialist = await user("specialist", TECH);
    const stranger = await user("stranger", TECH, otherOrg);
    const acme = await client("Acme");
    const globex = await client("Globex");

    const newTicket = async (title, extra = {}) => {
        const r = await api("/api/tickets", { method: "POST", token: tech.token, body: { title, ...extra } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        return r.body.id;
    };
    const levels = (l2, l3) => [
        { level: 1, name: "L1", targetKind: "none" },
        { level: 2, name: "L2", targetKind: "user", targetId: l2 },
        { level: 3, name: "L3", targetKind: "user", targetId: l3 },
    ];

    console.log("Escalation settings");
    await test("settings are for people who may change settings, and escalation starts switched off", async () => {
        assert.equal((await api("/api/ticket-escalation/settings", { token: plain.token })).status, 403);
        assert.equal((await api("/api/ticket-escalation/settings", { method: "PUT", token: tech.token, body: {} })).status, 403);
        const s = await api("/api/ticket-escalation/settings", { token: admin.token });
        assert.equal(s.status, 200);
        assert.equal(s.body.enabled, false);
        const sum = await api("/api/ticket-escalation", { token: plain.token });
        assert.equal(sum.body.enabled, false);
    });
    await test("escalating before it is set up is refused with a reason", async () => {
        const id = await newTicket("before setup");
        const r = await api(`/api/tickets/${id}/escalate`, { method: "POST", token: tech.token, body: {} });
        assert.equal(r.status, 400);
        assert.match(JSON.stringify(r.body), /not set up/);
    });
    await test("bad settings are refused: one level, a stranger as target, switched on with nothing named", async () => {
        const put = (body) => api("/api/ticket-escalation/settings", { method: "PUT", token: admin.token, body });
        assert.equal((await put({ enabled: true, levels: [{ level: 1, name: "L1" }] })).status, 400);
        assert.equal((await put({ enabled: true, levels: [] })).status, 400);
        assert.equal((await put({ enabled: false, levels: levels(stranger.id, engineer.id) })).status, 400);
    });
    await test("an administrator names three levels and maps them", async () => {
        const r = await api("/api/ticket-escalation/settings", { method: "PUT", token: admin.token, body: { enabled: true, raisePriority: true, requireReason: true, notify: false, levels: levels(engineer.id, specialist.id) } });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.levels.length, 3);
        const sum = await api("/api/ticket-escalation", { token: plain.token });
        assert.equal(sum.body.enabled, true);
        assert.deepEqual(sum.body.levels.map((l) => l.name), ["L1", "L2", "L3"]);
    });

    console.log("Moving a ticket");
    let t1;
    await test("who may escalate and who may de-escalate follows the permissions", async () => {
        t1 = await newTicket("printer is down", { priority: "medium", clientId: acme });
        assert.equal((await api(`/api/tickets/${t1}/escalate`, { method: "POST", token: plain.token, body: { reason: "x" } })).status, 403);
        assert.equal((await api(`/api/tickets/${t1}/deescalate`, { method: "POST", token: tech.token, body: { reason: "x" } })).status, 403);
        assert.equal((await api(`/api/tickets/${t1}/escalate`, { method: "POST", token: stranger.token, body: { reason: "x" } })).status, 403);
        const other = await api(`/api/tickets/${t1}/escalate`, { method: "POST", token: (await user("othertech", [...TECH, "tickets.escalate"], otherOrg)).token, body: { reason: "x" } });
        assert.equal(other.status, 404, "a ticket of another organization is not found");
    });
    await test("a reason is required when the setting says so", async () => {
        const r = await api(`/api/tickets/${t1}/escalate`, { method: "POST", token: tech.token, body: {} });
        assert.equal(r.status, 400);
        assert.match(JSON.stringify(r.body), /why/);
    });
    await test("L1 to L2 reassigns, raises the priority, leaves a note, a history row and an audit entry", async () => {
        const r = await api(`/api/tickets/${t1}/escalate`, { method: "POST", token: tech.token, body: { reason: "Needs a server admin" } });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.level, 2);
        assert.equal(r.body.assigneeUserId, engineer.id, "move result");
        assert.equal(r.body.priority, "high");
        const t = (await api(`/api/tickets/${t1}`, { token: tech.token })).body;
        assert.equal(t.escalationLevel, 2);
        assert.equal(t.escalationLevelName, "L2");
        assert.equal(t.assigneeUserId, engineer.id, "ticket after");
        const note = (await q(`SELECT body, is_internal FROM ticket_activity WHERE ticket_id = $1 AND kind = 'note'`, [t1])).rows[0];
        assert.match(note.body, /^Escalated L1 to L2 by .+: Needs a server admin$/);
        assert.equal(note.is_internal, true);
        const h = (await api(`/api/tickets/${t1}/escalations`, { token: tech.token })).body;
        assert.equal(h.length, 1);
        assert.equal(h[0].reason, "Needs a server admin");
        assert.equal(h[0].toName, "L2");
        await sleep(400);
        const a = (await q(`SELECT actor_user_id, details FROM audit_events WHERE action = 'ticket.escalate' AND outcome = 'success' AND target_id = $1`, [t1])).rows[0];
        assert.equal(a.actor_user_id, tech.id, "audit actor");
        assert.equal(a.details.reason, "Needs a server admin");
    });
    await test("L2 to L3, and then the top cannot go further", async () => {
        assert.equal((await api(`/api/tickets/${t1}/escalate`, { method: "POST", token: tech.token, body: { reason: "again" } })).body.assigneeUserId, specialist.id);
        const r = await api(`/api/tickets/${t1}/escalate`, { method: "POST", token: tech.token, body: { reason: "again" } });
        assert.equal(r.status, 400);
        assert.match(JSON.stringify(r.body), /highest/);
    });
    await test("a lead moves it back down, and the first level cannot be lowered", async () => {
        const d = await api(`/api/tickets/${t1}/deescalate`, { method: "POST", token: lead.token, body: { reason: "fixed upstream" } });
        assert.equal(d.status, 200);
        assert.equal(d.body.level, 2);
        assert.equal(d.body.assigneeUserId, engineer.id);
        assert.equal((await api(`/api/tickets/${t1}/deescalate`, { method: "POST", token: lead.token, body: { reason: "r" } })).body.level, 1);
        const r = await api(`/api/tickets/${t1}/deescalate`, { method: "POST", token: lead.token, body: { reason: "r" } });
        assert.equal(r.status, 400);
        assert.match(JSON.stringify(r.body), /first/);
        assert.equal((await api(`/api/tickets/${t1}/escalations`, { token: tech.token })).body.length, 4);
    });
    await test("a customer's own target replaces the default for that customer only", async () => {
        const put = await api(`/api/ticket-escalation/customers/${globex}`, { method: "PUT", token: admin.token, body: { levels: [{ level: 2, targetKind: "user", targetId: lead.id }] } });
        assert.equal(put.status, 200, JSON.stringify(put.body));
        assert.equal(put.body.overrides.length, 1);
        const g = await newTicket("globex problem", { clientId: globex });
        const a = await newTicket("acme problem", { clientId: acme });
        assert.equal((await api(`/api/tickets/${g}/escalate`, { method: "POST", token: tech.token, body: { reason: "r" } })).body.assigneeUserId, lead.id);
        assert.equal((await api(`/api/tickets/${a}/escalate`, { method: "POST", token: tech.token, body: { reason: "r" } })).body.assigneeUserId, engineer.id);
        const del = await api(`/api/ticket-escalation/customers/${globex}`, { method: "DELETE", token: admin.token });
        assert.equal(del.body.overrides.length, 0);
    });
    await test("the Escalated filter finds only tickets above the first level", async () => {
        const all = (await api("/api/tickets?escalated=1&pageSize=200", { token: tech.token })).body;
        assert.ok(all.length >= 2 && all.every((t) => t.escalationLevel > 1));
        assert.ok(!all.some((t) => t.id === t1), "t1 was brought back to L1");
        const l1 = (await api("/api/tickets?level=1&pageSize=200", { token: tech.token })).body;
        assert.ok(l1.some((t) => t.id === t1));
    });
    await test("a resolved ticket cannot be escalated", async () => {
        const id = await newTicket("done already");
        await q(`UPDATE tickets SET status = 'resolved' WHERE id = $1`, [id]);
        assert.equal((await api(`/api/tickets/${id}/escalate`, { method: "POST", token: tech.token, body: { reason: "r" } })).status, 400);
    });

    console.log("Inline edits");
    await test("priority and assignee change from the row, are audited, and a person of another organization is refused", async () => {
        const id = await newTicket("inline");
        const r = await api(`/api/tickets/${id}`, { method: "PATCH", token: tech.token, body: { priority: "urgent", assigneeUserId: engineer.id } });
        assert.equal(r.status, 200);
        const t = (await api(`/api/tickets/${id}`, { token: tech.token })).body;
        assert.equal(t.priority, "urgent");
        assert.equal(t.assigneeUserId, engineer.id);
        assert.equal((await api(`/api/tickets/${id}`, { method: "PATCH", token: plain.token, body: { priority: "low" } })).status, 200, "tickets.write holders may edit");
        assert.equal((await api(`/api/tickets/${id}`, { method: "PATCH", token: tech.token, body: { assigneeUserId: stranger.id } })).status, 400);
        assert.equal((await api(`/api/tickets/${id}`, { method: "PATCH", token: tech.token, body: { assigneeUserId: null } })).status, 200);
        await sleep(400);
        const a = (await q(`SELECT details FROM audit_events WHERE action = 'ticket.update' AND target_id = $1 ORDER BY created_at ASC LIMIT 1`, [id])).rows[0];
        assert.equal(a.details.priority, "urgent");
        assert.equal(a.details.assigneeUserId, engineer.id);
        const hist = (await api(`/api/tickets/${id}/history`, { token: tech.token })).body;
        assert.ok(hist.some((h) => /priority/.test(h.what)) && hist.some((h) => /assignee/.test(h.what)));
    });
    await test("a person without the right to write tickets cannot edit from the row", async () => {
        const reader = await user("reader", ["tickets.read"]);
        const id = await newTicket("read only");
        assert.equal((await api(`/api/tickets/${id}`, { method: "PATCH", token: reader.token, body: { priority: "low" } })).status, 403);
    });

    console.log("Saved views");
    let mine, shared;
    await test("a view keeps filters, several priorities work, and names are unique per person", async () => {
        const c = await api("/api/ticket-views", { method: "POST", token: tech.token, body: { name: "Medium or high", filters: { priorities: ["medium", "high"], statuses: ["open"], junk: 1 } } });
        assert.equal(c.status, 201, JSON.stringify(c.body));
        mine = c.body;
        assert.deepEqual(mine.filters, { statuses: ["open"], priorities: ["medium", "high"] });
        assert.equal((await api("/api/ticket-views", { method: "POST", token: tech.token, body: { name: "medium or HIGH", filters: {} } })).status, 409);
        assert.equal((await api("/api/ticket-views", { method: "POST", token: tech.token, body: { name: "bad", filters: { priorities: ["huge"] } } })).status, 400);
        const mh = (await api("/api/tickets?priorities=medium,high&pageSize=200", { token: tech.token })).body;
        assert.ok(mh.length > 0 && mh.every((t) => t.priority === "medium" || t.priority === "high"));
    });
    await test("my default is mine alone and comes back with the list", async () => {
        assert.equal((await api("/api/ticket-views", { token: tech.token })).body.defaultViewId, null);
        const p = await api(`/api/ticket-views/${mine.id}`, { method: "PATCH", token: tech.token, body: { makeDefault: true } });
        assert.equal(p.status, 200);
        const l = (await api("/api/ticket-views", { token: tech.token })).body;
        assert.equal(l.defaultViewId, mine.id);
        assert.equal(l.items.find((v) => v.id === mine.id).isDefault, true);
        assert.equal((await api("/api/ticket-views", { token: lead.token })).body.defaultViewId, null);
        assert.equal((await api("/api/ticket-views", { token: lead.token })).body.items.length, 0, "a private view is not shown to others");
        // A new default replaces the old one.
        const second = (await api("/api/ticket-views", { method: "POST", token: tech.token, body: { name: "Mine two", filters: { assignee: "me" }, makeDefault: true } })).body;
        assert.equal((await api("/api/ticket-views", { token: tech.token })).body.defaultViewId, second.id);
        assert.equal((await q(`SELECT count(*)::int AS n FROM ticket_saved_view_defaults WHERE user_id = $1`, [tech.id])).rows[0].n, 1);
        await api(`/api/ticket-views/${second.id}`, { method: "PATCH", token: tech.token, body: { makeDefault: false } });
        assert.equal((await api("/api/ticket-views", { token: tech.token })).body.defaultViewId, null);
    });
    await test("a shared view is read only for the others, who may make it their default", async () => {
        shared = (await api("/api/ticket-views", { method: "POST", token: tech.token, body: { name: "Team escalations", filters: { escalated: true }, shared: true } })).body;
        const seen = (await api("/api/ticket-views", { token: lead.token })).body.items;
        assert.equal(seen.length, 1);
        assert.equal(seen[0].mine, false);
        assert.equal((await api(`/api/ticket-views/${shared.id}`, { method: "PATCH", token: lead.token, body: { name: "hijack" } })).status, 403);
        assert.equal((await api(`/api/ticket-views/${shared.id}`, { method: "DELETE", token: lead.token })).status, 403);
        assert.equal((await api(`/api/ticket-views/${shared.id}`, { method: "PATCH", token: lead.token, body: { makeDefault: true } })).status, 200);
        assert.equal((await api("/api/ticket-views", { token: lead.token })).body.defaultViewId, shared.id);
        assert.equal((await api("/api/ticket-views", { token: stranger.token })).body.items.length, 0, "another organization sees nothing");
        assert.equal((await api(`/api/ticket-views/${mine.id}`, { method: "DELETE", token: lead.token })).status, 404, "a private view of somebody else is not found");
        assert.equal((await api(`/api/ticket-views/${shared.id}`, { method: "DELETE", token: tech.token })).status, 200);
        assert.equal((await api("/api/ticket-views", { token: lead.token })).body.defaultViewId, null, "the default goes with the view");
    });

    console.log("People");
    let personId;
    await test("a person is added, found by search, changed and counted", async () => {
        const c = await api(`/api/customers/${acme}/people`, { method: "POST", token: admin.token, body: { name: "Pat Jones", email: "Pat@Acme.Example", phone: "555-0100", role: "technical" } });
        assert.equal(c.status, 201, JSON.stringify(c.body));
        personId = c.body.id;
        assert.equal(c.body.email, "pat@acme.example");
        assert.equal(c.body.isPrimary, true, "the first person is the main contact");
        assert.equal((await api(`/api/customers/${acme}/people`, { method: "POST", token: admin.token, body: { name: "Dup", email: "pat@acme.example" } })).status, 409);
        assert.equal((await api(`/api/customers/${acme}/people`, { method: "POST", token: tech.token, body: { name: "No" } })).status, 403);
        const t = await newTicket("pat asked", { clientId: acme, requesterCustomerContactId: personId });
        await newTicket("pat asked again", { clientId: acme, requesterCustomerContactId: personId });
        const list = (await api(`/api/customers/${acme}/people?q=jones`, { token: tech.token })).body;
        assert.equal(list.items.length, 1);
        assert.equal(list.items[0].ticketCount, 2);
        assert.equal((await api(`/api/customers/${acme}/people?q=nobody`, { token: tech.token })).body.items.length, 0);
        const u = await api(`/api/customers/${acme}/people/${personId}`, { method: "PATCH", token: admin.token, body: { phone: "555-0199", role: "billing" } });
        assert.equal(u.body.phone, "555-0199");
        assert.equal(u.body.role, "billing");
        assert.ok(t);
    });
    await test("requesters only tickets know are listed, and one click makes them a person", async () => {
        const id = await newTicket("from email", { clientId: acme });
        const contact = (await q(`INSERT INTO contacts (organization_id, name, email) VALUES ($1,'Casey Mail','casey@acme.example') RETURNING id`, [org])).rows[0].id;
        await q(`UPDATE tickets SET requester_contact_id = $1 WHERE id = $2`, [contact, id]);
        const list = (await api(`/api/customers/${acme}/people`, { token: tech.token })).body.items;
        const known = list.find((p) => p.email === "casey@acme.example");
        assert.equal(known.source, "ticket");
        assert.equal(known.id, null);
        assert.equal(known.ticketCount, 1);
        const picker = (await api(`/api/ticket-contacts?clientId=${acme}&q=casey&known=1`, { token: tech.token })).body.items;
        assert.equal(picker[0].id, null);
        const add = await api(`/api/customers/${acme}/people`, { method: "POST", token: admin.token, body: { name: known.name, email: known.email } });
        assert.equal(add.status, 201);
        const after = (await api(`/api/customers/${acme}/people`, { token: tech.token })).body.items.filter((p) => p.email === "casey@acme.example");
        assert.equal(after.length, 1);
        assert.equal(after[0].source, "contact");
        assert.equal(after[0].ticketCount, 1, "their earlier ticket still counts, matched by email");
    });
    await test("adding a person by email through the ticket form still works", async () => {
        const r = await api("/api/ticket-contacts", { method: "POST", token: tech.token, body: { clientId: acme, name: "Quinn", email: "quinn@acme.example" } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        const find = (await api(`/api/ticket-contacts?clientId=${acme}&q=quinn@`, { token: tech.token })).body.items;
        assert.equal(find.length, 1);
    });
    await test("another customer's list and a stranger's access are separate, and removing keeps tickets", async () => {
        assert.equal((await api(`/api/customers/${globex}/people`, { token: tech.token })).body.items.length, 0);
        assert.equal((await api(`/api/customers/${acme}/people`, { token: stranger.token })).status, 404, "a customer of another organization is not found");
        assert.equal((await api(`/api/customers/${acme}/people/${personId}`, { method: "PATCH", token: admin.token, body: { email: "nope" } })).status, 400);
        const del = await api(`/api/customers/${acme}/people/${personId}`, { method: "DELETE", token: admin.token });
        assert.equal(del.status, 200);
        assert.equal(del.body.ticketCount, 2);
        assert.equal((await q(`SELECT count(*)::int AS n FROM tickets WHERE client_id = $1 AND subject LIKE 'pat asked%'`, [acme])).rows[0].n, 2);
    });

    // ------------------------------------------------------------------ clean up
    await q(`DELETE FROM tickets WHERE client_id = ANY($1) OR organization_id = $2`, [clients, otherOrg]);
    await q(`DELETE FROM tickets WHERE assignee_user_id = ANY($1) OR subject IN ('before setup','done already','read only','inline')`, [users]);
    await q(`DELETE FROM ticket_saved_views WHERE user_id = ANY($1)`, [users]);
    await q(`DELETE FROM ticket_escalation_levels WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM ticket_escalation_config WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM clients WHERE id = ANY($1)`, [clients]);
    await q(`DELETE FROM sessions WHERE user_id = ANY($1)`, [users]);
    await q(`DELETE FROM user_roles WHERE user_id = ANY($1)`, [users]);
    await q(`DELETE FROM users WHERE id = ANY($1)`, [users]);
    await q(`DELETE FROM roles WHERE id = ANY($1)`, [roles]);
    await db.end();

    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) { console.log(failures.map((f) => `  - ${f}`).join("\n")); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
