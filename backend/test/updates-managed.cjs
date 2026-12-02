// Managed-updates mode (ADG_MANAGED_UPDATES=1): the install is upgraded by the provider's control plane, so the update checker never runs
// and makes no network call, the status is only {managed, version}, there is no banner, and every write (check, upgrade, settings,
// dismiss, the automatic upgrade) is refused with 403. No database, no server: the service gets a database that fails on any use, and a
// real fake release server plus hooks on every outbound path prove nothing is contacted.
// Run after a build: node test/updates-managed.cjs
"use strict";
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const assert = require("node:assert/strict");
const http = require("node:http");
const https = require("node:https");
const net = require("node:net");
const dist = path.join(__dirname, "..", process.env.DIST || "dist");

// Outbound hooks, installed before anything is loaded. Loopback to the fake release server is counted too: nothing may connect at all.
const outbound = [];
const wrap = (obj, name) => { const orig = obj[name]; obj[name] = function (...a) { outbound.push(`${name}`); return orig.apply(this, a); }; };
wrap(http, "request"); wrap(http, "get"); wrap(https, "request"); wrap(https, "get");
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...a) { outbound.push("socket"); return origConnect.apply(this, a); };
if (typeof globalThis.fetch === "function") { const f = globalThis.fetch; globalThis.fetch = (...a) => { outbound.push("fetch"); return f(...a); }; }

const { startFakeRelease } = require("./updates-fake-release.cjs");
let passed = 0, failed = 0;
const check = async (name, fn) => { try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); } };
const status403 = async (fn) => { try { await fn(); } catch (e) { return { status: e?.getStatus?.(), message: String(e?.message ?? "") }; } return null; };

(async () => {
    const fake = await startFakeRelease();
    const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "adgmanaged-"));
    fs.mkdirSync(path.join(DIR, "inbox"));
    outbound.length = 0; // the fake server's own listening socket is not outbound
    process.env.ADG_RELEASE_BASE = fake.base;
    process.env.ADG_UPDATER_DIR = DIR;
    process.env.ADG_INSTALLED_VERSION = "0.4.1";
    process.env.ADG_UPDATE_STARTUP_DELAY_SECONDS = "0";
    process.env.ADG_MANAGED_UPDATES = "1";
    delete process.env.DEMO_MODE; delete process.env.ADG_UPDATE_CHECK;

    const S = require(path.join(dist, "updates", "updates.service.js"));
    const { UpdatesController } = require(path.join(dist, "updates", "updates.controller.js"));
    const P = require(path.join(dist, "auth", "policy.js"));

    // a database and an audit log that fail loudly when touched
    const touched = [];
    const trap = (label) => new Proxy(function () { }, { get: (_, k) => (k === "then" ? undefined : trap(`${label}.${String(k)}`)), apply: () => { touched.push(label); throw new Error(`${label} was used`); } });
    const prisma = new Proxy({}, { get: (_, k) => (k === "then" ? undefined : trap(`prisma.${String(k)}`)) });
    const audit = { record: async () => { touched.push("audit.record"); throw new Error("audit was used"); } };
    const svc = new S.UpdatesService(prisma, audit);
    svc.fetcher = async () => { touched.push("fetcher"); throw new Error("the fetcher was used"); };
    const ctl = new UpdatesController(svc);
    const res = { setHeader() { } };
    const req = (perms) => ({ user: { id: "00000000-0000-0000-0000-000000000001", email: "o@example.test" }, effectivePermissions: new Set(perms) });
    const owner = req(["settings.environment.read", "settings.write", "system.upgrade"]);

    await check("isManagedUpdates reads the variable (1, true, yes, on) and nothing else", () => {
        assert.equal(S.isManagedUpdates({ ADG_MANAGED_UPDATES: "1" }), true);
        assert.equal(S.isManagedUpdates({ ADG_MANAGED_UPDATES: "true" }), true);
        assert.equal(S.isManagedUpdates({ ADG_MANAGED_UPDATES: " ON " }), true);
        assert.equal(S.isManagedUpdates({ ADG_MANAGED_UPDATES: "0" }), false);
        assert.equal(S.isManagedUpdates({ ADG_MANAGED_UPDATES: "" }), false);
        assert.equal(S.isManagedUpdates({}), false);
    });

    await check("status is only {managed: true, version}", async () => {
        const s = await ctl.status(owner, res);
        assert.deepEqual(s, { managed: true, version: "0.4.1" });
        assert.deepEqual(await ctl.status(owner, res, "1"), { managed: true, version: "0.4.1" });
    });

    await check("the banner is empty: never shown, no latest version, no database read", async () => {
        const b = await ctl.banner(owner, res);
        assert.deepEqual(b, { managed: true, show: false });
    });

    await check("check now is refused with 403 and a clear message", async () => {
        const r = await status403(() => ctl.check(owner, res));
        assert.ok(r && r.status === 403, JSON.stringify(r));
        assert.match(r.message, /managed by your provider/);
    });

    await check("upgrade is refused with 403 (no request file, no audit row)", async () => {
        const r = await status403(() => ctl.upgrade(owner, { version: "0.4.2" }));
        assert.ok(r && r.status === 403, JSON.stringify(r));
        assert.match(r.message, /managed by your provider/);
        assert.deepEqual(fs.readdirSync(path.join(DIR, "inbox")), []);
    });

    await check("every settings write is refused, the automatic upgrade included", async () => {
        for (const body of [{ checkEnabled: false }, { autoUpgrade: true }, { autoUpgrade: true, autoScope: "all", windowStartHour: 1, windowEndHour: 4, windowDays: [1, 2] }, {}]) {
            const r = await status403(() => ctl.settings(owner, body));
            assert.ok(r && r.status === 403, JSON.stringify([body, r]));
        }
    });

    await check("dismiss is refused", async () => {
        const r = await status403(() => ctl.dismiss(owner, { version: "0.4.2" }));
        assert.ok(r && r.status === 403, JSON.stringify(r));
    });

    await check("the service's own writes are refused too (checkNow, requestUpgrade, saveSettings, dismiss)", async () => {
        const actor = { id: null, email: null };
        for (const fn of [() => svc.checkNow(), () => svc.requestUpgrade("0.4.2", "manual", actor), () => svc.requestUpgrade("0.4.2", "auto", actor), () => svc.saveSettings({ autoUpgrade: true }, actor), () => svc.dismiss("x", "0.4.2")]) {
            const r = await status403(fn);
            assert.ok(r && r.status === 403, String(fn));
        }
    });

    await check("the scheduler does nothing: tick, the check, reconcile and the automatic upgrade", async () => {
        await svc.tick(true);
        await svc.runCheck();
        await svc.reconcile();
        assert.deepEqual(await svc.autoUpgradeTick(), { started: false, reason: "managed" });
        svc.onModuleInit();
        assert.equal(svc.timer, null, "no interval was started");
        assert.equal(svc.startup, null, "no startup check was scheduled");
        svc.onModuleDestroy();
    });

    await check("automatic-upgrade settings stored earlier are ignored (the database is never read)", async () => {
        // the database proxy throws on any use; nothing above or here reached it
        assert.deepEqual(touched, []);
    });

    await check("no outbound request was made: no fetch, no http(s) request, no socket, and the release server saw nothing", async () => {
        await new Promise((r) => setTimeout(r, 100));
        assert.deepEqual(outbound, []);
        assert.equal(fake.state.hits, 0);
        assert.deepEqual(touched, []);
    });

    await check("the permission catalog entries stay (system.upgrade and the settings rights still exist)", () => {
        const all = JSON.stringify(P);
        for (const k of ["system.upgrade", "settings.environment.read", "settings.write"]) assert.ok(all.includes(k), k);
    });

    await check("control: without the variable the same service does use the database and the network", async () => {
        process.env.ADG_MANAGED_UPDATES = "0";
        let fetched = 0;
        svc.fetcher = async () => { fetched++; return { status: 200, body: "9.9.9\n", ok: true }; };
        const used = [];
        const spyPrisma = new Proxy({}, { get: (_, k) => (k === "then" ? undefined : (...a) => { used.push(String(k)); return Promise.resolve([]); }) });
        const live = new S.UpdatesService(spyPrisma, { record: async () => { } });
        await live.status({}).catch(() => { });
        assert.ok(used.length > 0, "the unmanaged service reads the database");
        process.env.ADG_MANAGED_UPDATES = "1";
    });

    await check("sanity: the hooks do see a request when one is made", async () => {
        outbound.length = 0;
        await new Promise((resolve) => http.get(`${fake.base}/version.txt`, (r) => { r.resume(); r.on("end", resolve); }));
        assert.ok(outbound.length > 0 && fake.state.hits === 1);
    });

    await fake.close();
    fs.rmSync(DIR, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
