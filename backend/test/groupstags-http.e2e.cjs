#!/usr/bin/env node
// User groups as assignment teams and ticket tags, through the real sign-in. Run against a throwaway backend and database only:
//
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3901 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/groupstags-http.e2e.cjs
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
    const otherOrg = (await q(`INSERT INTO organizations (name, slug) VALUES ('Other gt e2e','other-gt-e2e-${Date.now()}') RETURNING id`)).rows[0].id;
    for (const k of ["tickets.read", "tickets.write", "tickets.escalate", "tickets.deescalate", "customers.read", "settings.read", "settings.write", "groups.read", "groups.write"]) await q(`INSERT INTO permissions (permission_key, label, group_key, group_label) VALUES ($1,$1,'x','x') ON CONFLICT DO NOTHING`, [k]);

    const users = [], roles = [], clients = [], groups = [];
    async function user(label, permissions, orgId = org) {
        const id = uuid(); users.push(id);
        const email = `${label}-${id}@example.test`;
        await q(`INSERT INTO users (id, organization_id, email, first_name, last_name, status, password_hash) VALUES ($1,$2,$3,'GT',$4,'active','x')`, [id, orgId, email, label]);
        const role = uuid(); roles.push(role);
        await q(`INSERT INTO roles (id, organization_id, scope, name) VALUES ($1,$2,'organization',$3)`, [role, orgId, `gt-${label}-${id}`]);
        for (const p of permissions) await q(`INSERT INTO role_permissions (role_id, permission_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [role, p]);
        await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)`, [id, role]);
        const jti = uuid();
        await q(`INSERT INTO sessions (id, user_id, refresh_token) VALUES ($1,$2,$3)`, [jti, id, sha256(jti)]);
        return { id, email, token: jwt.sign({ sub: id, email, jti }, SECRET, { expiresIn: "1h" }) };
    }
    const client = async (name) => { const id = uuid(); clients.push(id); await q(`INSERT INTO clients (id, organization_id, name) VALUES ($1,$2,$3)`, [id, org, `${name} ${id.slice(0, 6)}`]); return id; };

    const TECH = ["tickets.read", "tickets.write", "customers.read"];
    const admin = await user("admin", [...TECH, "settings.read", "settings.write", "groups.read", "groups.write", "tickets.escalate", "tickets.deescalate"]);
    const sam = await user("sam", TECH);        // IT Support
    const sue = await user("sue", TECH);        // IT Support
    const dee = await user("dee", TECH);        // Design Technology
    const outsider = await user("outsider", TECH);
    const reader = await user("reader", ["tickets.read"]);
    const limited = await user("limited", TECH); // sees only Acme, and what is handed to them or their team
    const stranger = await user("stranger", [...TECH, "settings.read", "settings.write"], otherOrg);
    const acme = await client("Acme");
    const globex = await client("Globex");
    await q(`INSERT INTO user_client_access (user_id, client_id) VALUES ($1,$2)`, [limited.id, acme]);

    const mk = async (name, extra = {}) => {
        const r = await api("/api/admin/groups", { method: "POST", token: admin.token, body: { name: `${name} ${uuid().slice(0, 6)}`, ...extra } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        groups.push(r.body.id);
        return r.body.id;
    };
    const newTicket = async (token, title, extra = {}) => {
        const r = await api("/api/tickets", { method: "POST", token, body: { title, ...extra } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        return r.body.id;
    };
    const list = async (token, qs) => { const r = await api(`/api/tickets?pageSize=200${qs ? `&${qs}` : ""}`, { token }); assert.equal(r.status, 200, JSON.stringify(r.body)); return r.body; };
    const ids = (rows) => rows.map((t) => t.id);
    const get = async (token, id) => api(`/api/tickets/${id}`, { token });

    console.log("Groups as teams");
    let itSupport, design, strangerGroup;
    await test("a group gets a description and a colour, and bad ones are refused", async () => {
        itSupport = await mk("IT Support", { description: "First line", color: "#1A73E8", memberIds: [sam.id, sue.id] });
        design = await mk("Design Technology", { memberIds: [dee.id, sue.id] });
        const g = await api(`/api/admin/groups/${itSupport}`, { token: admin.token });
        assert.equal(g.body.color, "#1a73e8", "colour is stored lower case");
        assert.equal(g.body.description, "First line");
        assert.equal(g.body.memberCount, 2);
        assert.equal((await api("/api/admin/groups", { method: "POST", token: admin.token, body: { name: `Bad colour ${uuid().slice(0, 4)}`, color: "red" } })).status, 400);
        assert.equal((await api("/api/admin/groups", { method: "POST", token: admin.token, body: { name: `Long ${uuid().slice(0, 4)}`, description: "x".repeat(201) } })).status, 400);
        const patched = await api(`/api/admin/groups/${design}`, { method: "PATCH", token: admin.token, body: { color: "#7e57c2", description: "Design techs" } });
        assert.equal(patched.status, 200);
        const dto = (await api(`/api/admin/groups/${design}`, { token: admin.token })).body;
        assert.equal(dto.color, "#7e57c2");
        const strangerG = await api("/api/admin/groups", { method: "POST", token: stranger.token, body: { name: `Foreign ${uuid().slice(0, 6)}` } });
        // the stranger has no groups permission: only proves the route is guarded
        assert.equal(strangerG.status, 403);
        strangerGroup = uuid();
        await q(`INSERT INTO user_groups (id, organization_id, name) VALUES ($1,$2,$3)`, [strangerGroup, otherOrg, `Foreign ${strangerGroup.slice(0, 6)}`]);
        groups.push(strangerGroup);
    });

    let t1, t2, t3;
    await test("a ticket can be assigned to a group on creation; the group appears and no person is set", async () => {
        t1 = await newTicket(sam.token, "gt printer", { clientId: acme, assignedGroupId: itSupport, priority: "medium" });
        const t = (await get(admin.token, t1)).body;
        assert.equal(t.assignedGroupId, itSupport);
        assert.match(t.assignedGroupName, /^IT Support/);
        assert.equal(t.assignedGroupColor, "#1a73e8");
        assert.equal(t.assigneeUserId, null);
        const row = (await list(admin.token)).find((x) => x.id === t1);
        assert.equal(row.assignedGroupId, itSupport);
    });
    await test("a group of another organization, or a made-up one, is refused", async () => {
        const a = await api("/api/tickets", { method: "POST", token: sam.token, body: { title: "gt foreign", assignedGroupId: strangerGroup } });
        assert.equal(a.status, 400);
        assert.match(JSON.stringify(a.body), /does not exist/);
        const b = await api(`/api/tickets/${t1}`, { method: "PATCH", token: sam.token, body: { assignedGroupId: uuid() } });
        assert.equal(b.status, 400);
        const c = await api(`/api/tickets/${t1}`, { method: "PATCH", token: sam.token, body: { assignedGroupId: "nope" } });
        assert.equal(c.status, 400);
        assert.equal((await get(admin.token, t1)).body.assignedGroupId, itSupport, "unchanged");
    });
    await test("the team list says how many open tickets each team holds and which ones the person is in", async () => {
        const r = await api("/api/ticket-groups", { token: sam.token });
        assert.equal(r.status, 200);
        const it = r.body.items.find((g) => g.id === itSupport);
        assert.equal(it.isMember, true);
        assert.equal(it.memberCount, 2);
        assert.ok(it.open >= 1 && it.waiting >= 1);
        assert.equal(r.body.items.find((g) => g.id === design).isMember, false);
        assert.ok(!r.body.items.some((g) => g.id === strangerGroup), "no group of another organization");
        assert.equal((await api("/api/ticket-groups", { token: undefined })).status, 401);
    });

    console.log("Filters for teams");
    await test("Assigned to my groups lists what is handed to a team the person is in, and nothing else", async () => {
        t2 = await newTicket(dee.token, "gt design wall", { clientId: acme, assignedGroupId: design });
        t3 = await newTicket(sam.token, "gt nobody's", { clientId: acme });
        const mine = ids(await list(sam.token, "group=mine"));
        assert.ok(mine.includes(t1) && !mine.includes(t2) && !mine.includes(t3));
        const sues = ids(await list(sue.token, "group=mine"));
        assert.ok(sues.includes(t1) && sues.includes(t2), "sue is in both teams");
        assert.ok(!ids(await list(outsider.token, "group=mine")).includes(t1), "a person in no group has no group tickets");
    });
    await test("Assigned to group X and tickets of no team", async () => {
        const x = ids(await list(admin.token, `group=${design}`));
        assert.ok(x.includes(t2) && !x.includes(t1));
        const none = ids(await list(admin.token, "group=none"));
        assert.ok(none.includes(t3) && !none.includes(t1));
        assert.equal((await api("/api/tickets?group=banana", { token: admin.token })).status, 400);
    });
    await test("Unassigned within a group: still waiting for a person; picking it up keeps the team", async () => {
        const waiting = ids(await list(sam.token, `group=${itSupport}&assignee=unassigned`));
        assert.ok(waiting.includes(t1));
        const pick = await api(`/api/tickets/${t1}`, { method: "PATCH", token: sam.token, body: { assigneeUserId: sam.id } });
        assert.equal(pick.status, 200, JSON.stringify(pick.body));
        const t = (await get(sam.token, t1)).body;
        assert.equal(t.assigneeUserId, sam.id);
        assert.equal(t.assignedGroupId, itSupport, "the team stays");
        assert.ok(!ids(await list(sam.token, `group=${itSupport}&assignee=unassigned`)).includes(t1), "no longer waiting");
        assert.ok(ids(await list(sam.token, `group=${itSupport}`)).includes(t1), "still the team's");
        // put it back for the next steps
        assert.equal((await api(`/api/tickets/${t1}`, { method: "PATCH", token: sam.token, body: { assigneeUserId: null } })).status, 200);
    });
    await test("My tickets includes the team's waiting tickets only for a person who chose it", async () => {
        assert.ok(!ids(await list(sue.token, "assignee=me")).includes(t1), "off by default");
        const before = (await api("/api/ticket-queues/counts", { token: sue.token })).body;
        assert.equal((await api("/api/ticket-prefs", { method: "PUT", token: sue.token, body: { mineIncludesGroups: "yes" } })).status, 400);
        const on = await api("/api/ticket-prefs", { method: "PUT", token: sue.token, body: { mineIncludesGroups: true } });
        assert.equal(on.status, 200);
        assert.equal(on.body.mineIncludesGroups, true);
        assert.equal((await api("/api/ticket-prefs", { token: sue.token })).body.mineIncludesGroups, true);
        const mine = ids(await list(sue.token, "assignee=me"));
        assert.ok(mine.includes(t1) && mine.includes(t2));
        assert.ok(!ids(await list(outsider.token, "assignee=me")).includes(t1), "someone else's choice does not leak");
        const after = (await api("/api/ticket-queues/counts", { token: sue.token })).body;
        assert.ok(after.mine >= before.mine + 2, "the count follows the choice");
        assert.ok(after.myGroups >= 2 && after.myGroupsWaiting >= 2);
        await api("/api/ticket-prefs", { method: "PUT", token: sue.token, body: { mineIncludesGroups: false } });
        assert.ok(!ids(await list(sue.token, "assignee=me")).includes(t1));
    });
    await test("saved views keep the team and the tag match, and a bad team is refused", async () => {
        const make = (filters, name) => api("/api/ticket-views", { method: "POST", token: sue.token, body: { name: `${name} ${uuid().slice(0, 5)}`, filters } });
        const v = await make({ group: "mine", assignee: "unassigned", tags: ["vip", "printer"], tagMatch: "all" }, "My groups waiting");
        assert.equal(v.status, 201, JSON.stringify(v.body));
        assert.equal(v.body.filters.group, "mine");
        assert.equal(v.body.filters.tagMatch, "all");
        assert.deepEqual(v.body.filters.tags, ["vip", "printer"]);
        assert.equal((await make({ group: "everyone" }, "bad")).status, 400);
        assert.equal((await make({ tagMatch: "most" }, "bad2")).status, 400);
        const g = await make({ group: design }, "design view");
        assert.equal(g.status, 201);
        assert.equal(g.body.filters.group, design);
        await api("/api/ticket-views", { token: sue.token }).then(async (r) => { for (const x of r.body.items) await api(`/api/ticket-views/${x.id}`, { method: "DELETE", token: sue.token }); });
    });

    console.log("Assigning, history and audit");
    await test("changing the team is recorded in the history and the audit log; clearing it works", async () => {
        const id = await newTicket(sam.token, "gt handoff", { clientId: acme });
        const r = await api(`/api/tickets/${id}`, { method: "PATCH", token: sam.token, body: { assignedGroupId: design } });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        const h = (await api(`/api/tickets/${id}/history`, { token: sam.token })).body;
        assert.ok(h.some((x) => /^team: - -> Design Technology/.test(x.what)), JSON.stringify(h));
        const a = (await q(`SELECT details, actor_user_id FROM audit_events WHERE action = 'ticket.update' AND target_id = $1 ORDER BY created_at DESC LIMIT 1`, [id])).rows[0];
        assert.equal(a.actor_user_id, sam.id);
        assert.match(JSON.stringify(a.details), /assignedGroupId/);
        const cleared = await api(`/api/tickets/${id}`, { method: "PATCH", token: sam.token, body: { assignedGroupId: null } });
        assert.equal(cleared.status, 200);
        assert.equal((await get(sam.token, id)).body.assignedGroupId, null);
    });
    await test("only people who may write tickets can change the team", async () => {
        assert.equal((await api(`/api/tickets/${t1}`, { method: "PATCH", token: reader.token, body: { assignedGroupId: design } })).status, 403);
        assert.equal((await api(`/api/tickets/${t1}`, { method: "PATCH", token: stranger.token, body: { assignedGroupId: design } })).status, 404);
        assert.equal((await get(admin.token, t1)).body.assignedGroupId, itSupport);
    });
    await test("deleting a group takes its tickets out of the team and keeps the tickets", async () => {
        const g = await mk("Temp team", { memberIds: [sam.id] });
        const id = await newTicket(sam.token, "gt in temp team", { assignedGroupId: g });
        assert.equal((await api(`/api/admin/groups/${g}`, { method: "DELETE", token: admin.token })).status, 200);
        const t = (await get(sam.token, id)).body;
        assert.equal(t.assignedGroupId, null);
        assert.equal(t.title, "gt in temp team");
    });

    console.log("Who is told");
    const notices = async (user, tid) => (await q(`SELECT title, body FROM ticket_notices WHERE user_id = $1 AND ticket_id = $2 AND kind = 'group_assigned'`, [user.id, tid])).rows;
    await test("the setting starts as in-app only, and only administrators change it", async () => {
        const s = await api("/api/admin/ticket-group-settings", { token: admin.token });
        assert.equal(s.status, 200);
        assert.equal(s.body.mode, "in_app");
        assert.equal((await api("/api/admin/ticket-group-settings", { token: sam.token })).status, 403);
        assert.equal((await api("/api/admin/ticket-group-settings", { method: "PUT", token: sam.token, body: { mode: "off" } })).status, 403);
        assert.equal((await api("/api/admin/ticket-group-settings", { method: "PUT", token: admin.token, body: { mode: "sms" } })).status, 400);
    });
    await test("in-app: each member of the team gets a notice, except the person who assigned it", async () => {
        const id = await newTicket(sam.token, "gt notice", { assignedGroupId: itSupport });
        assert.equal((await notices(sam, id)).length, 0, "not the person who did it");
        const n = await notices(sue, id);
        assert.equal(n.length, 1);
        assert.match(n[0].title, /waiting for IT Support/);
        assert.equal((await notices(dee, id)).length, 0, "not a member");
        const seen = await api("/api/sla/notices", { token: sue.token });
        assert.ok(seen.body.items.some((x) => x.ticketId === id && x.kind === "group_assigned"), "the Tickets list shows it");
    });
    await test("a ticket moved to another team notifies that team", async () => {
        const id = await newTicket(admin.token, "gt moved", { assignedGroupId: itSupport });
        await api(`/api/tickets/${id}`, { method: "PATCH", token: admin.token, body: { assignedGroupId: design } });
        assert.equal((await notices(dee, id)).length, 1);
        assert.equal((await notices(sue, id)).length, 2, "sue is in both teams");
    });
    await test("off: nobody is told, the ticket still shows in the team's filter", async () => {
        const r = await api("/api/admin/ticket-group-settings", { method: "PUT", token: admin.token, body: { mode: "off" } });
        assert.equal(r.body.mode, "off");
        const id = await newTicket(admin.token, "gt quiet", { assignedGroupId: itSupport });
        assert.equal((await notices(sue, id)).length, 0);
        assert.ok(ids(await list(sue.token, "group=mine")).includes(id));
    });
    await test("email: every member except the actor is a recipient, and the ticket says what happened", async () => {
        const r = await api("/api/admin/ticket-group-settings", { method: "PUT", token: admin.token, body: { mode: "email" } });
        assert.equal(r.body.mode, "email");
        const rule = (await q(`SELECT enabled, to_assignee, template_key FROM ticket_email_rules WHERE organization_id = $1 AND scope = 'all' AND event = 'group_assigned'`, [org])).rows[0];
        assert.equal(rule.enabled, true);
        assert.equal(rule.to_assignee, true);
        assert.equal(rule.template_key, "ticket_group_assigned");
        const id = await newTicket(sam.token, "gt mail", { assignedGroupId: itSupport });
        assert.equal((await notices(sue, id)).length, 1, "email includes the notice");
        const note = (await q(`SELECT body FROM ticket_activity WHERE ticket_id = $1 AND kind = 'change' AND author = 'Email'`, [id])).rows.map((x) => x.body).join("|");
        // No mail server in the test environment: the recipients were worked out (one other member), the send itself fails.
        assert.match(note, /Ticket assigned to a team email sent to 0 of 1 people/, note);
        const grid = (await api("/api/admin/ticket-emails", { token: admin.token })).body;
        const ev = grid.events.find((e) => e.event === "group_assigned");
        assert.ok(ev && ev.rule.enabled && ev.rule.toAssignee, "the switch is in Administration > Ticket emails");
        assert.ok(grid.templates.some((t) => t.key === "ticket_group_assigned"));
    });
    await test("back to in-app only switches the email off and keeps the notices", async () => {
        const r = await api("/api/admin/ticket-group-settings", { method: "PUT", token: admin.token, body: { mode: "in_app" } });
        assert.equal(r.body.mode, "in_app");
        assert.equal((await q(`SELECT enabled FROM ticket_email_rules WHERE organization_id = $1 AND scope = 'all' AND event = 'group_assigned'`, [org])).rows[0].enabled, false);
    });

    console.log("Who can see a team's tickets");
    await test("a person limited to one customer sees a ticket handed to their team, and not a stranger's", async () => {
        await q(`INSERT INTO user_group_members (group_id, user_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [design, limited.id]);
        const globexTicket = await newTicket(admin.token, "gt globex design", { clientId: globex, assignedGroupId: design });
        const globexPlain = await newTicket(admin.token, "gt globex plain", { clientId: globex });
        const acmeTicket = await newTicket(admin.token, "gt acme plain", { clientId: acme });
        const seen = ids(await list(limited.token));
        assert.ok(seen.includes(globexTicket), "handed to their team");
        assert.ok(!seen.includes(globexPlain), "another customer's ticket stays hidden");
        assert.ok(seen.includes(acmeTicket));
        assert.equal((await get(limited.token, globexTicket)).status, 200);
        assert.equal((await get(limited.token, globexPlain)).status, 404);
        assert.equal((await api(`/api/tickets/${globexPlain}`, { method: "PATCH", token: limited.token, body: { assignedGroupId: design } })).status, 404);
        // not in the team: not visible
        assert.equal((await get(outsider.token, globexTicket)).status, 200, "an unlimited person sees everything, as before");
        await q(`DELETE FROM user_group_members WHERE group_id = $1 AND user_id = $2`, [design, limited.id]);
        assert.equal((await get(limited.token, globexTicket)).status, 404, "out of the team, out of sight");
        const counts = (await api("/api/ticket-groups", { token: limited.token })).body.items.find((g) => g.id === design);
        assert.ok(counts.open >= 1);
    });

    console.log("Escalation to a group");
    await test("a level whose target is a group hands the ticket to that team and a member takes it", async () => {
        const s = await api("/api/ticket-escalation/settings", { method: "PUT", token: admin.token, body: { enabled: true, raisePriority: false, requireReason: false, notify: false, levels: [{ level: 1, name: "L1", targetKind: "none" }, { level: 2, name: "L2", targetKind: "group", targetId: design }] } });
        assert.equal(s.status, 200, JSON.stringify(s.body));
        const id = await newTicket(sam.token, "gt escalate", { assignedGroupId: itSupport });
        const r = await api(`/api/tickets/${id}/escalate`, { method: "POST", token: admin.token, body: {} });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.equal(r.body.assignedGroupId, design);
        assert.ok([dee.id, sue.id].includes(r.body.assigneeUserId), "a member of the team");
        const t = (await get(sam.token, id)).body;
        assert.equal(t.assignedGroupId, design);
        assert.match(t.assignedGroupName, /^Design Technology/);
        const h = (await api(`/api/tickets/${id}/history`, { token: sam.token })).body.map((x) => x.what).join("|");
        assert.match(h, /team: IT Support .* -> Design Technology/);
        assert.ok(ids(await list(dee.token, "group=mine")).includes(id));
        await api("/api/ticket-escalation/settings", { method: "PUT", token: admin.token, body: { enabled: false, levels: [] } });
    });

    console.log("Tags");
    let tg1, tg2;
    await test("setting tags trims, lower-cases and removes repeats; the ticket and the list show them", async () => {
        tg1 = await newTicket(sam.token, "gt tagged one", { clientId: acme });
        tg2 = await newTicket(sam.token, "gt tagged two", { clientId: globex });
        const r = await api(`/api/tickets/${tg1}/tags`, { method: "PUT", token: sam.token, body: { tags: ["  VIP ", "Network  Issue", "vip", "", "printer"] } });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual(r.body.tags, ["network issue", "printer", "vip"]);
        assert.deepEqual((await get(sam.token, tg1)).body.tags, ["network issue", "printer", "vip"]);
        assert.deepEqual((await list(sam.token)).find((x) => x.id === tg1).tags, ["network issue", "printer", "vip"]);
        await api(`/api/tickets/${tg2}/tags`, { method: "PUT", token: sam.token, body: { tags: ["vip", "onboarding"] } });
    });
    await test("removing a tag, the history and the audit log", async () => {
        const r = await api(`/api/tickets/${tg1}/tags`, { method: "PUT", token: sam.token, body: { tags: ["printer", "vip"] } });
        assert.deepEqual(r.body.tags, ["printer", "vip"]);
        const h = (await api(`/api/tickets/${tg1}/history`, { token: sam.token })).body.map((x) => x.what);
        assert.ok(h.some((x) => /^tags: network issue, printer, vip -> printer, vip$/.test(x)), h.join("|"));
        const a = (await q(`SELECT details, actor_user_id FROM audit_events WHERE action = 'ticket.tags' AND target_id = $1 AND outcome = 'success' ORDER BY created_at DESC LIMIT 1`, [tg1])).rows[0];
        assert.equal(a.actor_user_id, sam.id);
        assert.match(JSON.stringify(a.details), /printer/);
        await api(`/api/tickets/${tg1}/tags`, { method: "PUT", token: sam.token, body: { tags: ["network issue", "printer", "vip"] } });
    });
    await test("bad tags are refused and change nothing: commas, too long, too many, not a list", async () => {
        const put = (body, token = sam.token) => api(`/api/tickets/${tg1}/tags`, { method: "PUT", token, body });
        assert.equal((await put({ tags: ["a,b"] })).status, 400);
        assert.equal((await put({ tags: ["x".repeat(41)] })).status, 400);
        assert.equal((await put({ tags: Array.from({ length: 21 }, (_, i) => `t${i}`) })).status, 400);
        assert.equal((await put({ tags: "vip" })).status, 400);
        assert.equal((await put({ tags: [{ a: 1 }] })).status, 200, "non-strings are skipped like empty ones");
        assert.equal((await put({ tags: ["<script>"] })).status, 400);
        assert.deepEqual((await get(sam.token, tg1)).body.tags, [], "that last accepted call cleared them");
        await put({ tags: ["network issue", "printer", "vip"] });
    });
    await test("tags need tickets.write and a ticket of the person's own organization", async () => {
        assert.equal((await api(`/api/tickets/${tg1}/tags`, { method: "PUT", token: reader.token, body: { tags: ["x"] } })).status, 403);
        assert.equal((await api(`/api/tickets/${tg1}/tags`, { method: "PUT", token: stranger.token, body: { tags: ["x"] } })).status, 404);
        assert.equal((await api(`/api/tickets/${tg1}/tags`, { method: "PUT", body: { tags: ["x"] } })).status, 401);
        assert.equal((await api(`/api/tickets/${tg2}/tags`, { method: "PUT", token: limited.token, body: { tags: ["x"] } })).status, 404, "a ticket of another customer is not found for a limited person");
        assert.equal((await api(`/api/tickets/${tg1}/tags`, { method: "PUT", token: limited.token, body: { tags: ["network issue", "printer", "vip"] } })).status, 200, "one of their own customer's is fine");
    });
    await test("a ticket made with tags and a team in one call, and a bad tag stops the whole thing", async () => {
        const id = await newTicket(sam.token, "gt with tags", { tags: ["Onboarding", "vip"], assignedGroupId: itSupport });
        const t = (await get(sam.token, id)).body;
        assert.deepEqual(t.tags, ["onboarding", "vip"]);
        assert.equal(t.assignedGroupId, itSupport);
        const before = (await q(`SELECT count(*)::int AS n FROM tickets WHERE organization_id = $1`, [org])).rows[0].n;
        const bad = await api("/api/tickets", { method: "POST", token: sam.token, body: { title: "gt bad tag", tags: ["a,b"] } });
        assert.equal(bad.status, 400);
        assert.equal((await q(`SELECT count(*)::int AS n FROM tickets WHERE organization_id = $1`, [org])).rows[0].n, before, "no ticket was made");
    });
    await test("tags can be changed with the ordinary ticket update too", async () => {
        const r = await api(`/api/tickets/${tg2}`, { method: "PATCH", token: sam.token, body: { tags: ["vip", "onboarding", "extra"] } });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual((await get(sam.token, tg2)).body.tags, ["extra", "onboarding", "vip"]);
        await api(`/api/tickets/${tg2}`, { method: "PATCH", token: sam.token, body: { tags: ["vip", "onboarding"] } });
    });

    console.log("Tag filter");
    await test("filtering by several tags: any of them, or all of them", async () => {
        const any = ids(await list(sam.token, "tags=printer,onboarding"));
        assert.ok(any.includes(tg1) && any.includes(tg2));
        const vip = ids(await list(sam.token, "tags=vip"));
        assert.ok(vip.includes(tg1) && vip.includes(tg2));
        const all = ids(await list(sam.token, "tags=vip,printer&tagMatch=all"));
        assert.ok(all.includes(tg1) && !all.includes(tg2));
        assert.ok(!ids(await list(sam.token, "tags=nothing-like-this")).includes(tg1));
        assert.equal((await api("/api/tickets?tags=vip&tagMatch=most", { token: sam.token })).status, 400);
    });
    await test("older data keeps working: a stored mixed-case tag matches the filter and is not duplicated by the editor", async () => {
        const id = await newTicket(sam.token, "gt imported tag", { clientId: acme });
        await q(`INSERT INTO ticket_tags (ticket_id, tag) VALUES ($1, 'VIP'), ($1, 'Imported Legacy Tag With A Rather Long Name Over Forty')`, [id]);
        assert.ok(ids(await list(sam.token, "tags=vip")).includes(id), "filter is case blind");
        const r = await api(`/api/tickets/${id}/tags`, { method: "PUT", token: sam.token, body: { tags: ["vip", "imported legacy tag with a rather long name over forty", "new one"] } });
        assert.equal(r.status, 200, JSON.stringify(r.body));
        assert.deepEqual(r.body.tags, ["Imported Legacy Tag With A Rather Long Name Over Forty", "new one", "VIP"], "kept as stored, nothing doubled, case-blind order");
        const rows = (await q(`SELECT count(*)::int AS n FROM ticket_tags WHERE ticket_id = $1`, [id])).rows[0].n;
        assert.equal(rows, 3);
    });
    await test("the tag list counts tickets within what the person may see, matches the start of a tag, and needs tickets.read", async () => {
        const all = (await api("/api/ticket-tags", { token: sam.token })).body.items;
        const vip = all.find((t) => t.tag === "vip");
        assert.ok(vip && vip.count >= 3, JSON.stringify(vip));
        const prefix = (await api("/api/ticket-tags?q=on", { token: sam.token })).body.items.map((t) => t.tag);
        assert.ok(prefix.includes("onboarding") && !prefix.includes("vip"));
        const lim = (await api("/api/ticket-tags", { token: limited.token })).body.items.find((t) => t.tag === "vip");
        assert.ok(lim && lim.count < vip.count, "a person limited to Acme does not count Globex's tickets");
        assert.equal((await api("/api/ticket-tags", { token: undefined })).status, 401);
        const foreign = (await api("/api/ticket-tags", { token: stranger.token })).body.items;
        assert.ok(!foreign.some((t) => t.tag === "vip"), "another organization has its own list");
    });

    console.log("Tag administration");
    await test("a colour is set by administrators only, validated, and shown in the list", async () => {
        assert.equal((await api("/api/ticket-tags", { method: "POST", token: sam.token, body: { name: "vip", color: "#ff0000" } })).status, 403);
        assert.equal((await api("/api/ticket-tags", { method: "POST", token: admin.token, body: { name: "vip", color: "red" } })).status, 400);
        assert.equal((await api("/api/ticket-tags", { method: "POST", token: admin.token, body: { name: "a,b" } })).status, 400);
        const ok = await api("/api/ticket-tags", { method: "POST", token: admin.token, body: { name: "VIP", color: "#E53935" } });
        assert.equal(ok.status, 201, JSON.stringify(ok.body));
        assert.equal(ok.body.tag, "vip");
        assert.equal(ok.body.color, "#e53935");
        assert.ok(ok.body.count >= 3);
        const listed = (await api("/api/ticket-tags", { token: sam.token })).body.items.find((t) => t.tag === "vip");
        assert.equal(listed.color, "#e53935");
        const unused = await api("/api/ticket-tags", { method: "POST", token: admin.token, body: { name: "unused tag", color: "#00897b" } });
        assert.equal(unused.body.count, 0);
        assert.ok((await api("/api/ticket-tags", { token: sam.token })).body.items.some((t) => t.tag === "unused tag"), "a tag on the list with no tickets stays");
        const a = (await q(`SELECT details FROM audit_events WHERE action = 'ticket_tag.save' ORDER BY created_at DESC LIMIT 1`)).rows[0];
        assert.match(JSON.stringify(a.details), /color/);
    });
    await test("renaming changes every ticket and carries the colour; a name already in use merges", async () => {
        await api(`/api/tickets/${tg1}/tags`, { method: "PUT", token: sam.token, body: { tags: ["network issue", "printer", "vip", "legacy"] } });
        await api(`/api/tickets/${tg2}/tags`, { method: "PUT", token: sam.token, body: { tags: ["vip", "legacy", "onboarding"] } });
        assert.equal((await api("/api/ticket-tags/rename", { method: "POST", token: sam.token, body: { tag: "legacy", to: "old" } })).status, 403);
        assert.equal((await api("/api/ticket-tags/rename", { method: "POST", token: admin.token, body: { tag: "no such tag", to: "old" } })).status, 404);
        assert.equal((await api("/api/ticket-tags/rename", { method: "POST", token: admin.token, body: { tag: "legacy", to: "a,b" } })).status, 400);
        const r = await api("/api/ticket-tags/rename", { method: "POST", token: admin.token, body: { tag: "legacy", to: "Old Stuff" } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal(r.body.tickets, 2);
        assert.ok((await get(sam.token, tg1)).body.tags.includes("old stuff"));
        assert.ok(!(await get(sam.token, tg1)).body.tags.includes("legacy"));
        assert.ok(ids(await list(sam.token, "tags=old stuff")).includes(tg2));
        const merged = await api("/api/ticket-tags/rename", { method: "POST", token: admin.token, body: { tag: "old stuff", to: "printer" } });
        assert.equal(merged.status, 201);
        const t1tags = (await get(sam.token, tg1)).body.tags;
        assert.equal(t1tags.filter((x) => x === "printer").length, 1, "a ticket that had both keeps one");
        const a = (await q(`SELECT details FROM audit_events WHERE action = 'ticket_tag.rename' ORDER BY created_at DESC LIMIT 1`)).rows[0];
        assert.match(JSON.stringify(a.details), /old stuff/);
    });
    await test("merging several tags into one, and the colour of the first coloured tag is kept", async () => {
        await api("/api/ticket-tags", { method: "POST", token: admin.token, body: { name: "net", color: "#3949ab" } });
        await api(`/api/tickets/${tg1}/tags`, { method: "PUT", token: sam.token, body: { tags: ["net", "network issue", "vip"] } });
        await api(`/api/tickets/${tg2}/tags`, { method: "PUT", token: sam.token, body: { tags: ["network", "vip"] } });
        assert.equal((await api("/api/ticket-tags/merge", { method: "POST", token: admin.token, body: { from: ["net", "network issue", "network"] } })).status, 400, "a target is needed");
        assert.equal((await api("/api/ticket-tags/merge", { method: "POST", token: admin.token, body: { from: [], to: "networking" } })).status, 400);
        assert.equal((await api("/api/ticket-tags/merge", { method: "POST", token: admin.token, body: { from: ["net", "ghost"], to: "networking" } })).status, 404);
        const r = await api("/api/ticket-tags/merge", { method: "POST", token: admin.token, body: { from: ["net", "network issue", "network"], to: "networking" } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal(r.body.tickets, 2);
        assert.deepEqual((await get(sam.token, tg1)).body.tags, ["networking", "vip"], "two of them became one");
        assert.deepEqual((await get(sam.token, tg2)).body.tags, ["networking", "vip"]);
        const tag = (await api("/api/ticket-tags", { token: sam.token })).body.items.find((t) => t.tag === "networking");
        assert.equal(tag.color, "#3949ab");
        assert.ok(!(await api("/api/ticket-tags", { token: sam.token })).body.items.some((t) => t.tag === "net"));
    });
    await test("deleting a tag takes it off every ticket and off the list; the tickets stay", async () => {
        assert.equal((await api("/api/ticket-tags/delete", { method: "POST", token: sam.token, body: { tag: "networking" } })).status, 403);
        assert.equal((await api("/api/ticket-tags/delete", { method: "POST", token: admin.token, body: { tag: "never existed" } })).status, 404);
        const r = await api("/api/ticket-tags/delete", { method: "POST", token: admin.token, body: { tag: "networking" } });
        assert.equal(r.status, 201, JSON.stringify(r.body));
        assert.equal(r.body.tickets, 2);
        assert.deepEqual((await get(sam.token, tg1)).body.tags, ["vip"]);
        assert.equal((await get(sam.token, tg1)).status, 200);
        assert.ok(!(await api("/api/ticket-tags", { token: sam.token })).body.items.some((t) => t.tag === "networking"));
        const a = (await q(`SELECT details FROM audit_events WHERE action = 'ticket_tag.delete' ORDER BY created_at DESC LIMIT 1`)).rows[0];
        assert.match(JSON.stringify(a.details), /networking/);
    });
    await test("administration works on one organization only", async () => {
        const mine = await api("/api/ticket-tags/delete", { method: "POST", token: stranger.token, body: { tag: "vip" } });
        assert.equal(mine.status, 404, "the other organization has no such tag");
        assert.ok((await get(sam.token, tg1)).body.tags.includes("vip"));
    });

    // Clean up what this run made.
    await q(`DELETE FROM ticket_tags WHERE ticket_id IN (SELECT id FROM tickets WHERE subject LIKE 'gt %')`);
    await q(`DELETE FROM tickets WHERE subject LIKE 'gt %' OR client_id = ANY($1) OR organization_id = $2`, [clients, otherOrg]);
    await q(`DELETE FROM ticket_notices WHERE user_id = ANY($1)`, [users]);
    await q(`DELETE FROM ticket_tag_defs WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM ticket_saved_views WHERE user_id = ANY($1)`, [users]);
    await q(`DELETE FROM ticket_user_prefs WHERE user_id = ANY($1)`, [users]);
    await q(`DELETE FROM ticket_group_settings WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM ticket_email_rules WHERE organization_id = $1 AND event = 'group_assigned'`, [org]);
    await q(`DELETE FROM ticket_escalation_levels WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM ticket_escalation_config WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM user_groups WHERE id = ANY($1)`, [groups]);
    await q(`DELETE FROM user_client_access WHERE user_id = ANY($1)`, [users]);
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
