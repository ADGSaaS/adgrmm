// The network access service with a fake database: caching, fail-open, the demo, the recovery switches, the refusal log's limits.
// No database, no server: node test/netaccess-service-units.cjs
const path = require("node:path");
const assert = require("node:assert/strict");
const jwt = require("jsonwebtoken");

process.env.JWT_SECRET = process.env.JWT_SECRET || "unit-only-not-a-real-secret-unit-only-not-a-real-secret";
const dist = (p) => require(path.join(__dirname, "..", "dist", p));
const { NetworkAccessService } = dist("network-access/network-access.service.js");
const { setProxyConfig } = dist("common/client-ip.js");

let failed = 0;
let n = 0;
const check = async (name, fn) => {
    n++;
    try { await fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.stack ?? e.message}`); }
};
const tick = () => new Promise((r) => setImmediate(r));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const row = (over = {}) => ({
    organization_id: "o1", mode: "enforce", scopes: { agents: true, web: true, portal: true, public: true, websockets: true },
    entries: [{ cidr: "203.0.113.0/24", label: "office", group: "g", note: "" }], emergency_list: "", monitoring_list: "", proxy_mode: "private", trusted_proxies: "", cloudflare_header: false, ...over,
});

function build(opts = {}) {
    const calls = { find: 0, create: 0, exec: 0, creates: [], agent: 0 };
    const state = { row: opts.row === undefined ? row() : opts.row, failRead: false, failAgent: false };
    const prisma = {
        network_access_policy: { async findUnique() { calls.find++; await tick(); if (state.failRead) throw new Error("db down"); return state.row; } },
        agent_network_refusals: { async create({ data }) { calls.create++; calls.creates.push(data); return { id: `id${calls.create}` }; } },
        agents: { async findFirst() { calls.agent++; if (state.failAgent) throw new Error("agents table gone"); return null; } },
        async $executeRaw() { calls.exec++; return 1; },
    };
    const orgs = { async getDefaultOrganizationId() { return "o1"; } };
    const audit = { async record() { } };
    const svc = new NetworkAccessService(prisma, orgs, audit);
    return { svc, calls, state };
}
const req = (peer, headers = {}) => ({ headers, socket: { remoteAddress: peer } });
const priv = () => setProxyConfig({ mode: "private", trusted: [], cloudflareHeader: false });
const none = () => setProxyConfig({ mode: "none", trusted: [], cloudflareHeader: false });

(async () => {
    await check("enforce refuses an outside address, allows an inside one, and records the refusal with its scope", async () => {
        priv();
        const { svc, calls } = build();
        const bad = await svc.check(req("10.0.0.2", { "x-forwarded-for": "198.51.100.7" }), "web", { method: "GET", path: "/api/devices?token=secret" });
        assert.equal(bad.block, true);
        assert.equal((await svc.check(req("10.0.0.2", { "x-forwarded-for": "203.0.113.9" }), "web", { path: "/api/devices" })).block, false);
        await sleep(20);
        assert.equal(calls.create, 1);
        assert.equal(calls.creates[0].scope, "web"); assert.equal(calls.creates[0].enforced, true); assert.equal(calls.creates[0].path, "/api/devices", "no query string in the log");
    });

    await check("the setting is cached for a few seconds, read once for concurrent callers, and re-read after forget()", async () => {
        const { svc, calls } = build();
        await Promise.all([svc.compiled(), svc.compiled(), svc.compiled(), svc.compiled()]);
        assert.equal(calls.find, 1, "single flight");
        await svc.compiled(); assert.equal(calls.find, 1, "cached");
        svc.forget(); await svc.compiled(); assert.equal(calls.find, 2);
    });

    await check("a change made elsewhere shows up when the cache time has passed (every worker refreshes by itself)", async () => {
        priv();
        const { svc, state, calls } = build();
        const r1 = req("10.0.0.2", { "x-forwarded-for": "198.51.100.7" });
        assert.equal((await svc.check(r1, "web", { path: "/api/x" })).block, true);
        state.row = row({ mode: "off" });
        const realNow = Date.now; Date.now = () => realNow() + 6_000;
        try { assert.equal((await svc.check(r1, "web", { path: "/api/x" })).block, false); } finally { Date.now = realNow; }
        assert.equal(calls.find, 2);
    });

    await check("fail open: a database that cannot be read never blocks (no policy yet)", async () => {
        priv();
        const { svc, state } = build();
        state.failRead = true;
        assert.equal((await svc.check(req("10.0.0.2", { "x-forwarded-for": "198.51.100.7" }), "web", { path: "/api/x" })).block, false);
    });

    await check("fail open: the last good policy is used for a minute, then the list is treated as off until the database answers", async () => {
        priv();
        const { svc, state } = build();
        const r = req("10.0.0.2", { "x-forwarded-for": "198.51.100.7" });
        assert.equal((await svc.check(r, "web", { path: "/api/x" })).block, true);
        state.failRead = true;
        const realNow = Date.now;
        try {
            Date.now = () => realNow() + 10_000;
            assert.equal((await svc.check(r, "web", { path: "/api/x" })).block, true, "a short outage keeps the last good policy");
            Date.now = () => realNow() + 120_000;
            assert.equal((await svc.check(r, "web", { path: "/api/x" })).block, false, "a long outage fails open");
        } finally { Date.now = realNow; }
        state.failRead = false;
        Date.now = () => realNow() + 130_000;
        try { assert.equal((await svc.check(r, "web", { path: "/api/x" })).block, true, "and enforces again once the database answers"); } finally { Date.now = realNow; }
    });

    await check("fail open: an error inside the check lets the request through", async () => {
        none();
        const { svc, state } = build();
        state.failAgent = true;
        const r = req("198.51.100.7", { authorization: "Bearer abcdefghijklmnopqrstuvwxyz" });
        assert.equal((await svc.check(r, "agents", { path: "/api/agent/ping" })).block, false);
    });

    await check("a damaged list in the database is ignored, not enforced", async () => {
        none();
        const { svc } = build({ row: row({ entries: [{ cidr: "garbage" }] }) });
        assert.equal((await svc.check(req("198.51.100.7"), "web", { path: "/api/x" })).block, false);
    });

    await check("demo mode: the gate is inert", async () => {
        none();
        const { svc } = build();
        process.env.DEMO_MODE = "1";
        try {
            assert.equal((await svc.check(req("198.51.100.7"), "web", { path: "/api/x" })).block, false);
            assert.deepEqual(await svc.checkPage(req("198.51.100.7"), "web", "/", "GET"), { active: false, block: false, pathDependent: false });
        } finally { delete process.env.DEMO_MODE; }
        assert.equal((await svc.check(req("198.51.100.7"), "web", { path: "/api/x" })).block, true);
    });

    await check("recovery switches: ADG_IGNORE_NETWORK_ALLOWLIST ignores everything; the old agent switch only the Agents scope", async () => {
        none();
        const { svc } = build();
        process.env.ADG_IGNORE_NETWORK_ALLOWLIST = "1";
        try {
            for (const s of ["agents", "web", "portal", "public", "websockets"]) assert.equal((await svc.check(req("198.51.100.7"), s, { path: "/x" })).block, false, s);
        } finally { delete process.env.ADG_IGNORE_NETWORK_ALLOWLIST; }
        process.env.ADG_IGNORE_AGENT_IP_ALLOWLIST = "true";
        try {
            assert.equal((await svc.check(req("198.51.100.7"), "agents", { path: "/api/agent/ping" })).block, false);
            assert.equal((await svc.check(req("198.51.100.7"), "web", { path: "/api/x" })).block, true);
        } finally { delete process.env.ADG_IGNORE_AGENT_IP_ALLOWLIST; }
    });

    await check("log only never blocks, but records what would have been refused", async () => {
        none();
        const { svc, calls } = build({ row: row({ mode: "log" }) });
        assert.equal((await svc.check(req("198.51.100.7"), "web", { path: "/api/x" })).block, false);
        await sleep(20);
        assert.equal(calls.create, 1); assert.equal(calls.creates[0].enforced, false);
    });

    await check("off records nothing and does no database work per request", async () => {
        none();
        const { svc, calls } = build({ row: row({ mode: "off" }) });
        for (let i = 0; i < 5; i++) await svc.check(req("198.51.100.7"), "web", { path: "/api/x" });
        await sleep(20);
        assert.equal(calls.create, 0); assert.equal(calls.find, 1);
    });

    await check("repeats from one address are one row; the count is written later, not per request", async () => {
        none();
        const { svc, calls } = build();
        for (let i = 0; i < 25; i++) await svc.check(req("198.51.100.7"), "web", { path: "/api/x" });
        await sleep(30);
        assert.equal(calls.create, 1);
        assert.ok(calls.exec <= 1, `exec ${calls.exec}`);
        await sleep(2300);
        assert.equal(calls.exec, 1, "one batched counter update");
    });

    await check("rate limit: a flood from many addresses cannot write more than a fixed number of rows a minute", async () => {
        none();
        const { svc, calls } = build();
        for (let i = 0; i < 400; i++) await svc.check(req(`198.51.${Math.floor(i / 250)}.${i % 250 + 1}`), "web", { path: "/api/x" });
        await sleep(50);
        assert.ok(calls.create <= 120, `rows ${calls.create}`);
        assert.ok(calls.create >= 100);
    });

    await check("the refusal log names the signed-in staff member from the cookie (signature checked), and ignores a forged one", async () => {
        none();
        const { svc, calls } = build();
        const good = jwt.sign({ sub: "u-1", email: "tech@example.test" }, process.env.JWT_SECRET);
        await svc.check(req("198.51.100.7", { cookie: `auth_token=${good}` }), "web", { path: "/api/x" });
        const forged = jwt.sign({ sub: "u-2", email: "ceo@example.test" }, "some-other-secret-some-other-secret-1234");
        await svc.check(req("198.51.100.8", { cookie: `auth_token=${forged}` }), "web", { path: "/api/x" });
        await sleep(30);
        const a = calls.creates.find((c) => c.address === "198.51.100.7"); const b = calls.creates.find((c) => c.address === "198.51.100.8");
        assert.equal(a.user_email, "tech@example.test"); assert.equal(a.user_id, "u-1");
        assert.equal(b.user_email, null);
    });

    await check("checkPage: inactive when off, active and judged when on, path-dependent for an emergency address", async () => {
        priv();
        const off = build({ row: row({ mode: "off" }) });
        assert.deepEqual(await off.svc.checkPage(req("10.0.0.2", { "x-forwarded-for": "198.51.100.7" }), "web", "/", "GET"), { active: false, block: false, pathDependent: false });
        const on = build({ row: row({ emergency_list: "198.51.100.9" }) });
        const r = (ip) => req("10.0.0.2", { "x-forwarded-for": ip });
        assert.deepEqual(await on.svc.checkPage(r("198.51.100.7"), "public", "/login", "GET"), { active: true, block: true, pathDependent: false });
        assert.deepEqual(await on.svc.checkPage(r("203.0.113.5"), "web", "/", "GET"), { active: true, block: false, pathDependent: false });
        assert.deepEqual(await on.svc.checkPage(r("198.51.100.9"), "web", "/administration", "GET"), { active: true, block: false, pathDependent: true });
        assert.deepEqual(await on.svc.checkPage(r("198.51.100.9"), "web", "/devices", "GET"), { active: true, block: true, pathDependent: true });
        assert.equal((await on.svc.checkPage(r("198.51.100.7"), "nonsense", "/", "GET")).block, true, "an unknown scope is judged as the console");
    });

    await check("a scope that is not ticked is not judged and not recorded", async () => {
        none();
        const { svc, calls } = build({ row: row({ scopes: { agents: false, web: true, portal: true, public: true, websockets: true } }) });
        assert.equal((await svc.check(req("198.51.100.7"), "agents", { path: "/api/agent/ping" })).block, false);
        await sleep(20); assert.equal(calls.create, 0);
    });

    console.log(`\n${n - failed}/${n} passed`);
    process.exit(failed ? 1 : 0);
})();
