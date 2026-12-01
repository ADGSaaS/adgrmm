#!/usr/bin/env node
// Administration > Updates through the real HTTP API: who may see the banner and the page, who may check, change settings and upgrade,
// CSRF-safe sessions only (no API key), strict request bodies, the request file, one upgrade at a time, status following, audit rows.
// The server must run with the release source and the updater folder this test uses:
//   ADG_INSTALLED_VERSION=0.3.0 ADG_RELEASE_BASE=http://127.0.0.1:$FAKE_RELEASE_PORT ADG_UPDATER_DIR=$UPDATER_DIR ADG_UPDATE_STARTUP_DELAY_SECONDS=1000000
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3901 FAKE_RELEASE_PORT=3902 UPDATER_DIR=/tmp/adg-updater-e2e DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/updates-http.e2e.cjs
"use strict";
const fs = require("node:fs");
const path = require("node:path");
const { assert, call, json, runner, setup, uuid, sha256 } = require("./groupc-helpers.cjs");
const { startFakeRelease } = require("./updates-fake-release.cjs");

const DIR = process.env.UPDATER_DIR;
const FAKE_PORT = Number(process.env.FAKE_RELEASE_PORT || 0);
if (!DIR || !FAKE_PORT) { console.error("Set UPDATER_DIR and FAKE_RELEASE_PORT to what the server runs with."); process.exit(2); }

async function main() {
    fs.mkdirSync(path.join(DIR, "inbox"), { recursive: true });
    const fake = await startFakeRelease(FAKE_PORT);
    const { q, org, made, staffUser, cleanup } = await setup();
    const { test, finish } = runner();
    const reqPath = path.join(DIR, "inbox", "request.json");
    const clean = async () => {
        await q(`DELETE FROM update_runs`);
        await q(`UPDATE update_check_state SET checked_at = NULL, ok = false, error = NULL, latest_version = NULL, release = NULL, next_check_at = NULL WHERE id = 1`);
        await q(`UPDATE update_settings SET check_enabled = true, auto_upgrade = false, auto_scope = 'patch', window_start_hour = 2, window_end_hour = 5, window_days = '0,1,2,3,4,5,6' WHERE id = 1`);
        await q(`DELETE FROM update_dismissals`);
        for (const f of [reqPath, ...["status.json", "upgrade.log", "helper.json"].map((x) => path.join(DIR, x))]) fs.rmSync(f, { force: true });
        fake.state.mode = "ok"; fake.state.version = "0.3.1";
    };
    const ageCheck = () => q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`);
    const helperOn = () => fs.writeFileSync(path.join(DIR, "helper.json"), JSON.stringify({ helperVersion: 1, installedAt: new Date().toISOString(), mode: "native" }));

    const builtIn = async (name, label) => {
        const role = (await q(`SELECT id FROM roles WHERE lower(name) = $1 AND (organization_id = $2 OR scope = 'system') LIMIT 1`, [name, org])).rows[0];
        assert.ok(role, `built-in role ${name} exists (start the server first)`);
        const id = uuid(); made.users.push(id);
        const email = `${label}-${id}@example.test`;
        await q(`INSERT INTO users (id, organization_id, email, first_name, last_name, status, password_hash) VALUES ($1,$2,$3,'E2E',$4,'active','x')`, [id, org, email, label]);
        await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)`, [id, role.id]);
        const jti = uuid();
        await q(`INSERT INTO sessions (id, user_id, refresh_token) VALUES ($1,$2,$3)`, [jti, id, sha256(jti)]);
        const jwt = require("jsonwebtoken");
        return { id, email, token: jwt.sign({ sub: id, email, jti }, process.env.JWT_SECRET, { expiresIn: "1h" }) };
    };
    const owner = await builtIn("owner", "up-owner");
    const admin = await builtIn("admin", "up-admin");
    const tech = await staffUser("up-tech", ["settings.read", "devices.read", "tickets.read"]);
    const reader = await staffUser("up-reader", ["settings.environment.read"]);
    const writer = await staffUser("up-writer", ["settings.environment.read", "settings.write"]);
    const U = "/api/admin/updates";
    const post = (p, t, body) => call(`${U}${p}`, { method: "POST", token: t.token, body: body ?? {} });
    const get = (p, t) => json(`${U}${p}`, { token: t.token });
    await clean();

    await test("no sign-in: refused; an ordinary technician: refused, for the page and the banner", async () => {
        assert.ok([401, 403].includes((await call(U)).status));
        assert.equal((await call(U, { token: tech.token })).status, 403);
        assert.equal((await call(`${U}/banner`, { token: tech.token })).status, 403);
        assert.equal((await call(`${U}/dismiss`, { method: "POST", token: tech.token, body: { version: "0.3.1" } })).status, 403);
    });
    await test("an admin API key cannot stand in for a signed-in person", async () => {
        const r = await call(U, { headers: { "x-admin-api-key": process.env.ADMIN_API_KEY || "ci-only-admin-key-0123456789abcdef0123" } });
        assert.ok([401, 403].includes(r.status), `status ${r.status}`);
        const w = await call(`${U}/upgrade`, { method: "POST", headers: { "x-admin-api-key": process.env.ADMIN_API_KEY || "ci-only-admin-key-0123456789abcdef0123" }, body: { version: "0.3.1" } });
        assert.ok([401, 403].includes(w.status), `upgrade status ${w.status}`);
    });
    await test("a reader of the system configuration sees the page, but cannot check, change settings or upgrade", async () => {
        const s = await get("", reader);
        assert.equal(s.current.version, "0.3.0"); assert.equal(s.canUpgrade, false); assert.equal(s.demo, false);
        assert.equal((await post("/check", reader)).status, 403);
        assert.equal((await call(`${U}/settings`, { method: "PUT", token: reader.token, body: { checkEnabled: false } })).status, 403);
        assert.equal((await post("/upgrade", reader, { version: "0.3.1" })).status, 403);
    });
    await test("the page is never cached", async () => {
        const r = await call(U, { token: owner.token });
        assert.match(r.headers.get("cache-control") || "", /no-store/);
    });

    await test("check now (needs settings.write): the new release is found, the page and both banners know", async () => {
        const r = await post("/check", writer);
        assert.equal(r.status, 200);
        const b = await r.json();
        assert.equal(b.checked, true); assert.equal(b.status.latest.version, "0.3.1"); assert.equal(b.status.updateAvailable, true);
        assert.equal(b.status.check.ok, true);
        for (const u of [owner, admin, reader]) {
            const ban = await get("/banner", u);
            assert.equal(ban.show, true, u.email); assert.equal(ban.current, "0.3.0"); assert.equal(ban.latest.version, "0.3.1");
        }
        assert.equal((await get("/banner", owner)).canUpgrade, true);
        assert.equal((await get("/banner", admin)).canUpgrade, false, "an administrator does not hold the upgrade right by default");
    });
    await test("a second 'check now' within moments does not ask the release server again", async () => {
        const before = fake.state.hits;
        const b = await (await post("/check", writer)).json();
        assert.equal(b.checked, false); assert.equal(fake.state.hits, before);
    });
    await test("dismissing the banner is per person and per version", async () => {
        assert.equal((await post("/dismiss", admin, { version: "0.3.1" })).status, 200);
        assert.equal((await get("/banner", admin)).show, false);
        assert.equal((await get("/banner", owner)).show, true);
        assert.equal((await post("/dismiss", admin, { version: "0.3.1" })).status, 200, "twice is fine");
    });
    await test("dismiss and upgrade bodies are strict: wrong shapes and extra fields are 400", async () => {
        assert.equal((await post("/dismiss", owner, { version: "nope" })).status, 400);
        assert.equal((await post("/dismiss", owner, { version: "0.3.1", extra: 1 })).status, 400);
        assert.equal((await post("/dismiss", owner, {})).status, 400);
        for (const v of ["1.2", "0.3.1; id", "latest", "../0.3.1", "0.3.1-rc1", 5]) assert.equal((await post("/upgrade", owner, { version: v })).status, 400, String(v));
        assert.equal((await post("/upgrade", owner, { version: "0.3.1", force: true })).status, 400);
        assert.equal(fs.existsSync(reqPath), false);
    });

    await test("upgrade: an administrator without the right is refused; Owner is refused until the helper is installed, with the command", async () => {
        assert.equal((await post("/upgrade", admin, { version: "0.3.1" })).status, 403);
        assert.equal((await post("/upgrade", tech, { version: "0.3.1" })).status, 403);
        const r = await post("/upgrade", owner, { version: "0.3.1" });
        assert.equal(r.status, 409);
        assert.match(JSON.stringify(await r.json()), /install\.sh updater/);
        assert.equal(fs.existsSync(reqPath), false);
        const s = await get("", owner);
        assert.equal(s.helper.installed, false); assert.equal(s.canUpgrade, false); assert.match(s.helper.installCommand, /install\.sh updater$/);
    });
    await test("the refusals are in the audit log", async () => {
        const rows = (await q(`SELECT outcome, actor_email FROM audit_events WHERE action = 'system.upgrade.request' AND actor_user_id = $1`, [owner.id])).rows;
        assert.ok(rows.some((r) => r.outcome === "failure"));
        const denied = (await q(`SELECT 1 FROM audit_events WHERE actor_user_id = $1 AND outcome = 'failure' AND (action LIKE '%denied%' OR details::text LIKE '%system.upgrade%')`, [admin.id])).rows;
        assert.ok(denied.length >= 1, "the refused administrator is recorded by the permission guard");
    });

    await test("with the helper there: Owner's upgrade is accepted, writes one strict request file and is audited", async () => {
        helperOn();
        const s0 = await get("", owner);
        assert.equal(s0.helper.installed, true); assert.equal(s0.canUpgrade, true);
        const r = await post("/upgrade", owner, { version: "0.3.1" });
        assert.equal(r.status, 202);
        const b = await r.json();
        assert.equal(b.requested, true); assert.equal(b.toVersion, "0.3.1"); assert.equal(b.fromVersion, "0.3.0");
        const text = fs.readFileSync(reqPath, "utf8");
        const j = JSON.parse(text);
        assert.deepEqual(Object.keys(j), ["version", "requestedBy", "requestedAt", "nonce"]);
        assert.equal(j.requestedBy, owner.id); assert.equal(j.version, "0.3.1"); assert.match(j.nonce, /^[a-f0-9]{32}$/);
        const rows = (await q(`SELECT outcome, details FROM audit_events WHERE action = 'system.upgrade.request' AND actor_user_id = $1 AND outcome = 'success'`, [owner.id])).rows;
        assert.equal(rows.length, 1); assert.equal(rows[0].details.from, "0.3.0"); assert.equal(rows[0].details.to, "0.3.1");
        const s = await get("", owner);
        assert.equal(s.upgrade.state, "requested"); assert.equal(s.canUpgrade, false);
    });
    await test("a second upgrade while one is waiting is refused", async () => {
        assert.equal((await post("/upgrade", owner, { version: "0.3.1" })).status, 409);
        assert.equal((await get("/banner", owner)).upgrading, true);
    });
    await test("following the helper: running, then succeeded; the run, the audit entry and the history follow", async () => {
        const j = JSON.parse(fs.readFileSync(reqPath, "utf8"));
        fs.rmSync(reqPath);
        const base = { phase: "installing", targetVersion: "0.3.1", fromVersion: "0.3.0", requestedBy: owner.id, nonce: j.nonce, startedAt: "2026-11-30T12:00:00Z", updatedAt: "2026-11-30T12:01:00Z", finishedAt: null, exitCode: null, rolledBack: null, message: "Installing the new version." };
        fs.writeFileSync(path.join(DIR, "status.json"), JSON.stringify({ state: "running", ...base }));
        fs.writeFileSync(path.join(DIR, "upgrade.log"), "Downloading ADG RMM\nDatabase backed up to /x\n");
        let s = await get("", owner);
        assert.equal(s.upgrade.state, "running"); assert.equal(s.upgrade.phase, "installing"); assert.ok(s.upgrade.logTail.includes("Database backed up to /x"));
        fs.writeFileSync(path.join(DIR, "status.json"), JSON.stringify({ state: "succeeded", ...base, phase: "done", finishedAt: "2026-11-30T12:03:00Z", exitCode: 0, rolledBack: false, message: "ADG RMM is now 0.3.1." }));
        s = await get("", owner);
        assert.equal(s.upgrade.state, "succeeded"); assert.match(s.upgrade.message, /now 0\.3\.1/); assert.equal(s.history[0].outcome, "succeeded");
        const res = (await q(`SELECT outcome, details FROM audit_events WHERE action = 'system.upgrade.result' AND actor_user_id = $1`, [owner.id])).rows;
        assert.equal(res.length, 1); assert.equal(res[0].outcome, "success"); assert.equal(res[0].details.to, "0.3.1");
    });
    await test("a failed upgrade shows the rollback and the log tail", async () => {
        const r = await post("/upgrade", owner, { version: "0.3.1" });
        assert.equal(r.status, 202);
        const j = JSON.parse(fs.readFileSync(reqPath, "utf8")); fs.rmSync(reqPath);
        fs.writeFileSync(path.join(DIR, "upgrade.log"), "Upgrading 0.3.0 to 0.3.1\nThe new version did not come up. Going back to 0.3.0.\n");
        fs.writeFileSync(path.join(DIR, "status.json"), JSON.stringify({ state: "failed", phase: "done", targetVersion: "0.3.1", fromVersion: "0.3.0", requestedBy: owner.id, nonce: j.nonce, startedAt: "2026-11-30T12:00:00Z", updatedAt: "2026-11-30T12:03:00Z", finishedAt: "2026-11-30T12:03:00Z", exitCode: 1, rolledBack: true, message: "The new version (0.3.1) did not start correctly, so the server went back to 0.3.0." }));
        const s = await get("", owner);
        assert.equal(s.upgrade.state, "failed"); assert.equal(s.upgrade.rolledBack, true); assert.match(s.upgrade.message, /went back/);
        assert.ok(s.upgrade.logTail.some((l) => /Going back/.test(l)));
        assert.ok((await q(`SELECT 1 FROM audit_events WHERE action = 'system.upgrade.result' AND outcome = 'failure' AND actor_user_id = $1`, [owner.id])).rows.length >= 1);
    });
    await test("three upgrade requests at once: one accepted, two refused", async () => {
        fs.rmSync(path.join(DIR, "status.json"), { force: true });
        const rs = await Promise.all([1, 2, 3].map(() => post("/upgrade", owner, { version: "0.3.1" })));
        const codes = rs.map((r) => r.status).sort();
        assert.deepEqual(codes, [202, 409, 409]);
        assert.equal((await q(`SELECT count(*)::int AS n FROM update_runs WHERE outcome IN ('requested','running')`)).rows[0].n, 1);
        fs.rmSync(reqPath, { force: true });
        await q(`UPDATE update_runs SET outcome = 'failed', finished_at = now()`);
    });

    await test("settings: the check can be switched off by someone who may change settings, and check now then does nothing", async () => {
        const r = await call(`${U}/settings`, { method: "PUT", token: writer.token, body: { checkEnabled: false } });
        assert.equal(r.status, 200);
        const s = await r.json();
        assert.equal(s.check.enabled, false);
        await ageCheck();
        const before = fake.state.hits;
        const c = await (await post("/check", writer)).json();
        assert.equal(c.checked, false); assert.match(c.reason, /switched off/); assert.equal(fake.state.hits, before);
        assert.equal((await call(`${U}/settings`, { method: "PUT", token: writer.token, body: { checkEnabled: true } })).status, 200);
    });
    await test("settings: the automatic upgrade needs the upgrade right; the rest is validated strictly", async () => {
        const put = (t, body) => call(`${U}/settings`, { method: "PUT", token: t.token, body });
        assert.equal((await put(writer, { autoUpgrade: true })).status, 403);
        assert.equal((await put(admin, { autoUpgrade: true })).status, 403);
        const ok = await put(owner, { autoUpgrade: true, autoScope: "minor", windowStartHour: 1, windowEndHour: 4, windowDays: [1, 2] });
        assert.equal(ok.status, 200);
        const s = await ok.json();
        assert.equal(s.settings.autoUpgrade, true); assert.equal(s.settings.autoScope, "minor"); assert.deepEqual(s.settings.windowDays, [1, 2]);
        assert.ok(s.server.timeZone);
        for (const bad of [{ windowStartHour: 99 }, { autoScope: "everything" }, { windowDays: [9] }, { autoUpgrade: "yes" }, { surprise: 1 }]) assert.equal((await put(owner, bad)).status, 400, JSON.stringify(bad));
        assert.equal((await put(owner, { windowDays: [] })).status, 400, "automatic upgrade on with no weekday");
        assert.equal((await put(owner, { autoUpgrade: false })).status, 200);
        const rows = (await q(`SELECT 1 FROM audit_events WHERE action = 'system.update_settings.change' AND actor_user_id = $1`, [owner.id])).rows;
        assert.ok(rows.length >= 2);
    });
    await test("release source problems are shown quietly and the known update stays", async () => {
        for (const [mode, re] of [["notfound", /404/], ["garbage", /version number/], ["huge", /large/], ["redirect", /other\.invalid/]]) {
            await ageCheck(); fake.state.mode = mode;
            const c = await (await post("/check", writer)).json();
            assert.equal(c.checked, true);
            assert.equal(c.status.check.ok, false, mode); assert.match(c.status.check.error, re, mode);
            assert.equal(c.status.latest.version, "0.3.1", "the last good answer is kept");
        }
        fake.state.mode = "ok";
    });

    await clean();
    await cleanup();
    await fake.close();
    finish();
}
main().catch((e) => { console.error(e); process.exit(1); });
