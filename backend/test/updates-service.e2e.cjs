// The update checker and the upgrade request, in-process against a real database and a fake release server: the stored answer and its
// schedule, the switches, the request file (strict form, exclusive, one at a time), following the helper's status, the audit entries and
// the result email, the automatic upgrade's rules, and the demo. The helper itself is played by this test (it writes status.json).
//   ADG_E2E_ALLOW=1 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/updates-service.e2e.cjs
"use strict";
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const crypto = require("node:crypto");

if (process.env.ADG_E2E_ALLOW !== "1" || !/e2e/.test(process.env.DATABASE_URL || "")) { console.error("Refusing to run: set ADG_E2E_ALLOW=1 and an e2e-named DATABASE_URL."); process.exit(2); }
process.env.JWT_SECRET ||= "e2e-only-not-a-real-secret-e2e-only-not-a-real-secret";
process.env.DATA_ENCRYPTION_KEY ||= "e2e-only-data-key";
process.env.IMAP_POLL_ENABLED = "false";
process.env.NODE_ENV = "development";
process.env.NETWORK_DISCOVERY_SCHEDULER_ENABLED = "false"; process.env.NETWORK_DISCOVERY_POLLER_ENABLED = "false"; process.env.SNMP_POLLER_ENABLED = "false";
const DIR = fs.mkdtempSync(path.join(os.tmpdir(), "adgupd-"));
fs.mkdirSync(path.join(DIR, "inbox"));
process.env.ADG_UPDATER_DIR = DIR;
process.env.ADG_HOME = "/opt/adgrmm";
process.env.ADG_INSTALLED_VERSION = "0.3.0";
process.env.ADG_UPDATE_STARTUP_DELAY_SECONDS = "1000000";
delete process.env.ADG_UPDATE_CHECK; delete process.env.DEMO_MODE;

const { startFakeRelease } = require("./updates-fake-release.cjs");
let passed = 0, failed = 0;
const check = (name, ok, extra) => { if (ok) passed++; else failed++; console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && extra !== undefined ? `: ${JSON.stringify(extra)}` : ""}`); };
const fails = async (fn, re) => { try { await fn(); return false; } catch (e) { return re.test(JSON.stringify(e?.response ?? e?.message ?? e)); } };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const fake = await startFakeRelease();
    process.env.ADG_RELEASE_BASE = fake.base;
    require("reflect-metadata");
    const { NestFactory } = require("@nestjs/core");
    const dist = path.resolve(process.cwd(), "dist");
    const { AppModule } = require(path.join(dist, "app.module.js"));
    const { UpdatesService } = require(path.join(dist, "updates/updates.service.js"));
    const { PrismaService } = require(path.join(dist, "storage/prisma.service.js"));
    const files = require(path.join(dist, "updates/update-files.js"));

    const app = await NestFactory.createApplicationContext(AppModule, { logger: ["error"] });
    const svc = app.get(UpdatesService, { strict: false });
    const prisma = app.get(PrismaService, { strict: false });
    const q = (sql, ...p) => prisma.$queryRawUnsafe(sql, ...p);
    const sent = [];
    svc.smtp = { sendWithAttachment: async (...a) => { sent.push(a); return { ok: true, result: "sent" }; } };
    const stamp = Date.now();
    const org = await prisma.organizations.upsert({ where: { slug: "default" }, create: { name: "Default Organization", slug: "default" }, update: {} });
    const user = await prisma.users.create({ data: { organization_id: org.id, email: `upd-${stamp}@example.test`, first_name: "Upd", last_name: "Tester", status: "active", password_hash: "x" } });
    const actor = { id: user.id, email: user.email };
    const reset = async () => {
        await q(`DELETE FROM update_runs`);
        await q(`UPDATE update_check_state SET checked_at = NULL, ok = false, error = NULL, source = NULL, latest_version = NULL, release = NULL, next_check_at = NULL WHERE id = 1`);
        await q(`UPDATE update_settings SET check_enabled = true, auto_upgrade = false, auto_scope = 'patch', window_start_hour = 2, window_end_hour = 5, window_days = '0,1,2,3,4,5,6' WHERE id = 1`);
        files.removeRequestFile(DIR);
        for (const f of ["status.json", "upgrade.log", "helper.json"]) fs.rmSync(path.join(DIR, f), { force: true });
        fake.state.mode = "ok"; fake.state.version = "0.3.1"; fake.state.hits = 0;
        delete process.env.DEMO_MODE; delete process.env.ADG_UPDATE_CHECK;
    };
    const installHelper = () => fs.writeFileSync(path.join(DIR, "helper.json"), JSON.stringify({ helperVersion: 1, installedAt: new Date().toISOString(), mode: "docker" }));
    const status = (extra = {}) => svc.status({ canUpgrade: true, ...extra });
    const writeStatus = (o) => fs.writeFileSync(path.join(DIR, "status.json"), JSON.stringify(o));
    const reqFile = () => { try { return fs.readFileSync(path.join(DIR, "inbox", "request.json"), "utf8"); } catch { return null; } };
    const audits = async (action) => prisma.audit_events.findMany({ where: { action, actor_user_id: user.id }, orderBy: { created_at: "desc" } }).catch(() => []);
    const chan = await prisma.notification_channels.create({ data: { name: `Upd mail ${stamp}`, kind: "email", enabled: true, config: { recipients: ["ops@example.test"] } } });

    // ------------------------------------------------------------------ the check and its cache
    await reset();
    let s = await status();
    check("before any check: nothing known, no update, the source is named", s.latest === null && s.updateAvailable === false && s.check.checkedAt === null && /^your release server$/.test(s.check.source), s.check);
    const c1 = await svc.checkNow();
    s = await status();
    check("check now: 0.3.1 is found and is an update over 0.3.0", c1.checked === true && s.latest?.version === "0.3.1" && s.updateAvailable === true && s.check.ok === true && s.check.checkedAt, s.latest);
    check("the next check is 12 to 24 hours ahead", (() => { const d = Date.parse(s.check.nextCheckAt) - Date.now(); return d > 11.9 * 3600e3 && d < 24.1 * 3600e3; })(), s.check.nextCheckAt);
    check("the answer is stored, so a second reader gets it with no new request", (() => fake.state.hits === 1)(), fake.state.hits);
    const c2 = await svc.checkNow();
    check("check now twice in a row: the second is answered from the stored result", c2.checked === false && /moment/.test(c2.reason) && fake.state.hits === 1, c2);
    await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`);
    fake.state.version = "0.3.0";
    await svc.checkNow();
    s = await status();
    check("the same version as the one running is not an update", s.latest?.version === "0.3.0" && s.updateAvailable === false, s.latest);
    await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`);
    fake.state.version = "0.2.0";
    await svc.checkNow();
    s = await status();
    check("an older release is never offered", s.updateAvailable === false, s.latest);

    // failures are quiet and keep the last good answer
    await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`);
    fake.state.version = "0.3.1"; await svc.checkNow();
    for (const [mode, re] of [["notfound", /404/], ["garbage", /version number/], ["huge", /large/], ["redirect", /other\.invalid/], ["error", /500/]]) {
        await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`);
        fake.state.mode = mode;
        await svc.checkNow();
        s = await status();
        check(`${mode}: the error is kept for the page, ok is false, and the last good answer (0.3.1) is still known`, s.check.ok === false && re.test(s.check.error || "") && s.latest?.version === "0.3.1" && s.updateAvailable === true, s.check);
    }
    const backoff = Date.parse(s.check.nextCheckAt) - Date.now();
    check("after a failure the next try is one to two hours away", backoff > 0.9 * 3600e3 && backoff < 2.1 * 3600e3, backoff);

    // ------------------------------------------------------------------ switches and schedule
    await reset();
    await q(`UPDATE update_settings SET check_enabled = false WHERE id = 1`);
    const off = await svc.checkNow();
    s = await status();
    check("the setting off: no request is made at all, and the page says so", off.checked === false && fake.state.hits === 0 && s.check.enabled === false && s.check.settingOn === false, off);
    await svc.tick(true);
    check("the setting off: the scheduler makes no request either", fake.state.hits === 0);
    await q(`UPDATE update_settings SET check_enabled = true WHERE id = 1`);
    process.env.ADG_UPDATE_CHECK = "off";
    const off2 = await svc.checkNow();
    s = await status();
    await svc.tick(true);
    check("ADG_UPDATE_CHECK=off beats the setting: no request, and the page knows why", off2.checked === false && /ADG_UPDATE_CHECK/.test(off2.reason) && fake.state.hits === 0 && s.check.envOff === true && s.check.enabled === false, off2);
    delete process.env.ADG_UPDATE_CHECK;
    await svc.tick(true);
    s = await status();
    check("startup tick with nothing stored: one check is made", fake.state.hits === 1 && s.latest?.version === "0.3.1", fake.state.hits);
    await svc.tick(true);
    await svc.tick(false);
    check("a fresh answer: neither a restart nor the next tick asks again", fake.state.hits === 1, fake.state.hits);
    await q(`UPDATE update_check_state SET next_check_at = now() - interval '1 minute' WHERE id = 1`);
    await svc.tick(false);
    check("when its time has come the next tick asks again", fake.state.hits === 2, fake.state.hits);
    await q(`UPDATE update_check_state SET checked_at = now() - interval '7 hours', next_check_at = now() + interval '5 hours' WHERE id = 1`);
    await svc.tick(true);
    check("at startup an answer older than six hours is renewed", fake.state.hits === 3, fake.state.hits);
    check("what was sent carries nothing that names the install", fake.state.userAgents.every((u) => u === "adgrmm-update-check") && fake.state.cookies.every((c) => c === ""));

    // ------------------------------------------------------------------ requesting an upgrade
    await reset(); await svc.checkNow();
    check("no helper: the upgrade is refused with the command to run, and the page says so", await fails(() => svc.requestUpgrade("0.3.1", "manual", actor), /helper is not installed.*install\.sh updater/), null);
    s = await status();
    check("no helper: canUpgrade is false and the install command is shown", s.canUpgrade === false && s.helper.installed === false && /current\/install\.sh updater$/.test(s.helper.installCommand) && /install\.sh upgrade --version 0\.3\.1$/.test(s.commands.manualUpgrade), s.helper);
    check("a refused request is audited as a failure", (await audits("system.upgrade.request")).some((a) => a.outcome === "failure"));
    check("nothing was written for the helper", reqFile() === null);
    installHelper();
    s = await status();
    check("helper installed: the button is available", s.canUpgrade === true && s.helper.installed === true && s.helper.reason === "ok", s.helper);
    check("a person without the right does not get the button", (await svc.status({ canUpgrade: false })).canUpgrade === false);
    check("a version that is not the newest known is refused", await fails(() => svc.requestUpgrade("0.3.5", "manual", actor), /newest release/));
    check("the version running is refused", await (async () => { fake.state.version = "0.3.0"; await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`); await svc.checkNow(); const r = await fails(() => svc.requestUpgrade("0.3.0", "manual", actor), /newest release|not newer/); fake.state.version = "0.3.1"; await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`); await svc.checkNow(); return r; })());
    check("a made up version string never reaches the file", await fails(() => svc.requestUpgrade("0.3.1; touch /tmp/x", "manual", actor), /newest release/) && reqFile() === null);

    const r1 = await svc.requestUpgrade("0.3.1", "manual", actor);
    const text = reqFile();
    const parsed = JSON.parse(text);
    check("the request file is one line with exactly version, requestedBy, requestedAt and nonce, in that order", text.endsWith("\n") && text.trim().split("\n").length === 1 && JSON.stringify(Object.keys(parsed)) === JSON.stringify(["version", "requestedBy", "requestedAt", "nonce"]), text);
    check("it names the person by id (no address), the version, a recent UTC time and a 32 hex nonce", parsed.version === "0.3.1" && parsed.requestedBy === user.id && !/@/.test(text) && Math.abs(Date.now() - Date.parse(parsed.requestedAt)) < 10_000 && /^[a-f0-9]{32}$/.test(parsed.nonce) && parsed.nonce === r1.nonce, parsed);
    check("it passes the helper's own pattern", (() => {
        const re = /^\s*\{\s*"version"\s*:\s*"([0-9]+\.[0-9]+\.[0-9]+|latest)"\s*,\s*"requestedBy"\s*:\s*"([A-Za-z0-9._-]{1,64})"\s*,\s*"requestedAt"\s*:\s*"([0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\.[0-9]{1,3})?Z)"\s*,\s*"nonce"\s*:\s*"([a-f0-9]{32})"\s*\}\s*$/;
        return re.test(text);
    })());
    const run = (await q(`SELECT * FROM update_runs ORDER BY requested_at DESC LIMIT 1`))[0];
    check("the run is recorded: who, from, to, kind, nonce", run.outcome === "requested" && run.from_version === "0.3.0" && run.to_version === "0.3.1" && run.kind === "manual" && run.nonce === r1.nonce && run.requested_by === user.email, run);
    const ra = (await audits("system.upgrade.request")).find((a) => a.outcome === "success");
    check("the request is audited with who, from and to", ra && ra.details?.from === "0.3.0" && ra.details?.to === "0.3.1" && ra.target_id === "0.3.1" && ra.category === "settings", ra);
    check("a second request while one waits is refused (exclusive file)", await fails(() => svc.requestUpgrade("0.3.1", "manual", actor), /already/));
    s = await status();
    check("the page shows the upgrade as requested, and no second button", s.upgrade.state === "requested" && s.canUpgrade === false && s.upgrade.targetVersion === "0.3.1", s.upgrade);
    const banner = await svc.banner(user.id, true);
    check("the banner knows an upgrade is under way", banner.upgrading === true);

    // the helper picks it up
    files.removeRequestFile(DIR);
    writeStatus({ state: "running", phase: "installing", targetVersion: "0.3.1", fromVersion: "0.3.0", requestedBy: user.id, nonce: r1.nonce, startedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"), updatedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"), finishedAt: null, exitCode: null, rolledBack: null, message: "Installing the new version." });
    fs.writeFileSync(path.join(DIR, "upgrade.log"), "Downloading ADG RMM\nChecksum matches\nDatabase backed up to /x\n");
    s = await status();
    check("running: the phase and the log tail are shown", s.upgrade.state === "running" && s.upgrade.phase === "installing" && s.upgrade.logTail.includes("Checksum matches") && s.canUpgrade === false, s.upgrade);
    check("while running, a new request is refused", await fails(() => svc.requestUpgrade("0.3.1", "manual", actor), /in progress/));
    check("the run row says running", (await q(`SELECT outcome FROM update_runs WHERE nonce = $1`, r1.nonce))[0].outcome === "running");
    writeStatus({ state: "succeeded", phase: "done", targetVersion: "0.3.1", fromVersion: "0.3.0", requestedBy: user.id, nonce: r1.nonce, startedAt: "2026-11-30T12:00:00Z", updatedAt: "2026-11-30T12:03:00Z", finishedAt: "2026-11-30T12:03:00Z", exitCode: 0, rolledBack: false, message: "ADG RMM is now 0.3.1." });
    s = await status();
    check("succeeded: the page shows the result and the message, and no log is forced on it", s.upgrade.state === "succeeded" && /now 0\.3\.1/.test(s.upgrade.message) && s.history[0].outcome === "succeeded", s.upgrade);
    const done = (await q(`SELECT * FROM update_runs WHERE nonce = $1`, r1.nonce))[0];
    check("the run ends once: finished, exit code 0, notified", done.outcome === "succeeded" && done.finished_at && done.exit_code === 0 && done.rolled_back === false && done.notified === true, done);
    const res = (await audits("system.upgrade.result"))[0];
    check("the result is audited with from, to, kind and the outcome", res && res.outcome === "success" && res.details?.to === "0.3.1" && res.details?.kind === "manual" && res.details?.rolledBack === false, res);
    check("the result email went to the channel's addresses with the wording from the template", sent.length === 1 && sent[0][1] === "ops@example.test" && /upgrade succeeded: 0\.3\.0 to 0\.3\.1/.test(sent[0][2]) && /Started by/.test(sent[0][3]), sent[0]);
    await status(); await svc.tick(false);
    check("following it again changes nothing: still one audit entry and one email", (await audits("system.upgrade.result")).length === 1 && sent.length === 1);

    // a failure with a rollback
    sent.length = 0;
    const r2 = await svc.requestUpgrade("0.3.1", "manual", actor);
    files.removeRequestFile(DIR);
    writeStatus({ state: "failed", phase: "done", targetVersion: "0.3.1", fromVersion: "0.3.0", requestedBy: user.id, nonce: r2.nonce, startedAt: "2026-11-30T12:00:00Z", updatedAt: "2026-11-30T12:03:00Z", finishedAt: "2026-11-30T12:03:00Z", exitCode: 1, rolledBack: true, message: "The new version (0.3.1) did not start correctly, so the server went back to 0.3.0. The log shows why." });
    fs.writeFileSync(path.join(DIR, "upgrade.log"), "Upgrading 0.3.0 to 0.3.1\nThe new version did not come up. Going back to 0.3.0.\n[installer exit 1]\n");
    s = await status();
    check("failed: rollback status, the message and the log tail are shown", s.upgrade.state === "failed" && s.upgrade.rolledBack === true && /went back/.test(s.upgrade.message) && s.upgrade.logTail.some((l) => /Going back/.test(l)), s.upgrade);
    const f = (await audits("system.upgrade.result"))[0];
    check("the failure is audited as a failure, with the rollback", f && f.outcome === "failure" && f.details?.rolledBack === true && f.details?.exitCode === 1, f);
    check("the failure email says failed", sent.length === 1 && /failed/.test(sent[0][2]) && /went back/.test(sent[0][3]), sent[0]);
    check("after a failure a new request can be made again", await (async () => { const r = await svc.requestUpgrade("0.3.1", "manual", actor); files.removeRequestFile(DIR); await q(`UPDATE update_runs SET outcome = 'failed', finished_at = now() WHERE id = $1::uuid`, r.runId); return !!r.nonce; })());

    // the helper refuses (status refused with no nonce for an unreadable request)
    await q(`DELETE FROM update_runs`); sent.length = 0;
    const r3 = await svc.requestUpgrade("0.3.1", "manual", actor); files.removeRequestFile(DIR);
    writeStatus({ state: "refused", phase: null, targetVersion: null, fromVersion: null, requestedBy: null, nonce: null, startedAt: "2026-11-30T12:00:00Z", updatedAt: new Date().toISOString().replace(/\.\d+Z$/, "Z"), finishedAt: new Date(Date.now() + 1000).toISOString().replace(/\.\d+Z$/, "Z"), exitCode: null, rolledBack: false, message: "The request is not in the expected form." });
    s = await status();
    check("a request the helper refused ends as a failure with its reason", s.upgrade.state === "failed" && /expected form/.test(s.upgrade.message), s.upgrade);
    void r3;

    // not picked up
    await q(`DELETE FROM update_runs`); fs.rmSync(path.join(DIR, "status.json"), { force: true }); sent.length = 0;
    await svc.requestUpgrade("0.3.1", "manual", actor);
    const old = new Date(Date.now() - 5 * 60_000); fs.utimesSync(path.join(DIR, "inbox", "request.json"), old, old);
    s = await status();
    check("a request nobody picks up in three minutes is withdrawn and reported, with where to look", s.upgrade.state === "failed" && /did not pick up/.test(s.upgrade.message) && /adgrmm-updater\.path/.test(s.upgrade.message) && reqFile() === null && s.history[0].outcome === "not_picked_up", s.upgrade);
    check("a request that disappeared with no result ends as a failure after five minutes", await (async () => {
        await q(`DELETE FROM update_runs`);
        const r = await svc.requestUpgrade("0.3.1", "manual", actor); files.removeRequestFile(DIR);
        await q(`UPDATE update_runs SET requested_at = now() - interval '6 minutes' WHERE nonce = $1`, r.nonce);
        const st = await status();
        return st.upgrade.state === "failed" && /disappeared/.test(st.upgrade.message);
    })());

    // concurrent requests
    await q(`DELETE FROM update_runs`); files.removeRequestFile(DIR); fs.rmSync(path.join(DIR, "status.json"), { force: true });
    const results = await Promise.allSettled([svc.requestUpgrade("0.3.1", "manual", actor), svc.requestUpgrade("0.3.1", "manual", actor), svc.requestUpgrade("0.3.1", "manual", actor)]);
    check("three at once: exactly one is accepted, the others are refused", results.filter((r) => r.status === "fulfilled").length === 1 && results.filter((r) => r.status === "rejected").length === 2, results.map((r) => r.status));
    check("and exactly one run row and one file exist", Number((await q(`SELECT count(*)::int AS n FROM update_runs`))[0].n) === 1 && reqFile() !== null);

    // a stale file left by a crashed run (older than ten minutes) does not block
    await q(`DELETE FROM update_runs`);
    const stale = new Date(Date.now() - 15 * 60_000); fs.utimesSync(path.join(DIR, "inbox", "request.json"), stale, stale);
    check("a request file older than ten minutes is cleared and a new request goes through", await (async () => { const r = await svc.requestUpgrade("0.3.1", "manual", actor); return !!r.nonce && Date.now() - fs.statSync(path.join(DIR, "inbox", "request.json")).mtimeMs < 10_000; })());

    // ------------------------------------------------------------------ banner and dismissal
    await reset(); await svc.checkNow();
    let b = await svc.banner(user.id, false);
    check("banner: shown when an update exists, with both versions", b.show === true && b.current === "0.3.0" && b.latest.version === "0.3.1", b);
    await svc.dismiss(user.id, "0.3.1");
    b = await svc.banner(user.id, false);
    check("dismissed for this person and this version", b.show === false && b.dismissed === true && b.available === true);
    const other = await prisma.users.create({ data: { organization_id: org.id, email: `upd2-${stamp}@example.test`, first_name: "Upd", last_name: "Two", status: "active", password_hash: "x" } });
    check("dismissal is per person: another person still sees it", (await svc.banner(other.id, false)).show === true);
    fake.state.version = "0.3.2"; await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`); await svc.checkNow();
    b = await svc.banner(user.id, false);
    check("a newer release shows the banner again", b.show === true && b.latest.version === "0.3.2", b);
    await svc.dismiss(user.id, "0.3.1"); await svc.dismiss(user.id, "0.3.1");
    check("dismissing twice is harmless", Number((await q(`SELECT count(*)::int AS n FROM update_dismissals WHERE user_id = $1::uuid AND version = '0.3.1'`, user.id))[0].n) === 1);
    fake.state.version = "0.3.0"; await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`); await svc.checkNow();
    check("no banner when up to date", (await svc.banner(other.id, false)).show === false);

    // ------------------------------------------------------------------ automatic upgrade
    await reset(); await svc.checkNow(); installHelper();
    const at = (day, hour) => new Date(2026, 10, 1 + day, hour, 30); // Sunday 1 Nov 2026 + day
    const auto = (d) => svc.autoUpgradeTick(d);
    let a = await auto(at(1, 3));
    check("automatic upgrade is off by default: nothing happens", a.started === false && a.reason === "off" && reqFile() === null, a);
    await q(`UPDATE update_settings SET auto_upgrade = true WHERE id = 1`);
    a = await auto(at(1, 12));
    check("outside the window: nothing happens", a.started === false && a.reason === "outside-window" && reqFile() === null, a);
    await q(`UPDATE update_settings SET window_days = '0,2' WHERE id = 1`);
    a = await auto(at(1, 3));
    check("a weekday that is not chosen: nothing happens", a.started === false && a.reason === "outside-window", a);
    await q(`UPDATE update_settings SET window_days = '0,1,2,3,4,5,6' WHERE id = 1`);
    fake.state.version = "0.4.0"; await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`); await svc.checkNow();
    a = await auto(at(1, 3));
    check("scope patch only: a minor release is not installed by itself", a.started === false && a.reason === "out-of-scope" && reqFile() === null, a);
    await q(`UPDATE update_settings SET auto_scope = 'minor' WHERE id = 1`);
    fake.state.version = "1.0.0"; await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`); await svc.checkNow();
    a = await auto(at(1, 3));
    check("scope minor: a major release is not installed by itself", a.started === false && a.reason === "out-of-scope", a);
    fake.state.version = "0.3.1"; await q(`UPDATE update_check_state SET checked_at = now() - interval '1 hour' WHERE id = 1`); await svc.checkNow();
    await q(`UPDATE update_settings SET auto_scope = 'patch' WHERE id = 1`);
    fs.rmSync(path.join(DIR, "helper.json"));
    a = await auto(at(1, 3));
    check("without the helper nothing is attempted", a.started === false && a.reason === "no-helper", a);
    installHelper();
    process.env.ADG_UPDATE_CHECK = "off";
    a = await auto(at(1, 3));
    check("with the check switched off by the environment nothing is attempted", a.started === false && a.reason === "check-off", a);
    delete process.env.ADG_UPDATE_CHECK;
    a = await auto(at(1, 3));
    check("inside the window, in scope, helper there: the upgrade is requested", a.started === true && reqFile() !== null, a);
    const autoRun = (await q(`SELECT * FROM update_runs ORDER BY requested_at DESC LIMIT 1`))[0];
    check("it is recorded as automatic and audited with no person", autoRun.kind === "auto" && autoRun.requested_by_id === null && JSON.parse(reqFile()).requestedBy === "auto-upgrade", autoRun);
    check("the audit entry says automatic", (await prisma.audit_events.findMany({ where: { action: "system.upgrade.request", actor_email: "automatic upgrade" } })).length >= 1);
    a = await auto(at(1, 3));
    check("never during an active upgrade", a.started === false, a);
    files.removeRequestFile(DIR);
    writeStatus({ state: "running", phase: "installing", targetVersion: "0.3.1", fromVersion: "0.3.0", requestedBy: "auto-upgrade", nonce: autoRun.nonce, startedAt: "2026-11-30T12:00:00Z", updatedAt: "2026-11-30T12:00:00Z", finishedAt: null, exitCode: null, rolledBack: null, message: "x" });
    a = await auto(at(1, 3));
    check("nor while the helper reports one running", a.started === false, a);
    sent.length = 0;
    writeStatus({ state: "failed", phase: "done", targetVersion: "0.3.1", fromVersion: "0.3.0", requestedBy: "auto-upgrade", nonce: autoRun.nonce, startedAt: "2026-11-30T12:00:00Z", updatedAt: "2026-11-30T12:05:00Z", finishedAt: "2026-11-30T12:05:00Z", exitCode: 1, rolledBack: true, message: "The new version did not start; the server went back." });
    await status();
    check("an automatic failure is audited and the admins are emailed, saying it was the automatic upgrade", sent.length === 1 && /automatic upgrade/.test(sent[0][3]) && (await prisma.audit_events.findMany({ where: { action: "system.upgrade.result", outcome: "failure", actor_user_id: null } })).length >= 1, sent[0]);
    a = await auto(at(1, 3));
    check("a version the automatic upgrade already tried is not retried by itself", a.started === false && a.reason === "already-tried", a);

    // ------------------------------------------------------------------ demo
    await reset(); await svc.checkNow(); installHelper();
    process.env.DEMO_MODE = "1";
    check("demo: an upgrade is refused", await fails(() => svc.requestUpgrade("0.3.1", "manual", actor), /demo/) && reqFile() === null);
    check("demo: check now is refused", await fails(() => svc.checkNow(), /demo/));
    check("demo: settings cannot be changed", await fails(() => svc.saveSettings({ autoUpgrade: true }, actor), /demo/));
    check("demo: the banner is never shown, the automatic upgrade never runs", (await svc.banner(user.id, true)).show === false && (await auto(at(1, 3))).reason === "demo");
    check("demo: the page says it is the demo and offers no button", await (async () => { const st = await status(); return st.demo === true && st.canUpgrade === false; })());
    delete process.env.DEMO_MODE;

    // ------------------------------------------------------------------ settings
    await reset();
    const saved = await svc.saveSettings({ autoUpgrade: true, autoScope: "minor", windowStartHour: 1, windowEndHour: 4, windowDays: [1, 2, 3] }, actor);
    s = await status();
    check("settings are stored and read back", saved.autoUpgrade === true && s.settings.autoUpgrade === true && s.settings.autoScope === "minor" && s.settings.windowStartHour === 1 && JSON.stringify(s.settings.windowDays) === "[1,2,3]" && s.settings.updatedBy === user.email, s.settings);
    check("the change is audited", (await audits("system.update_settings.change")).length === 1);
    check("bad settings are refused and change nothing", await fails(() => svc.saveSettings({ windowStartHour: 99 }, actor), /hour/) && (await status()).settings.windowStartHour === 1);
    check("the page reports the server's time zone", typeof s.server.timeZone === "string" && s.server.timeZone.length > 0);

    await q(`DELETE FROM notification_channels WHERE id = $1::uuid`, chan.id);
    await q(`DELETE FROM update_runs`); await q(`DELETE FROM update_dismissals`);
    await prisma.audit_events.deleteMany({ where: { OR: [{ actor_user_id: { in: [user.id, other.id] } }, { actor_email: "automatic upgrade" }] } }).catch(() => { });
    await prisma.users.deleteMany({ where: { id: { in: [user.id, other.id] } } });
    await app.close(); await fake.close();
    fs.rmSync(DIR, { recursive: true, force: true });
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
