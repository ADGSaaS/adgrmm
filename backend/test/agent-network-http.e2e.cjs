#!/usr/bin/env node
// The agent network list against a running backend. Run against a throwaway backend and database only:
//
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3901 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/agent-network-http.e2e.cjs
//
// The test connects from 127.0.0.1, which counts as a private-network proxy peer, so it can play both the proxy (writes X-Forwarded-For)
// and, with the proxy setting "No proxy", a direct caller whose headers must be ignored.
"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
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

const api = (path, { method = "GET", token, cookie, body, headers = {} } = {}) =>
    fetch(`${BASE}${path}`, {
        method,
        headers: {
            ...(body ? { "content-type": "application/json" } : {}),
            ...(token ? { authorization: `Bearer ${token}` } : {}),
            ...(cookie ? { cookie: `${COOKIE}=${cookie}` } : {}),
            ...headers,
        },
        body: body ? JSON.stringify(body) : undefined,
    });

/** Opens a WebSocket and says how the handshake ended: "open", or the HTTP status that refused it. */
function upgrade(path, headers = {}) {
    return new Promise((resolve) => {
        const ws = new WebSocket(`${WS_BASE}${path}`, { headers });
        const done = (v) => { try { ws.terminate(); } catch { /* ignore */ } resolve(v); };
        ws.on("open", () => done({ opened: true }));
        ws.on("unexpected-response", (_req, res) => done({ opened: false, status: res.statusCode }));
        ws.on("error", () => done({ opened: false, status: 0 }));
        setTimeout(() => done({ opened: false, status: -1 }), 4000);
    });
}

async function main() {
    const db = new Client({ connectionString: DB_URL });
    await db.connect();
    const q = (sql, params) => db.query(sql, params);

    const org = (await q(
        `INSERT INTO organizations (name, slug) VALUES ('Default Organization', 'default') ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id`,
    )).rows[0].id;
    await q(`DELETE FROM agent_network_policy WHERE organization_id = $1`, [org]);

    // A throwaway database may hold agents from earlier runs; only this run's agent should count as recently seen.
    await q(`UPDATE agents SET last_check_in_at = NULL`); await q(`UPDATE devices SET last_seen_at = NULL`);
    const clientId = uuid(); const siteId = uuid(); const key = `key-${uuid()}`;
    await q(`INSERT INTO clients (id, organization_id, name) VALUES ($1,$2,$3)`, [clientId, org, `an-${clientId}`]);
    await q(`INSERT INTO sites (id, client_id, name) VALUES ($1,$2,'an-site')`, [siteId, clientId]);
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
    const admin = await user("net-admin", ["settings.read", "settings.write"]);
    const reader = await user("net-reader", ["settings.read"]);
    const nobody = await user("net-nobody", ["devices.read"]);
    const adm = (path, opts = {}) => api(path, { ...opts, cookie: admin.token });
    const put = (body) => adm("/api/admin/agent-network", { method: "PUT", body });
    const xff = (ip) => ({ "x-forwarded-for": ip });

    // An agent, enrolled while the list is off (the default): nothing about enrolling changes for existing installs.
    const enrolled = await api("/api/agent/enroll", {
        method: "POST", headers: xff("198.51.100.77"),
        body: { enrollmentKey: key, deviceId: uuid(), hostname: `an-host-${uuid().slice(0, 8)}`, os: "windows", arch: "x64", version: "1.0.0" },
    });
    const agent = await enrolled.json();
    assert.equal(enrolled.status, 201, `enroll failed: ${JSON.stringify(agent)}`);
    const ping = (headers = {}) => api("/api/agent/ping", { method: "POST", token: agent.agentToken, body: {}, headers });
    const lastRefusalBody = async () => (await (await adm("/api/admin/agent-network")).json());

    console.log("A1 defaults and permissions");
    await test("the default is off, legacy proxy handling, empty list", async () => {
        const p = await (await adm("/api/admin/agent-network")).json();
        assert.equal(p.mode, "off"); assert.equal(p.proxyMode, "legacy"); assert.equal(p.allowlist, "");
    });
    await test("an agent from any address works while the list is off", async () => {
        const r = await ping(xff("192.0.2.222"));
        assert.notEqual(r.status, 403);
        assert.notEqual(r.status, 401);
    });
    await test("reading needs settings.read; saving needs settings.write", async () => {
        assert.equal((await api("/api/admin/agent-network", { cookie: nobody.token })).status, 403);
        assert.equal((await api("/api/admin/agent-network", { cookie: reader.token })).status, 200);
        assert.equal((await api("/api/admin/agent-network", { method: "PUT", cookie: reader.token, body: { mode: "off" } })).status, 403);
        assert.equal((await api("/api/admin/agent-network")).status, 401);
    });

    console.log("A2 validation");
    await test("a bad line is named and nothing is saved", async () => {
        const r = await put({ allowlist: "203.0.113.0/24\nnot-an-ip" });
        assert.equal(r.status, 400);
        assert.match((await r.json()).message, /Line 2/);
    });
    await test("an empty list cannot be turned on", async () => assert.equal((await put({ mode: "log", allowlist: "" })).status, 400));
    await test("a /0 is refused", async () => assert.equal((await put({ allowlist: "0.0.0.0/0" })).status, 400));
    await test("enforcing with the old proxy handling is refused (headers would be spoofable)", async () => {
        const r = await put({ mode: "enforce", allowlist: "203.0.113.0/24" });
        assert.equal(r.status, 400);
        assert.match((await r.json()).message, /trust/i);
    });
    await test("a bad trusted-proxy entry is named", async () => {
        const r = await put({ proxyMode: "list", trustedProxies: "10.0.0.1\nbogus" });
        assert.equal(r.status, 400);
        assert.match((await r.json()).message, /bogus/);
    });
    await test("proxy list mode needs a proxy", async () => assert.equal((await put({ proxyMode: "list", trustedProxies: "" })).status, 400));

    console.log("A3 log-only records what would be refused");
    await test("log-only never refuses, and counts the would-be refusal", async () => {
        const r = await put({ mode: "log", allowlist: "203.0.113.0/24\n2001:db8::/32", proxyMode: "private" });
        assert.equal(r.status, 200, await r.clone().text());
        const out = await ping(xff("198.51.100.7"));
        assert.notEqual(out.status, 403);
        await sleep(300);
        const p = await lastRefusalBody();
        const hit = p.refusals.find((x) => x.address === "198.51.100.7");
        assert.ok(hit, "refusal row");
        assert.equal(hit.enforced, false); assert.equal(hit.family, "check-in"); assert.equal(hit.reason, "address_not_in_list");
        assert.ok(hit.deviceName, "the device is identified from its token");
        assert.ok(p.counts.wouldRefuseLast24h >= 1);
    });
    await test("an address on the list is not recorded", async () => {
        await ping(xff("203.0.113.50")); await sleep(200);
        const p = await lastRefusalBody();
        assert.equal(p.refusals.some((x) => x.address === "203.0.113.50"), false);
    });

    console.log("A4 the lockout warning");
    await test("enforcing a list that does not cover a recently seen agent needs a confirm", async () => {
        await ping(xff("198.51.100.7")); await sleep(300);
        const r = await put({ mode: "enforce" });
        assert.equal(r.status, 409);
        const b = await r.json();
        assert.equal(b.code, "lockout_risk");
        assert.ok(b.blocked.some((d) => d.address === "198.51.100.7"), JSON.stringify(b));
        assert.equal((await lastRefusalBody()).mode, "log", "nothing was saved");
    });
    await test("the preview tells the same without saving", async () => {
        const r = await adm("/api/admin/agent-network/preview", { method: "POST", body: { allowlist: "198.51.100.0/24" } });
        assert.equal(r.status, 200);
        const b = await r.json();
        assert.ok(b.report.covered >= 1);
    });
    await test("covering the agent removes the warning", async () => {
        const r = await put({ allowlist: "203.0.113.0/24\n2001:db8::/32\n198.51.100.0/24", mode: "enforce" });
        assert.equal(r.status, 200, await r.clone().text());
        await put({ mode: "log", allowlist: "203.0.113.0/24\n2001:db8::/32" });
    });
    await test("confirming enforces anyway, and the confirmation is audited", async () => {
        const r = await put({ mode: "enforce", confirmLockout: true });
        assert.equal(r.status, 200, await r.clone().text());
        const rows = (await q(`SELECT details FROM audit_events WHERE action = 'agent_network.update' ORDER BY created_at DESC LIMIT 1`)).rows;
        assert.match(JSON.stringify(rows[0]?.details), /lockoutConfirmed/);
    });

    console.log("A5 enforcing, proxy mode private (127.0.0.1 is the proxy)");
    await test("an address outside the list gets a generic 403", async () => {
        const r = await ping(xff("198.51.100.7"));
        assert.equal(r.status, 403);
        const body = await r.json();
        assert.deepEqual(body, { statusCode: 403, message: "Forbidden" });
    });
    await test("IPv4 and IPv6 addresses on the list pass", async () => {
        assert.notEqual((await ping(xff("203.0.113.9"))).status, 403);
        assert.notEqual((await ping(xff("2001:db8::77"))).status, 403);
        assert.equal((await ping(xff("2001:db9::77"))).status, 403);
    });
    await test("spoof: an allowed address written first by the caller is not believed", async () => {
        assert.equal((await ping(xff("203.0.113.9, 198.51.100.7"))).status, 403);
    });
    await test("spoof: CF-Connecting-IP is ignored unless the Cloudflare switch is on", async () => {
        assert.equal((await ping({ ...xff("198.51.100.7"), "cf-connecting-ip": "203.0.113.9" })).status, 403);
    });
    await test("every agent route family is covered", async () => {
        const bad = xff("198.51.100.7");
        for (const [method, path] of [
            ["POST", "/api/agent/enroll"], ["POST", "/api/agent/ping"], ["POST", "/api/agent/software"], ["POST", "/api/agent/tasks/next"],
            ["GET", "/api/agent/assignments"], ["POST", "/api/agent/ingest/check-runs"], ["GET", "/api/agent/updates/check"], ["GET", "/api/agent/updates/download/windows"],
            ["GET", "/api/provisioning/agent-packages/windows"], ["GET", "/api/agent/tray"], ["GET", "/api/agent/tray/tickets"], ["POST", "/API/AGENT/PING"], ["POST", "//api/agent/ping"],
        ]) {
            const r = await api(path, { method, token: agent.agentToken, body: method === "POST" ? {} : undefined, headers: bad });
            assert.equal(r.status, 403, `${method} ${path} -> ${r.status}`);
        }
    });
    await test("an agent socket from outside the list is refused at the handshake; from inside it opens", async () => {
        for (const path of ["/ws/agent", "/ws/desktop-tunnel", `/ws/shell?role=agent&agentUuid=${agent.agentUuid}`]) {
            assert.equal((await upgrade(path, { ...xff("198.51.100.7"), authorization: `Bearer ${agent.agentToken}` })).status, 403, path);
        }
        const ok = await upgrade("/ws/agent", { ...xff("203.0.113.9"), authorization: `Bearer ${agent.agentToken}` });
        assert.equal(ok.opened, true);
    });
    await test("the technician's remote console socket accepts an agent hello only from inside the list", async () => {
        const hello = (headers) => new Promise((resolve) => {
            const ws = new WebSocket(`${WS_BASE}/ws/remote-console`, { headers });
            const out = { code: null, messages: [] };
            ws.on("open", () => ws.send(JSON.stringify({ type: "hello", kind: "agent", agentUuid: agent.agentUuid, agentToken: agent.agentToken })));
            ws.on("message", (m) => { try { out.messages.push(JSON.parse(m.toString())); } catch { /* ignore */ } });
            ws.on("close", (code) => { out.code = code; resolve(out); });
            ws.on("error", () => resolve(out));
            setTimeout(() => { try { ws.terminate(); } catch { /* ignore */ } resolve(out); }, 2500);
        });
        const refused = await hello(xff("198.51.100.7"));
        assert.equal(refused.code, 4403);
        assert.equal(refused.messages.length, 0, "a refused hello gets no answer that reveals anything");
        const allowed = await hello(xff("203.0.113.9"));
        assert.ok(allowed.messages.some((m) => m.type === "hello.ok"), JSON.stringify(allowed));
    });
    await test("staff pages and sign-in are not affected", async () => {
        assert.equal((await api("/api/admin/agent-network", { cookie: admin.token, headers: xff("198.51.100.7") })).status, 200);
        assert.equal((await api("/api/auth/login-config", { headers: xff("198.51.100.7") })).status, 200);
        assert.equal((await api("/healthz", { headers: xff("198.51.100.7") })).status, 200);
        const login = await api("/api/auth/login", { method: "POST", headers: xff("198.51.100.7"), body: { email: admin.email, password: admin.password } });
        assert.notEqual(login.status, 403);
    });
    await test("refusals are counted and listed with address, time, device, reason", async () => {
        await sleep(400);
        const p = await lastRefusalBody();
        const hit = p.refusals.find((x) => x.address === "198.51.100.7" && x.enforced);
        assert.ok(hit); assert.ok(p.refusals.filter((x) => x.address === "198.51.100.7" && x.family === "check-in" && x.enforced).reduce((n, x) => n + x.count, 0) >= 2); assert.ok(hit.lastAt);
        assert.ok(p.counts.refusedLast24h >= 3);
        assert.ok(!JSON.stringify(p.refusals).includes(agent.agentToken), "no token in the log");
    });

    console.log("A6 proxy handling");
    await test("No proxy: headers are ignored, so only the real peer (127.0.0.1) counts", async () => {
        assert.equal((await put({ proxyMode: "none", confirmLockout: true })).status, 200);
        assert.equal((await ping(xff("203.0.113.9"))).status, 403, "an allowed address in a header is not believed");
        const r = await put({ allowlist: "203.0.113.0/24\n127.0.0.1", confirmLockout: true });
        assert.equal(r.status, 200, await r.clone().text());
        assert.notEqual((await ping(xff("198.51.100.7"))).status, 403, "the peer is on the list whatever the header says");
    });
    await test("Listed proxies: a peer that is not listed cannot speak for a client", async () => {
        assert.equal((await put({ proxyMode: "list", trustedProxies: "192.0.2.1", allowlist: "203.0.113.0/24", confirmLockout: true })).status, 200);
        assert.equal((await ping(xff("203.0.113.9"))).status, 403);
        assert.equal((await put({ trustedProxies: "127.0.0.1\n::1", confirmLockout: true })).status, 200);
        assert.notEqual((await ping(xff("203.0.113.9"))).status, 403);
        assert.equal((await ping(xff("198.51.100.7"))).status, 403);
    });
    await test("Cloudflare switch: CF-Connecting-IP is honoured from a trusted proxy", async () => {
        assert.equal((await put({ cloudflareHeader: true, confirmLockout: true })).status, 200);
        assert.notEqual((await ping({ "cf-connecting-ip": "203.0.113.9", ...xff("198.51.100.7") })).status, 403);
        assert.equal((await put({ cloudflareHeader: false, confirmLockout: true })).status, 200);
    });

    console.log("A7 test box, add-to-list, audit");
    await test("'Is this address allowed?' answers without changing anything", async () => {
        const yes = await (await adm("/api/admin/agent-network/test", { method: "POST", body: { address: "203.0.113.200" } })).json();
        assert.equal(yes.inList, true); assert.equal(yes.wouldBeRefused, false); assert.deepEqual(yes.matching, ["203.0.113.0/24"]);
        const no = await (await adm("/api/admin/agent-network/test", { method: "POST", body: { address: "2001:db8::1" } })).json();
        assert.equal(no.inList, false); assert.equal(no.wouldBeRefused, true);
        assert.equal((await adm("/api/admin/agent-network/test", { method: "POST", body: { address: "nope" } })).status, 400);
    });
    await test("one click adds an address, and it is audited", async () => {
        const r = await adm("/api/admin/agent-network/allow", { method: "POST", body: { address: "198.51.100.7" } });
        assert.equal(r.status, 200);
        assert.match((await r.json()).allowlist, /198\.51\.100\.7/);
        assert.notEqual((await ping(xff("198.51.100.7"))).status, 403);
        const rows = (await q(`SELECT 1 FROM audit_events WHERE action = 'agent_network.address_added'`)).rows;
        assert.ok(rows.length >= 1);
    });
    await test("every settings change is audited", async () => {
        const rows = (await q(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'agent_network.update'`)).rows;
        assert.ok(rows[0].n >= 5, `only ${rows[0].n}`);
    });

    console.log("A8 switching it off again");
    await test("off lets every address through", async () => {
        assert.equal((await put({ mode: "off" })).status, 200);
        assert.notEqual((await ping(xff("192.0.2.222"))).status, 403);
        assert.equal((await put({ proxyMode: "legacy", trustedProxies: "", cloudflareHeader: false })).status, 200, "left as it was found");
    });

    await db.end();
    console.log(`\n${passed} passed, ${failures.length} failed`);
    if (failures.length) { console.log(failures.join("\n")); process.exit(1); }
}

main().catch((e) => { console.error(e); process.exit(1); });
