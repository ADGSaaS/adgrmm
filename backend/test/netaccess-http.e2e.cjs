#!/usr/bin/env node
// The network access list against a running backend. Run against a throwaway backend and database only:
//
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3901 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/netaccess-http.e2e.cjs
//
// The test connects from 127.0.0.1. With the proxy setting "private-network proxy" that is a proxy peer, so the test plays the proxy: a call with
// X-Forwarded-For is a client at that address, a call without one is one of the install's own components (always allowed). With "No proxy" or
// a list that omits 127.0.0.1, the headers must be ignored.
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { Client } = require("pg");
const WebSocket = require("ws");
const jwt = require("jsonwebtoken");
const bcrypt = require("bcryptjs");

const BASE = process.env.BASE_URL || "http://127.0.0.1:3901";
const WS_BASE = BASE.replace(/^http/, "ws");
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

/**
 * A 403 from the network access gate has the body {"statusCode":403,"message":"Forbidden"}. A 403 from the permission check says
 * "Forbidden resource". The two are told apart here (the second one reports status 4030), so a test that expects the gate cannot be
 * fooled by a missing permission.
 */
async function api(p, { method = "GET", token, cookie, body, headers = {}, base = BASE } = {}) {
    const res = await fetch(`${base}${p}`, {
        method,
        headers: {
            ...(body ? { "content-type": "application/json" } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(cookie ? { cookie: `${COOKIE}=${cookie}` } : {}),
            ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
    });
    let status = res.status;
    if (status === 403) {
        const j = await res.clone().json().catch(() => null);
        if (j?.message !== "Forbidden") status = 4030;
    }
    return { status, headers: res.headers, json: () => res.json(), text: () => res.text(), clone: () => res.clone() };
}

/** Opens a WebSocket and says how the handshake ended: "open", or the HTTP status that refused it. */
function upgrade(p, headers = {}) {
    return new Promise((resolve) => {
        const ws = new WebSocket(`${WS_BASE}${p}`, { headers });
        const done = (v) => { try { ws.terminate(); } catch { /* ignore */ } resolve(v); };
        ws.on("open", () => done({ opened: true }));
        ws.on("unexpected-response", (_req, res) => done({ opened: false, status: res.statusCode }));
        ws.on("error", () => done({ opened: false, status: 0 }));
        setTimeout(() => done({ opened: false, status: -1 }), 4000);
    });
}

/** Connects to the shared console socket, sends one first message, and reports how it ended. */
function helloOnConsoleSocket(headers, msg) {
    return new Promise((resolve) => {
        const ws = new WebSocket(`${WS_BASE}/ws/remote-console`, { headers });
        const res = { code: null, messages: [], status: null };
        ws.on("open", () => ws.send(JSON.stringify(msg)));
        ws.on("message", (m) => { try { res.messages.push(JSON.parse(m.toString())); } catch { /* ignore */ } });
        ws.on("close", (code) => { res.code = code; resolve(res); });
        ws.on("unexpected-response", (_r, r) => { res.status = r.statusCode; resolve(res); });
        ws.on("error", () => resolve(res));
        setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } resolve(res); }, 2500);
    });
}

const entry = (cidr, label = "", group = "", note = "") => ({ cidr, label, group, note });
const GSA = "Global Secure Access egress";

async function main() {
    const db = new Client({ connectionString: DB_URL });
    await db.connect();
    const q = (sql, params) => db.query(sql, params);

    const org = (await q(
        `INSERT INTO organizations (name, slug) VALUES ('Default Organization', 'default') ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id`,
    )).rows[0].id;
    await q(`DELETE FROM network_access_policy WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM agent_network_policy WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM agent_network_refusals WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM security_policies WHERE organization_id = $1`, [org]);

    // A throwaway database may hold agents from earlier runs; only this run's agent should count as recently seen.
    await q(`UPDATE agents SET last_check_in_at = NULL`); await q(`UPDATE devices SET last_seen_at = NULL`); await q(`UPDATE sessions SET ip_address = NULL`);
    const clientId = uuid(); const siteId = uuid(); const key = `key-${uuid()}`;
    await q(`INSERT INTO clients (id, organization_id, name) VALUES ($1,$2,$3)`, [clientId, org, `na-${clientId}`]);
    await q(`INSERT INTO sites (id, client_id, name) VALUES ($1,$2,'na-site')`, [siteId, clientId]);
    await q(`INSERT INTO site_enrollment_keys (id, client_id, site_id, name, token_hash, expires_at) VALUES ($1,$2,$3,'e2e',$4, now() + interval '1 day')`, [uuid(), clientId, siteId, sha256(key)]);

    async function user(label, permissions) {
        const id = uuid(); const email = `${label}-${id}@example.test`; const password = `pw-${uuid()}`;
        await q(`INSERT INTO users (id, organization_id, email, first_name, last_name, status, password_hash) VALUES ($1,$2,$3,'E2E',$4,'active',$5)`, [id, org, email, label, await bcrypt.hash(password, 4)]);
        const roleId = uuid();
        await q(`INSERT INTO roles (id, organization_id, scope, name) VALUES ($1,$2,'organization',$3)`, [roleId, org, `e2e-${label}-${id}`]);
        await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)`, [id, roleId]);
        for (const p of permissions) await q(`INSERT INTO role_permissions (role_id, permission_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [roleId, p]);
        const jti = uuid();
        await q(`INSERT INTO sessions (id, user_id, refresh_token) VALUES ($1,$2,$3)`, [jti, id, sha256(jti)]);
        return { id, email, password, token: jwt.sign({ sub: id, email, jti }, SECRET, { expiresIn: "1h" }) };
    }
    const admin = await user("na-admin", ["settings.read", "settings.write"]);
    const reader = await user("na-reader", ["settings.read", "me.read"]);
    const nobody = await user("na-nobody", ["devices.read"]);
    const adm = (p, opts = {}) => api(p, { ...opts, cookie: admin.token });
    const xff = (ip) => ({ "x-forwarded-for": ip });
    const get = async (headers) => (await (await adm("/api/admin/network-access", { headers })).json());
    /** A save from the install itself (no forwarding header). */
    const put = (body, headers = {}) => adm("/api/admin/network-access", { method: "PUT", body, headers });
    /** The same with the confirmations a person would tick. */
    const putOk = (body) => put({ confirmLockout: true, confirmSelfLockout: true, ...body });
    const off = () => put({ mode: "off" });

    // An agent, enrolled while the list is off (the default): nothing about enrolling changes for existing installs.
    const enrolled = await api("/api/agent/enroll", {
        method: "POST", headers: xff("198.51.100.77"),
        body: { enrollmentKey: key, deviceId: uuid(), hostname: `na-host-${uuid().slice(0, 8)}`, os: "windows", arch: "x64", version: "1.0.0" },
    });
    const agent = await enrolled.json();
    assert.equal(enrolled.status, 201, `enroll failed: ${JSON.stringify(agent)}`);
    const ping = (headers = {}) => api("/api/agent/ping", { method: "POST", token: agent.agentToken, body: {}, headers });
    const webCall = (ip) => api("/api/users/me", { cookie: reader.token, headers: xff(ip) });

    console.log("A1 defaults and permissions");
    await test("the default is off, every scope ticked, legacy proxy handling, empty list", async () => {
        const p = await get();
        assert.equal(p.mode, "off"); assert.equal(p.proxyMode, "legacy"); assert.deepEqual(p.entries, []);
        assert.deepEqual(p.scopes, { agents: true, web: true, portal: true, public: true, websockets: true });
        assert.equal(p.env.ignored, false);
        assert.ok(Array.isArray(p.hostAddresses));
    });
    await test("everything works from any address while it is off", async () => {
        assert.notEqual((await ping(xff("192.0.2.222"))).status, 403);
        assert.equal((await webCall("192.0.2.222")).status, 200);
        assert.equal((await api("/api/auth/login-config", { headers: xff("192.0.2.222") })).status, 200);
        assert.equal((await api("/healthz", { headers: xff("192.0.2.222") })).status, 200);
    });
    await test("reading needs settings.read; saving needs settings.write; every write route is gated", async () => {
        assert.equal((await api("/api/admin/network-access", { cookie: nobody.token })).status, 4030);
        assert.equal((await api("/api/admin/network-access", { cookie: reader.token })).status, 200);
        assert.equal((await api("/api/admin/network-access", { method: "PUT", cookie: reader.token, body: { mode: "off" } })).status, 4030);
        assert.equal((await api("/api/admin/network-access/allow", { method: "POST", cookie: reader.token, body: { address: "1.2.3.4" } })).status, 4030);
        assert.equal((await api("/api/admin/network-access/import-staff-list", { method: "POST", cookie: reader.token })).status, 4030);
        assert.equal((await api("/api/admin/network-access/refusals.csv", { cookie: nobody.token })).status, 4030);
        assert.equal((await api("/api/admin/network-access")).status, 401);
    });
    await test("production rejects a field the screen does not send", async () => {
        const r = await put({ mode: "off", surprise: true });
        assert.equal(r.status, 400);
    });

    console.log("A2 validation");
    await test("a bad row is named and nothing is saved", async () => {
        const r = await put({ entries: [entry("203.0.113.0/24"), entry("not-an-ip")] });
        assert.equal(r.status, 400);
        assert.match((await r.json()).message, /Row 2/);
    });
    await test("an empty list cannot be turned on; neither can zero scopes", async () => {
        assert.equal((await put({ mode: "log", entries: [] })).status, 400);
        assert.equal((await put({ mode: "log", entries: [entry("203.0.113.0/24")], scopes: { agents: false, web: false, portal: false, public: false, websockets: false } })).status, 400);
    });
    await test("a /0 is refused; a bad scope name and a non-boolean scope are refused", async () => {
        assert.equal((await put({ entries: [entry("0.0.0.0/0")] })).status, 400);
        assert.equal((await put({ entries: [entry("::/0")] })).status, 400);
        assert.equal((await put({ scopes: { everything: true } })).status, 400);
        assert.equal((await put({ scopes: { web: "yes" } })).status, 400);
        assert.equal((await put({ emergencyList: "0.0.0.0/0" })).status, 400);
        assert.equal((await put({ monitoringList: "bogus" })).status, 400);
    });
    await test("enforcing with the old proxy handling is refused (headers would be spoofable)", async () => {
        const r = await put({ mode: "enforce", entries: [entry("203.0.113.0/24")], confirmLockout: true, confirmSelfLockout: true });
        assert.equal(r.status, 400);
        assert.match((await r.json()).message, /trust/i);
    });
    await test("a bad trusted-proxy entry is named; list mode needs a proxy", async () => {
        const r = await put({ proxyMode: "list", trustedProxies: "10.0.0.1\nbogus" });
        assert.equal(r.status, 400);
        assert.match((await r.json()).message, /bogus/);
        assert.equal((await put({ proxyMode: "list", trustedProxies: "" })).status, 400);
    });

    console.log("A3 an existing agent network setting is carried over unchanged (the migration)");
    await test("the migration copies mode, addresses, labels, proxy setting, and limits the scope to Agents", async () => {
        await q(`DELETE FROM network_access_policy WHERE organization_id = $1`, [org]);
        await q(`INSERT INTO agent_network_policy (organization_id, mode, allowlist, proxy_mode, trusted_proxies, cloudflare_header)
                 VALUES ($1, 'enforce', E'203.0.113.0/24  # office\\n2001:db8::/32\\n\\n# only a comment\\r\\n198.51.100.0/24', 'private', '', false)
                 ON CONFLICT (organization_id) DO UPDATE SET mode = 'enforce', allowlist = EXCLUDED.allowlist, proxy_mode = 'private'`, [org]);
        const sql = fs.readFileSync(path.join(__dirname, "..", "prisma", "migrations", "20261202_netaccess_policy", "migration.sql"), "utf8");
        await q(sql); // the whole file runs again: it is safe to repeat
        await q(sql);
        const r = (await q(`SELECT * FROM network_access_policy WHERE organization_id = $1`, [org])).rows[0];
        assert.equal(r.mode, "enforce"); assert.equal(r.proxy_mode, "private");
        assert.deepEqual(r.scopes, { agents: true, web: false, portal: false, public: false, websockets: false });
        assert.deepEqual(r.entries.map((e) => e.cidr), ["203.0.113.0/24", "2001:db8::/32", "198.51.100.0/24"]);
        assert.equal(r.entries[0].label, "office");
    });
    await test("behaviour is preserved: agents are judged, nobody else is", async () => {
        const v = await get(); // reads the migrated row
        assert.equal(v.mode, "enforce");
        const r = await ping(xff("192.0.2.222"));
        assert.equal(r.status, 403);
        assert.deepEqual(await r.json(), { statusCode: 403, message: "Forbidden" });
        assert.notEqual((await ping(xff("203.0.113.9"))).status, 403);
        assert.equal((await webCall("192.0.2.222")).status, 200, "staff API untouched");
        assert.equal((await api("/api/auth/login-config", { headers: xff("192.0.2.222") })).status, 200);
        assert.equal((await api("/healthz", { headers: xff("192.0.2.222") })).status, 200);
        assert.equal((await api("/api/portal/config", { headers: xff("192.0.2.222") })).status, 200);
        assert.notEqual((await upgrade("/ws", xff("192.0.2.222"))).status, 403, "browser socket untouched");
        assert.equal((await upgrade("/ws/agent", xff("192.0.2.222"))).status, 403);
    });
    await test("then it is switched off to start the rest from a clean state", async () => {
        assert.equal((await off()).status, 200);
        assert.equal((await put({ proxyMode: "legacy", entries: [], scopes: { agents: true, web: true, portal: true, public: true, websockets: true } })).status, 200);
        await q(`DELETE FROM agent_network_policy WHERE organization_id = $1`, [org]);
        assert.notEqual((await ping(xff("192.0.2.222"))).status, 403);
    });

    console.log("A4 log only records what would be refused, in every scope");
    const LIST = [entry("128.94.0.0/19", "GSA egress 1", GSA), entry("151.206.0.0/16", "GSA egress 2", GSA), entry("203.0.113.0/24", "Office", "Offices"), entry("2001:db8::/32", "IPv6 office", "Offices")];
    await test("saving the list in log-only mode", async () => {
        const r = await put({ mode: "log", entries: LIST, proxyMode: "private" });
        assert.equal(r.status, 200, await r.clone().text());
        const v = await r.json();
        assert.equal(v.entries.length, 4); assert.equal(v.entries[0].group, GSA); assert.equal(v.entries[0].label, "GSA egress 1");
    });
    await test("log-only never refuses, and counts the would-be refusal per scope with the user when known", async () => {
        const bad = "198.51.100.7";
        assert.notEqual((await ping(xff(bad))).status, 403);
        assert.equal((await webCall(bad)).status, 200);
        assert.equal((await api("/api/portal/config", { headers: xff(bad) })).status, 200);
        assert.equal((await api("/api/auth/login-config", { headers: xff(bad) })).status, 200);
        assert.equal((await api("/healthz", { headers: xff(bad) })).status, 200);
        assert.notEqual((await upgrade("/ws", xff(bad))).status, 403);
        await sleep(300);
        const p = await get();
        const by = (scope) => p.refusals.find((x) => x.address === bad && x.scope === scope);
        for (const scope of ["agents", "web", "portal", "public"]) { const hit = by(scope); assert.ok(hit, `a refusal row for ${scope}`); assert.equal(hit.enforced, false); assert.equal(hit.reason, "address_not_in_list"); }
        assert.equal(by("agents").family, "check-in"); assert.ok(by("agents").deviceName, "the device is identified from its token");
        assert.equal(by("web").userEmail, reader.email, "the user is read from the sign-in cookie");
        assert.equal(by("web").path, "/api/users/me");
        assert.ok(p.stats.web.wouldRefuse >= 1 && p.stats.agents.wouldRefuse >= 1);
        assert.ok(p.counts.wouldRefuseLast24h >= 4);
        assert.ok(p.topAddresses.some((t) => t.address === bad));
    });
    await test("an address on the list is not recorded", async () => {
        await ping(xff("128.94.1.1")); await webCall("151.206.9.9"); await sleep(300);
        const p = await get();
        assert.equal(p.refusals.some((x) => x.address === "128.94.1.1" || x.address === "151.206.9.9"), false);
    });
    await test("repeats are counted in one row", async () => {
        for (let i = 0; i < 4; i++) await webCall("198.51.100.8");
        await sleep(2600);
        const rows = (await get()).refusals.filter((x) => x.address === "198.51.100.8" && x.scope === "web");
        assert.equal(rows.length, 1); assert.ok(rows[0].count >= 4, `count ${rows[0].count}`);
    });
    await test("the 'test this address' box answers for every scope without changing anything", async () => {
        const out = await (await adm("/api/admin/network-access/test", { method: "POST", body: { address: "128.94.1.1" } })).json();
        assert.equal(out.inList, true); assert.ok(out.matching.some((m) => m.includes("GSA egress 1")));
        assert.deepEqual(out.scopes.map((s) => s.scope), ["agents", "web", "portal", "public", "websockets"]);
        assert.ok(out.scopes.every((s) => s.allowed));
        const no = await (await adm("/api/admin/network-access/test", { method: "POST", body: { address: "9.9.9.9" } })).json();
        assert.equal(no.inList, false); assert.ok(no.scopes.every((s) => s.allowed && s.wouldBeLogged), "log only: allowed but logged");
        assert.equal((await adm("/api/admin/network-access/test", { method: "POST", body: { address: "nope" } })).status, 400);
        assert.equal((await get()).mode, "log");
    });
    await test("the refusal log exports as CSV, with formulas neutralised", async () => {
        await q(`INSERT INTO agent_network_refusals (organization_id, address, family, scope, reason, enforced, path, user_email) VALUES ($1, '203.0.113.250', 'web', 'web', 'address_not_in_list', false, '/api/x', '=cmd|calc')`, [org]);
        const r = await adm("/api/admin/network-access/refusals.csv");
        assert.equal(r.status, 200); assert.match(r.headers.get("content-type"), /text\/csv/);
        const text = await r.text();
        assert.ok(text.split("\r\n")[0].includes("address") && text.includes("198.51.100.7"));
        assert.ok(!/(^|,)"?=cmd/.test(text), "no cell starts with =");
    });

    console.log("A5 pasted text becomes rows; the staff sign-in list can be imported");
    await test("pasting many lines: labels from comments, group applied, bad tokens named", async () => {
        const r = await (await adm("/api/admin/network-access/parse", { method: "POST", body: { text: "128.94.0.0/19  # GSA\n151.206.0.0/16, 192.0.2.0/24\nbad-token\n\n# lonely", group: "Pasted" } })).json();
        assert.equal(r.entries.length, 3); assert.equal(r.entries[0].label, "GSA"); assert.equal(r.entries[0].group, "Pasted");
        assert.equal(r.errors.length, 1); assert.equal(r.errors[0].line, 3);
    });
    await test("importing the staff sign-in list adds its addresses as a group, changes nothing else, and is audited", async () => {
        await q(`INSERT INTO security_policies (organization_id, ip_allowlist) VALUES ($1, $2) ON CONFLICT (organization_id) DO UPDATE SET ip_allowlist = EXCLUDED.ip_allowlist`, [org, "192.0.2.77 # helpdesk\n192.0.2.0/28"]);
        const v = await (await adm("/api/admin/network-access/import-staff-list", { method: "POST" })).json();
        assert.equal(v.legacyStaffList.entries, 2);
        assert.ok(v.entries.some((e) => e.cidr === "192.0.2.77" && e.group === "Imported staff sign-in list"));
        assert.equal(v.mode, "log");
        const again = await (await adm("/api/admin/network-access/import-staff-list", { method: "POST" })).json();
        assert.equal(again.entries.length, v.entries.length, "importing twice adds nothing");
        assert.ok((await q(`SELECT 1 FROM audit_events WHERE action = 'network_access.staff_list_imported'`)).rowCount >= 1);
        await q(`UPDATE security_policies SET ip_allowlist = '' WHERE organization_id = $1`, [org]);
        assert.equal((await put({ entries: LIST })).status, 200);
    });

    console.log("A6 lockout safety");
    await test("enforcing without your own address on the list is refused, with the agents and staff that would be cut off", async () => {
        await ping(xff("198.51.100.7")); await sleep(400); // the agent is seen from outside the list
        await q(`UPDATE sessions SET ip_address = '198.51.100.88' WHERE user_id = $1`, [reader.id]); // a staff member signed in from outside the list
        const r = await put({ mode: "enforce" }, xff("198.51.100.50"));
        assert.equal(r.status, 409);
        const b = await r.json();
        assert.equal(b.code, "lockout_risk"); assert.equal(b.needsSelfConfirm, true); assert.equal(b.needsConfirm, true);
        assert.equal(b.self.address, "198.51.100.50"); assert.equal(b.self.covered, false);
        assert.ok(b.blocked.some((d) => d.address === "198.51.100.7"), JSON.stringify(b.blocked));
        assert.ok(b.staffBlocked.some((s) => s.address === "198.51.100.88" && s.users.includes(reader.email)), JSON.stringify(b.staffBlocked));
        assert.equal((await get()).mode, "log", "nothing was saved");
    });
    await test("confirming the others is not enough: the 'I will lose access from this address' box is separate", async () => {
        const r = await put({ mode: "enforce", confirmLockout: true }, xff("198.51.100.50"));
        assert.equal(r.status, 409);
        const b = await r.json();
        assert.equal(b.needsSelfConfirm, true); assert.equal(b.needsConfirm, false);
        assert.equal((await get()).mode, "log");
    });
    await test("the preview tells the same without saving", async () => {
        const r = await adm("/api/admin/network-access/preview", { method: "POST", body: { mode: "enforce", entries: [entry("198.51.100.0/24"), entry("203.0.113.0/24")] }, headers: xff("203.0.113.5") });
        assert.equal(r.status, 200);
        const b = await r.json();
        assert.equal(b.report.blocked.length, 0); assert.equal(b.report.staffBlocked.length, 0); assert.equal(b.report.self.covered, true);
        assert.ok(b.report.covered >= 1);
    });
    await test("a request that seems to come from this server itself is flagged: the proxy setting hides the real address", async () => {
        const r = await put({ mode: "enforce" }); // no forwarding header: the peer is 127.0.0.1
        assert.equal(r.status, 409);
        const b = await r.json();
        assert.equal(b.needsSelfConfirm, true); assert.equal(b.self.suspicious, true); assert.match(b.message, /proxy setting/);
    });
    await test("covering everyone and your own address enforces without a prompt", async () => {
        const r = await put({ mode: "enforce", entries: [...LIST, entry("198.51.100.0/24", "Seen from")] }, xff("203.0.113.5"));
        assert.equal(r.status, 200, await r.clone().text());
        assert.equal((await put({ mode: "log" }, xff("203.0.113.5"))).status, 200);
    });
    await test("an emergency address counts as keeping access to the settings", async () => {
        const r = await put({ mode: "enforce", emergencyList: "198.51.100.50", entries: [...LIST, entry("198.51.100.0/24", "Seen from")] }, xff("198.51.100.50"));
        assert.equal(r.status, 200, await r.clone().text());
        assert.equal((await put({ mode: "log", emergencyList: "" })).status, 200);
    });
    await test("confirming both enforces anyway, and the confirmations are audited", async () => {
        const r = await put({ mode: "enforce", entries: LIST, confirmLockout: true, confirmSelfLockout: true }, xff("198.51.100.50"));
        assert.equal(r.status, 200, await r.clone().text());
        const rows = (await q(`SELECT details FROM audit_events WHERE action = 'network_access.update' ORDER BY created_at DESC LIMIT 1`)).rows;
        const d = JSON.stringify(rows[0]?.details);
        assert.match(d, /selfLockoutConfirmed/); assert.match(d, /"lockoutConfirmed":true/);
    });

    console.log("A7 enforcing, proxy mode private (127.0.0.1 is the proxy), every scope on");
    const out = "198.51.100.200";
    await test("the console and its API from outside the list: a generic 403, nothing else said", async () => {
        const r = await webCall(out);
        assert.equal(r.status, 403);
        assert.deepEqual(await r.json(), { statusCode: 403, message: "Forbidden" });
        assert.equal((await api("/api/devices", { cookie: reader.token, headers: xff(out) })).status, 403);
    });
    await test("the customer portal API, sign-in, branding, health and static files from outside: all 403", async () => {
        for (const p of ["/api/portal/config", "/api/portal/auth/me", "/api/auth/login-config", "/api/branding", "/healthz", "/healthz/ping", "/api/public/billing/pay/x", "/static/nothing.png", "/api/survey/x"]) {
            assert.equal((await api(p, { headers: xff(out) })).status, 403, p);
        }
        assert.equal((await api("/api/auth/login", { method: "POST", headers: xff(out), body: { email: admin.email, password: admin.password } })).status, 403);
    });
    await test("from inside the list everything is served", async () => {
        const inside = xff("128.94.3.4");
        assert.equal((await webCall("128.94.3.4")).status, 200);
        assert.equal((await api("/api/auth/login-config", { headers: inside })).status, 200);
        assert.equal((await api("/healthz", { headers: inside })).status, 200);
        assert.equal((await api("/api/portal/config", { headers: inside })).status, 200);
        assert.equal((await webCall("2001:db8::77")).status, 200);
        assert.equal((await webCall("2001:db9::77")).status, 403);
        assert.notEqual((await ping(xff("151.206.5.5"))).status, 403);
    });
    await test("the web app's own and local calls are never refused: no forwarding header means one of our own components", async () => {
        assert.equal((await api("/healthz")).status, 200);
        assert.equal((await api("/api/portal/config")).status, 200);
        assert.equal((await api("/api/auth/login-config")).status, 200);
        assert.equal((await adm("/api/admin/network-access")).status, 200);
    });
    await test("spoof: an allowed address written first by the caller is not believed", async () => {
        assert.equal((await webCall("128.94.3.4, 198.51.100.7")).status, 403);
        assert.equal((await ping(xff("203.0.113.9, 198.51.100.7"))).status, 403);
    });
    await test("spoof: CF-Connecting-IP is ignored unless the Cloudflare switch is on", async () => {
        assert.equal((await api("/api/users/me", { cookie: reader.token, headers: { ...xff(out), "cf-connecting-ip": "128.94.3.4" } })).status, 403);
    });
    await test("every agent route family is covered", async () => {
        for (const [method, p] of [
            ["POST", "/api/agent/enroll"], ["POST", "/api/agent/ping"], ["POST", "/api/agent/software"], ["POST", "/api/agent/tasks/next"],
            ["GET", "/api/agent/assignments"], ["POST", "/api/agent/ingest/check-runs"], ["GET", "/api/agent/updates/check"], ["GET", "/api/agent/updates/download/windows"],
            ["GET", "/api/provisioning/agent-packages/windows"], ["GET", "/api/agent/tray"], ["GET", "/api/agent/tray/tickets"], ["POST", "/API/AGENT/PING"], ["POST", "//api/agent/ping"],
        ]) {
            const r = await api(p, { method, token: agent.agentToken, body: method === "POST" ? {} : undefined, headers: xff(out) });
            assert.equal(r.status, 403, `${method} ${p} -> ${r.status}`);
        }
    });
    await test("WebSockets: the browser socket and every agent socket are refused at the handshake from outside; inside they open", async () => {
        for (const p of ["/ws", "/ws/agent", "/ws/desktop-tunnel", `/ws/shell?role=agent&agentUuid=${agent.agentUuid}`, "/ws/shell?role=ui", "/ws/remote-console"]) {
            assert.equal((await upgrade(p, { ...xff(out), authorization: `Bearer ${agent.agentToken}` })).status, 403, p);
        }
        assert.equal((await upgrade("/ws/agent", { ...xff("128.94.3.4"), authorization: `Bearer ${agent.agentToken}` })).opened, true);
        assert.equal((await upgrade("/ws", { ...xff("128.94.3.4"), cookie: `${COOKIE}=${reader.token}` })).opened, true);
    });
    await test("the shared console socket: an agent hello is judged by the Agents scope, a browser first message by the WebSockets scope", async () => {
        const agentHello = { type: "hello", kind: "agent", agentUuid: agent.agentUuid, agentToken: agent.agentToken };
        const browserHello = { type: "hello", kind: "ui" };
        assert.equal((await putOk({ scopes: { agents: true, websockets: false } })).status, 200);
        const a = await helloOnConsoleSocket(xff(out), agentHello);
        assert.equal(a.status, null, "the handshake itself was allowed (only one reading refuses)");
        assert.equal(a.code, 4403, "an agent hello from outside is refused by the Agents scope");
        assert.equal(a.messages.length, 0, "a refused hello gets no answer");
        assert.notEqual((await helloOnConsoleSocket(xff(out), browserHello)).code, 4403, "a browser first message is not judged when WebSockets is off");
        assert.equal((await putOk({ scopes: { agents: false, websockets: true } })).status, 200);
        assert.notEqual((await helloOnConsoleSocket(xff(out), agentHello)).code, 4403, "an agent hello is not judged when the Agents scope is off");
        assert.equal((await helloOnConsoleSocket(xff(out), browserHello)).code, 4403, "a browser first message from outside is refused by the WebSockets scope");
        const inside = await helloOnConsoleSocket(xff("128.94.3.4"), agentHello);
        assert.ok(inside.messages.some((m) => m.type === "hello.ok"), JSON.stringify(inside));
        assert.equal((await putOk({ scopes: { agents: true, websockets: true } })).status, 200);
    });

    console.log("A8 scopes are independent checkboxes");
    await test("unticking a scope opens exactly that scope", async () => {
        for (const [scope, probe] of [
            ["web", () => webCall(out)], ["agents", () => ping(xff(out))], ["portal", () => api("/api/portal/config", { headers: xff(out) })],
            ["public", () => api("/api/auth/login-config", { headers: xff(out) })], ["websockets", async () => ({ status: (await upgrade("/ws", xff(out))).status === 403 ? 403 : 200 })],
        ]) {
            assert.equal((await putOk({ scopes: { [scope]: false } })).status, 200);
            assert.notEqual((await probe()).status, 403, `${scope} unticked`);
            assert.equal((await putOk({ scopes: { [scope]: true } })).status, 200);
            assert.equal((await probe()).status, 403, `${scope} ticked`);
        }
    });

    console.log("A9 health, monitoring and emergency addresses");
    await test("monitoring addresses reach health only", async () => {
        assert.equal((await putOk({ monitoringList: "198.51.100.99 # uptime monitor" })).status, 200);
        assert.equal((await api("/healthz", { headers: xff("198.51.100.99") })).status, 200);
        assert.notEqual((await api("/healthz/ping", { headers: xff("198.51.100.99") })).status, 403);
        assert.equal((await api("/api/auth/login-config", { headers: xff("198.51.100.99") })).status, 403);
        assert.equal((await api("/api/users/me", { cookie: reader.token, headers: xff("198.51.100.99") })).status, 403);
    });
    await test("emergency addresses reach sign-in and the Security settings only", async () => {
        assert.equal((await putOk({ emergencyList: "198.51.100.150 # admin's office" })).status, 200);
        const e = xff("198.51.100.150");
        assert.equal((await api("/api/admin/network-access", { cookie: admin.token, headers: e })).status, 200);
        assert.equal((await api("/api/admin/security-policies", { cookie: admin.token, headers: e })).status, 200);
        assert.equal((await api("/api/auth/login-config", { headers: e })).status, 200);
        assert.equal((await api("/api/devices", { cookie: admin.token, headers: e })).status, 403);
        assert.equal((await api("/api/admin/backups", { cookie: admin.token, headers: e })).status, 403);
        assert.equal((await ping(e)).status, 403);
        assert.equal((await upgrade("/ws", e)).status, 403);
        assert.equal((await api("/healthz", { headers: e })).status, 403);
        // and the administrator there can fix the list
        const fix = await api("/api/admin/network-access/allow", { method: "POST", cookie: admin.token, headers: e, body: { address: "198.51.100.150" } });
        assert.equal(fix.status, 200);
        assert.equal((await webCall("198.51.100.150")).status, 200, "now on the main list");
    });
    await test("the web app's page check: judged by the same list, path-dependent for an emergency address", async () => {
        const web = (ip, scope, p) => api("/internal/netaccess/web-check", { method: "POST", body: { scope, path: p, method: "GET" }, headers: ip ? xff(ip) : {} });
        let r = await (await web("198.51.100.201", "public", "/login")).json();
        assert.deepEqual(r, { active: true, block: true, pathDependent: false });
        r = await (await web("128.94.3.4", "web", "/")).json();
        assert.equal(r.active, true); assert.equal(r.block, false);
        r = await (await web(null, "web", "/")).json();
        assert.equal(r.block, false, "no forwarding header: local");
        assert.equal((await putOk({ emergencyList: "198.51.100.202" })).status, 200);
        r = await (await web("198.51.100.202", "web", "/administration")).json();
        assert.equal(r.block, false); assert.equal(r.pathDependent, true);
        r = await (await web("198.51.100.202", "web", "/devices")).json();
        assert.equal(r.block, true); assert.equal(r.pathDependent, true);
        assert.equal((await api("/api/internal/netaccess/web-check", { method: "POST", body: { scope: "web" }, headers: xff(out) })).status, 403, "not reachable through /api from outside");
        assert.equal((await putOk({ emergencyList: "" })).status, 200);
    });
    await test("one click adds an address to the main, emergency or monitoring list, and it is audited", async () => {
        const r = await adm("/api/admin/network-access/allow", { method: "POST", body: { address: "198.51.100.7", label: "from the log", group: "Added" } });
        assert.equal(r.status, 200);
        const v = await r.json();
        assert.ok(v.entries.some((e) => e.cidr === "198.51.100.7" && e.label === "from the log" && e.group === "Added"));
        const m = await (await adm("/api/admin/network-access/allow", { method: "POST", body: { address: "198.51.100.60", to: "monitoring" } })).json();
        assert.match(m.monitoringList, /198\.51\.100\.60/);
        const em = await (await adm("/api/admin/network-access/allow", { method: "POST", body: { address: "198.51.100.61", to: "emergency" } })).json();
        assert.match(em.emergencyList, /198\.51\.100\.61/);
        assert.notEqual((await ping(xff("198.51.100.7"))).status, 403);
        assert.ok((await q(`SELECT 1 FROM audit_events WHERE action = 'network_access.address_added'`)).rowCount >= 3);
        assert.equal((await adm("/api/admin/network-access/allow", { method: "POST", body: { address: "nope" } })).status, 400);
    });
    await test("refusals are listed with address, scope, time, user or device, reason", async () => {
        await webCall(out); await sleep(300);
        const p = await get();
        const hit = p.refusals.find((x) => x.address === out && x.scope === "web" && x.enforced);
        assert.ok(hit && hit.lastAt && hit.userEmail === reader.email && hit.reason === "address_not_in_list");
        assert.ok(p.counts.refusedLast24h >= 5);
        assert.ok(!JSON.stringify(p.refusals).includes(agent.agentToken), "no token in the log");
    });
    await test("every settings change is audited", async () => {
        const rows = (await q(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'network_access.update'`)).rows;
        assert.ok(rows[0].n >= 8, `only ${rows[0].n}`);
    });

    console.log("A10 proxy handling");
    await test("Listed proxies: a peer that is not listed cannot speak for a client, so its headers are not believed", async () => {
        assert.equal((await putOk({ proxyMode: "list", trustedProxies: "192.0.2.1" })).status, 200);
        // 127.0.0.1 is not a listed proxy: the peer itself (loopback, always allowed) is the client whatever the header says
        assert.equal((await webCall(out)).status, 200);
        assert.equal((await putOk({ trustedProxies: "127.0.0.1\n::1" })).status, 200);
        assert.equal((await webCall(out)).status, 403);
        assert.equal((await webCall("128.94.3.4")).status, 200);
    });
    await test("No proxy: headers are ignored, so the real peer (loopback, always allowed) counts", async () => {
        assert.equal((await putOk({ proxyMode: "none" })).status, 200);
        assert.equal((await webCall(out)).status, 200);
        assert.equal((await putOk({ proxyMode: "private" })).status, 200);
        assert.equal((await webCall(out)).status, 403);
    });
    await test("Cloudflare switch: CF-Connecting-IP is honoured from a trusted proxy", async () => {
        assert.equal((await putOk({ cloudflareHeader: true })).status, 200);
        assert.equal((await api("/api/users/me", { cookie: reader.token, headers: { "cf-connecting-ip": "128.94.3.4", ...xff(out) } })).status, 200);
        assert.equal((await putOk({ cloudflareHeader: false })).status, 200);
    });

    console.log("A11 the server-side recovery");
    await test("ADG_IGNORE_NETWORK_ALLOWLIST=1 on a second server ignores the list and says so on the screen", async () => {
        const port = 3960 + Math.floor(Math.random() * 30);
        const child = spawn(process.execPath, ["dist/main.js"], {
            cwd: path.join(__dirname, ".."),
            env: { ...process.env, PORT: String(port), NODE_ENV: "production", SWAGGER: "false", DATABASE_SSL: "false", IMAP_POLL_ENABLED: "false", FRONTEND_ORIGINS: "http://console.test", ADG_IGNORE_NETWORK_ALLOWLIST: "1" },
            stdio: "ignore",
        });
        try {
            const base = `http://127.0.0.1:${port}`;
            let up = false;
            for (let i = 0; i < 60 && !up; i++) { try { up = (await fetch(`${base}/healthz`)).ok; } catch { await sleep(500); } }
            assert.ok(up, "the second server started");
            assert.equal((await api("/api/users/me", { cookie: reader.token, headers: xff(out), base })).status, 200, "web from outside");
            assert.notEqual((await api("/api/agent/ping", { method: "POST", token: agent.agentToken, body: {}, headers: xff(out), base })).status, 403, "agents from outside");
            assert.equal((await api("/api/portal/config", { headers: xff(out), base })).status, 200);
            const v = await (await api("/api/admin/network-access", { cookie: admin.token, headers: xff(out), base })).json();
            assert.equal(v.env.ignored, true); assert.equal(v.mode, "enforce");
        } finally { child.kill(); }
    });
    await test("the reset script turns the mode off in the database; the running server follows within seconds", async () => {
        const r = spawnSync(process.execPath, ["scripts/netaccess-reset.cjs"], { cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr + r.stdout);
        assert.match(r.stdout, /mode is now Off/);
        assert.equal((await q(`SELECT mode FROM network_access_policy WHERE organization_id = $1`, [org])).rows[0].mode, "off");
        assert.equal((await q(`SELECT 1 FROM audit_events WHERE action = 'network_access.recovery_reset'`)).rowCount >= 1, true);
        let ok = false;
        for (let i = 0; i < 14 && !ok; i++) { ok = (await webCall(out)).status === 200; if (!ok) await sleep(1000); }
        assert.ok(ok, "the server noticed within the cache time without a restart");
        const st = spawnSync(process.execPath, ["scripts/netaccess-reset.cjs", "--status"], { cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8" });
        assert.equal(st.status, 0); assert.match(st.stdout, /mode off/);
        const again = spawnSync(process.execPath, ["scripts/netaccess-reset.cjs"], { cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8" });
        assert.match(again.stdout, /already Off/);
    });
    await test("--clear also empties the lists", async () => {
        assert.equal((await put({ mode: "log", emergencyList: "198.51.100.150" })).status, 200);
        const r = spawnSync(process.execPath, ["scripts/netaccess-reset.cjs", "--clear"], { cwd: path.join(__dirname, ".."), env: process.env, encoding: "utf8" });
        assert.equal(r.status, 0, r.stderr);
        const row = (await q(`SELECT mode, jsonb_array_length(entries) AS n, emergency_list FROM network_access_policy WHERE organization_id = $1`, [org])).rows[0];
        assert.deepEqual([row.mode, row.n, row.emergency_list], ["off", 0, ""]);
    });

    console.log("A12 left as it was found");
    await test("off lets every address through", async () => {
        assert.equal((await putOk({ mode: "off", proxyMode: "legacy", trustedProxies: "", cloudflareHeader: false })).status, 200);
        assert.notEqual((await ping(xff("192.0.2.222"))).status, 403);
        assert.equal((await webCall("192.0.2.222")).status, 200);
    });

    await db.end();
    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) { console.log(failures.join("\n")); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
