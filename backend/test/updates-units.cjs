// The update checker's pure parts, without a database or a server: version comparison, the release lookup against a fake release
// server (and canned GitHub answers), the request file's strict form, status and log reading, the schedule and the maintenance window.
// Run after a build: node test/updates-units.cjs
"use strict";
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const assert = require("node:assert/strict");
const dist = path.join(__dirname, "..", process.env.DIST || "dist");
const V = require(path.join(dist, "updates", "version.js"));
const R = require(path.join(dist, "updates", "release-source.js"));
const F = require(path.join(dist, "updates", "update-files.js"));
const S = require(path.join(dist, "updates", "updates.service.js"));
const P = require(path.join(dist, "auth", "policy.js"));
const T = require(path.join(dist, "templates", "email-template-registry.js"));
const { startFakeRelease } = require("./updates-fake-release.cjs");

let passed = 0, failed = 0;
const check = async (name, fn) => { try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); } };

(async () => {
    /* ---------------------------------- versions ---------------------------------- */
    await check("versions compare by number, not by text", () => {
        assert.equal(V.compareVersions("0.10.0", "0.9.0"), 1);
        assert.equal(V.compareVersions("1.0.0", "0.99.99"), 1);
        assert.equal(V.compareVersions("0.3.1", "0.3.1"), 0);
        assert.equal(V.compareVersions("0.3.0", "0.3.1"), -1);
        assert.equal(V.compareVersions("v0.3.1", "0.3.1"), 0);
        assert.equal(V.compareVersions("2.0.0", "10.0.0"), -1);
    });
    await check("a prerelease sorts before its release, and is never offered", () => {
        assert.equal(V.compareVersions("1.4.0-rc1", "1.4.0"), -1);
        assert.equal(V.compareVersions("1.4.0", "1.4.0-rc1"), 1);
        assert.equal(V.isUpgrade("1.3.0", "1.4.0-rc1"), false);
        assert.equal(V.isUpgrade("1.3.0", "1.4.0-beta.2"), false);
        assert.equal(V.isUpgrade("1.4.0-rc1", "1.4.0"), true, "a prerelease install is offered its stable release");
        assert.equal(V.isUpgrade("1.4.0-rc1", "1.4.0-rc2"), false);
    });
    await check("the same version and a downgrade are never offered", () => {
        assert.equal(V.isUpgrade("0.3.1", "0.3.1"), false);
        assert.equal(V.isUpgrade("0.3.1", "0.3.0"), false);
        assert.equal(V.isUpgrade("1.0.0", "0.99.0"), false);
        assert.equal(V.isUpgrade("0.3.0", "0.3.1"), true);
        assert.equal(V.isUpgrade("0.3.0", "1.0.0"), true);
    });
    await check("unreadable versions are never offered", () => {
        for (const bad of ["", "latest", "1.2", "1.2.3.4", "a.b.c", "1.2.x", null, undefined, 5, "1.2.3; rm -rf /", "../1.2.3"]) {
            assert.equal(V.isUpgrade("0.3.0", bad), false, String(bad));
            assert.equal(V.parseSemver(bad), null, String(bad));
        }
        assert.equal(V.isUpgrade("garbage", "1.0.0"), false);
    });
    await check("the automatic upgrade's scope", () => {
        assert.equal(V.withinScope("0.3.0", "0.3.1", "patch"), true);
        assert.equal(V.withinScope("0.3.0", "0.4.0", "patch"), false);
        assert.equal(V.withinScope("0.3.0", "0.4.0", "minor"), true);
        assert.equal(V.withinScope("0.3.0", "1.0.0", "minor"), false);
        assert.equal(V.withinScope("0.3.0", "1.0.0", "all"), true);
        assert.equal(V.withinScope("0.3.1", "0.3.1", "all"), false);
        assert.equal(V.withinScope("0.3.1", "0.3.0", "all"), false);
        assert.equal(V.withinScope("0.3.0", "0.3.1-rc1", "all"), false);
    });
    await check("the highest stable version is picked from a list", () => {
        assert.equal(V.highestStable(["v0.3.0", "v0.10.0", "v0.9.9", "v1.0.0-rc1"]), "0.10.0");
        assert.equal(V.highestStable(["v1.0.0-rc1", "junk"]), null);
    });
    await check("the installed version comes from VERSION, else the package", () => {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), "adgver-"));
        const back = path.join(d, "backend"); fs.mkdirSync(back);
        fs.writeFileSync(path.join(back, "package.json"), JSON.stringify({ version: "0.1.0" }));
        assert.deepEqual(V.installedVersion(back, {}), { version: "0.1.0", official: false });
        fs.writeFileSync(path.join(d, "VERSION"), "0.3.4\n");
        assert.deepEqual(V.installedVersion(back, {}), { version: "0.3.4", official: true });
        assert.deepEqual(V.installedVersion(back, { ADG_INSTALLED_VERSION: "0.5.0" }), { version: "0.5.0", official: true });
        fs.writeFileSync(path.join(d, "VERSION"), "not a version");
        assert.equal(V.installedVersion(back, {}).official, false);
        fs.rmSync(d, { recursive: true, force: true });
    });

    /* --------------------- the lookup against a fake release server --------------------- */
    const fake = await startFakeRelease();
    const src = { kind: "base", base: fake.base };
    await check("success: the newest version is read from version.txt", async () => {
        fake.state.mode = "ok"; fake.state.version = "0.3.1";
        const r = await R.checkLatest(src);
        assert.equal(r.ok, true); assert.equal(r.latest.version, "0.3.1");
    });
    await check("the request is a plain GET with a generic user agent, no cookie and no token", async () => {
        const before = fake.state.hits;
        await R.checkLatest(src);
        assert.equal(fake.state.hits, before + 1);
        const ua = fake.state.userAgents.at(-1);
        assert.equal(ua, "adgrmm-update-check");
        assert.ok(!/127\.0\.0\.1|localhost|adgrmm\/|\d+\.\d+\.\d+/.test(ua), "no address or version in it");
        assert.equal(fake.state.cookies.at(-1), "");
        assert.deepEqual(fake.state.urls.at(-1), "/version.txt");
    });
    for (const [mode, re] of [["notfound", /HTTP 404/], ["garbage", /version number/], ["empty", /version number/], ["error", /HTTP 500/]]) {
        await check(`${mode}: a quiet error, not an exception`, async () => {
            fake.state.mode = mode;
            const r = await R.checkLatest(src);
            assert.equal(r.ok, false); assert.match(r.error, re);
        });
    }
    await check("a prerelease on the server is not offered", async () => {
        fake.state.mode = "prerelease";
        const r = await R.checkLatest(src);
        assert.equal(r.ok, true); assert.equal(r.latest, null);
    });
    await check("a huge body is refused, not read", async () => {
        fake.state.mode = "huge";
        const r = await R.checkLatest(src);
        assert.equal(r.ok, false); assert.equal(r.kind, "too_large"); assert.match(r.error, /large/);
    });
    await check("a redirect to another host is refused", async () => {
        fake.state.mode = "redirect";
        const r = await R.checkLatest(src);
        assert.equal(r.ok, false); assert.equal(r.kind, "redirect"); assert.match(r.error, /other\.invalid/);
    });
    await check("no answer in time: a timeout, quietly", async () => {
        fake.state.mode = "slow";
        await assert.rejects(R.fetchText(`${fake.base}/version.txt`, { allowHttp: true, allowLocal: true, redirectHosts: [], maxRedirects: 0, maxBytes: 1000, timeoutMs: 300 }), (e) => e.kind === "timeout");
    });
    await check("plain http is refused where https is required", async () => {
        await assert.rejects(R.fetchText(`${fake.base}/version.txt`, { allowHttp: false, allowLocal: true, redirectHosts: [], maxRedirects: 0, maxBytes: 1000, timeoutMs: 500 }), (e) => e.kind === "scheme");
    });
    await check("an address that is only numbers is refused for GitHub's policy (no loopback)", async () => {
        await assert.rejects(R.fetchText("https://127.0.0.1:9/x", { allowHttp: false, allowLocal: false, redirectHosts: [], maxRedirects: 0, maxBytes: 1000, timeoutMs: 500 }), (e) => e.kind === "blocked");
    });
    await check("a redirect to a host that is on the list is followed (once), to one that is not, refused", async () => {
        const hits = [];
        const a = await startFakeRelease(); const b = await startFakeRelease();
        a.state.mode = "redirect";
        // a redirects to other.invalid; list that host and nothing answers: a network error, not a refusal
        await assert.rejects(R.fetchText(`${a.base}/version.txt`, { allowHttp: true, allowLocal: true, redirectHosts: ["other.invalid"], maxRedirects: 2, maxBytes: 1000, timeoutMs: 800 }), (e) => e.kind === "network" || e.kind === "timeout" || e.kind === "blocked");
        await assert.rejects(R.fetchText(`${a.base}/version.txt`, { allowHttp: true, allowLocal: true, redirectHosts: ["127.0.0.1"], maxRedirects: 0, maxBytes: 1000, timeoutMs: 800 }), (e) => e.kind === "redirect");
        void hits; await a.close(); await b.close();
    });
    await fake.close();

    /* ----------------------------- GitHub answers, canned ----------------------------- */
    const gh = (status, body, headers = {}) => async () => ({ status, text: typeof body === "string" ? body : JSON.stringify(body), headers });
    const rel = (tag, extra = {}) => ({ tag_name: tag, name: `ADG RMM ${tag}`, draft: false, prerelease: false, published_at: "2026-11-27T10:00:00Z", html_url: `https://github.com/acme/rmm/releases/tag/${tag}`, body: "## Notes\n- one", ...extra });
    const gsrc = { kind: "github", repo: "acme/rmm" };
    await check("GitHub: the highest stable release wins; drafts and prereleases are ignored", async () => {
        const r = await R.checkLatest(gsrc, gh(200, [rel("v0.4.0", { prerelease: true }), rel("v0.3.2", { draft: true }), rel("v0.3.1"), rel("v0.10.0"), rel("v0.9.0"), rel("v0.11.0-rc1")]));
        assert.equal(r.ok, true); assert.equal(r.latest.version, "0.10.0");
        assert.equal(r.latest.name, "ADG RMM v0.10.0"); assert.equal(r.latest.publishedAt, "2026-11-27T10:00:00.000Z");
        assert.match(r.latest.url, /^https:\/\/github\.com\/acme\/rmm\/releases\/tag\//);
    });
    await check("GitHub: a release page link that is not on github.com is replaced", async () => {
        const r = await R.checkLatest(gsrc, gh(200, [rel("v0.3.1", { html_url: "https://evil.example/x" })]));
        assert.match(r.latest.url, /^https:\/\/github\.com\/acme\/rmm\/releases\/tag\/v0\.3\.1$/);
    });
    await check("GitHub: notes are cut to a bounded length", async () => {
        const r = await R.checkLatest(gsrc, gh(200, [rel("v0.3.1", { body: "x".repeat(50000) })]));
        assert.equal(r.latest.notes.length, R.NOTES_MAX);
    });
    await check("GitHub: no stable release at all is not an error", async () => {
        const r = await R.checkLatest(gsrc, gh(200, [rel("v1.0.0-rc1", { prerelease: true })]));
        assert.equal(r.ok, true); assert.equal(r.latest, null);
    });
    await check("GitHub: the rate limit is reported as such", async () => {
        const r = await R.checkLatest(gsrc, gh(403, { message: "API rate limit exceeded" }, { "x-ratelimit-remaining": "0" }));
        assert.equal(r.ok, false); assert.equal(r.kind, "rate_limit"); assert.match(r.error, /rate limit/i);
        const r2 = await R.checkLatest(gsrc, gh(429, ""));
        assert.equal(r2.kind, "rate_limit");
    });
    await check("GitHub: 404 and garbage are quiet errors", async () => {
        const r = await R.checkLatest(gsrc, gh(404, { message: "Not Found" }));
        assert.equal(r.ok, false); assert.match(r.error, /404/);
        const g = await R.checkLatest(gsrc, gh(200, "<html>"));
        assert.equal(g.ok, false); assert.equal(g.kind, "parse");
        const o = await R.checkLatest(gsrc, gh(200, { not: "a list" }));
        assert.equal(o.ok, false); assert.equal(o.kind, "parse");
    });
    await check("GitHub: the address asked is the repository's releases, with no identifying header", async () => {
        let seen;
        await R.checkLatest(gsrc, async (url, policy) => { seen = { url, policy }; return { status: 200, text: "[]", headers: {} }; });
        assert.match(seen.url, /^https:\/\/api\.github\.com\/repos\/acme\/rmm\/releases\?per_page=\d+$/);
        assert.equal(seen.policy.allowHttp, false); assert.equal(seen.policy.allowLocal, false);
        assert.deepEqual(seen.policy.redirectHosts.sort(), ["api.github.com", "github.com"]);
        assert.ok(!JSON.stringify(seen.policy.headers).match(/cookie|authorization/i));
    });
    await check("the release source follows the install's settings", () => {
        assert.deepEqual(R.sourceFromEnv({}), { kind: "github", repo: "adgsaas/adgrmm" });
        assert.deepEqual(R.sourceFromEnv({ ADG_REPO: "acme/rmm" }), { kind: "github", repo: "acme/rmm" });
        assert.deepEqual(R.sourceFromEnv({ ADG_REPO: "bad repo; x" }), { kind: "github", repo: "adgsaas/adgrmm" });
        assert.deepEqual(R.sourceFromEnv({ ADG_RELEASE_BASE: "https://dl.example.test/adg/" }), { kind: "base", base: "https://dl.example.test/adg" });
        assert.deepEqual(R.sourceFromEnv({ RELEASE_BASE: "https://x.test", ADG_REPO: "acme/rmm" }), { kind: "base", base: "https://x.test" });
    });

    /* --------------------------------- the request file --------------------------------- */
    const NOW = new Date("2026-11-30T12:00:00.000Z");
    await check("a request is one line with exactly four fields, in the order the helper expects", () => {
        const { text, request } = F.buildRequestText({ version: "0.3.1", requestedBy: "7b0a2f3c-1111-4222-8333-444455556666", now: NOW, nonce: "0123456789abcdef0123456789abcdef" });
        assert.equal(text, '{"version":"0.3.1","requestedBy":"7b0a2f3c-1111-4222-8333-444455556666","requestedAt":"2026-11-30T12:00:00.000Z","nonce":"0123456789abcdef0123456789abcdef"}\n');
        assert.deepEqual(Object.keys(request), ["version", "requestedBy", "requestedAt", "nonce"]);
        assert.equal(F.requestProblem(request, NOW), null);
    });
    await check("anything the helper would refuse is not written", () => {
        const ok = { version: "0.3.1", requestedBy: "u1", now: NOW, nonce: "0123456789abcdef0123456789abcdef" };
        for (const [patch, re] of [
            [{ version: "0.3.1; touch /tmp/x" }, /version/], [{ version: "$(id)" }, /version/], [{ version: "../1.2.3" }, /version/], [{ version: "1.2.3-rc1" }, /version/],
            [{ version: "1.2" }, /version/], [{ requestedBy: "a b" }, /requestedBy/], [{ requestedBy: "a/b" }, /requestedBy/], [{ requestedBy: "x".repeat(65) }, /requestedBy/],
            [{ nonce: "short" }, /nonce/], [{ nonce: "G".repeat(32) }, /nonce/],
        ]) assert.throws(() => F.buildRequestText({ ...ok, ...patch }), re, JSON.stringify(patch));
        assert.doesNotThrow(() => F.buildRequestText({ ...ok, version: "latest" }));
    });
    await check("a stale or future request time is a problem", () => {
        const r = { version: "0.3.1", requestedBy: "u", requestedAt: "2026-11-30T11:49:00.000Z", nonce: "0123456789abcdef0123456789abcdef" };
        assert.match(F.requestProblem(r, NOW), /old/);
        assert.equal(F.requestProblem({ ...r, requestedAt: "2026-11-30T11:51:00.000Z" }, NOW), null);
        assert.match(F.requestProblem({ ...r, requestedAt: "2026-11-30T12:11:00.000Z" }, NOW), /old/);
        assert.match(F.requestProblem({ ...r, requestedAt: "yesterday" }, NOW), /UTC/);
    });
    await check("only one request file can exist (exclusive create)", () => {
        const d = fs.mkdtempSync(path.join(os.tmpdir(), "adgreq-")); fs.mkdirSync(path.join(d, "inbox"));
        assert.equal(F.writeRequestExclusive(d, "a\n"), true);
        assert.equal(F.writeRequestExclusive(d, "b\n"), false);
        assert.equal(fs.readFileSync(path.join(d, "inbox", "request.json"), "utf8"), "a\n");
        assert.ok(F.requestFileAgeMs(d) < 5000);
        F.removeRequestFile(d); assert.equal(F.requestFileAgeMs(d), null);
        fs.rmSync(d, { recursive: true, force: true });
    });

    /* ------------------------------------ status, log ------------------------------------ */
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "adgstat-"));
    const good = { state: "running", phase: "installing", targetVersion: "0.3.1", fromVersion: "0.3.0", requestedBy: "u1", nonce: "0123456789abcdef0123456789abcdef", startedAt: "2026-11-30T12:00:00Z", updatedAt: "2026-11-30T12:01:00Z", finishedAt: null, exitCode: null, rolledBack: null, message: "Installing the new version." };
    await check("status.json is read; unknown fields are dropped and bad values become null", () => {
        fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ ...good, extra: "x", targetVersion: "evil", exitCode: "7", rolledBack: "yes" }));
        const s = F.readStatusFile(dir);
        assert.equal(s.state, "running"); assert.equal(s.phase, "installing"); assert.equal(s.targetVersion, null); assert.equal(s.exitCode, null); assert.equal(s.rolledBack, null);
        assert.ok(!("extra" in s));
    });
    await check("garbage, a huge file, a state it does not know, and a link are not status", () => {
        fs.writeFileSync(path.join(dir, "status.json"), "{{{"); assert.equal(F.readStatusFile(dir), null);
        fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ ...good, state: "exploded" })); assert.equal(F.readStatusFile(dir), null);
        fs.writeFileSync(path.join(dir, "status.json"), JSON.stringify({ ...good, message: "x".repeat(20000) })); assert.equal(F.readStatusFile(dir), null, "over 8 KB");
        fs.writeFileSync(path.join(dir, "real.json"), JSON.stringify(good)); fs.rmSync(path.join(dir, "status.json"));
        try { fs.symlinkSync(path.join(dir, "real.json"), path.join(dir, "status.json")); assert.equal(F.readStatusFile(dir), null, "a link is not read"); } catch (e) { if (e.code !== "EPERM") throw e; }
        fs.rmSync(path.join(dir, "status.json"), { force: true });
        assert.equal(F.readStatusFile(path.join(dir, "nope")), null);
    });
    await check("the log tail is bounded, cleaned of control characters and colours", () => {
        const lines = []; for (let i = 0; i < 1000; i++) lines.push(`line ${i}`);
        lines.push("\u001b[32m✓\u001b[0m done\u0007");
        fs.writeFileSync(path.join(dir, "upgrade.log"), lines.join("\n") + "\n");
        const t = F.readLogTail(dir, 50);
        assert.equal(t.length, 50); assert.equal(t.at(-1), "✓ done"); assert.equal(t.at(-2), "line 999");
        fs.writeFileSync(path.join(dir, "upgrade.log"), "x".repeat(500_000) + "\nlast\n");
        const t2 = F.readLogTail(dir, 5, 1000); assert.ok(t2.length <= 5); assert.equal(t2.at(-1), "last");
        assert.deepEqual(F.readLogTail(path.join(dir, "nope")), []);
    });
    await check("helper.json says the helper is installed", () => {
        assert.equal(F.readHelperInfo(dir), null);
        fs.writeFileSync(path.join(dir, "helper.json"), JSON.stringify({ helperVersion: 1, installedAt: "2026-11-30T10:00:00Z", mode: "docker" }));
        assert.deepEqual(F.readHelperInfo(dir), { version: 1, installedAt: "2026-11-30T10:00:00Z", mode: "docker" });
        fs.writeFileSync(path.join(dir, "helper.json"), "nonsense"); assert.equal(F.readHelperInfo(dir), null);
    });
    fs.rmSync(dir, { recursive: true, force: true });

    /* ------------------------------ schedule and window ------------------------------ */
    await check("the next check is 12 to 24 hours away", () => {
        const a = F.nextCheckAfter(NOW, () => 0), b = F.nextCheckAfter(NOW, () => 0.999999);
        assert.equal(a.getTime() - NOW.getTime(), 12 * 3600_000);
        assert.ok(b.getTime() - NOW.getTime() < 24 * 3600_000 && b.getTime() - NOW.getTime() > 23.9 * 3600_000);
    });
    await check("when a check is due", () => {
        const ago = (h) => new Date(NOW.getTime() - h * 3600_000), ahead = (h) => new Date(NOW.getTime() + h * 3600_000);
        assert.equal(F.checkDue({ checkedAt: null, nextCheckAt: null }, true, NOW), true, "never checked");
        assert.equal(F.checkDue({ checkedAt: null, nextCheckAt: null }, false, NOW), false, "switched off");
        assert.equal(F.checkDue({ checkedAt: ago(1), nextCheckAt: ahead(11) }, true, NOW), false);
        assert.equal(F.checkDue({ checkedAt: ago(13), nextCheckAt: ago(1) }, true, NOW), true);
        assert.equal(F.checkDue({ checkedAt: ago(1), nextCheckAt: ahead(11) }, true, NOW, true), false, "a fresh answer survives a restart");
        assert.equal(F.checkDue({ checkedAt: ago(7), nextCheckAt: ahead(5) }, true, NOW, true), true, "an old answer is renewed at startup");
        assert.equal(F.checkDue({ checkedAt: ago(1), nextCheckAt: ago(0.1) }, true, NOW, true), true);
    });
    await check("the maintenance window, by hour and weekday (server time)", () => {
        const at = (day, hour) => new Date(2026, 10, 1 + day, hour, 30); // 1 Nov 2026 is a Sunday
        const all = [0, 1, 2, 3, 4, 5, 6];
        assert.equal(F.inWindow(at(1, 3), { startHour: 2, endHour: 5, days: all }), true);
        assert.equal(F.inWindow(at(1, 5), { startHour: 2, endHour: 5, days: all }), false, "the end hour is not inside");
        assert.equal(F.inWindow(at(1, 1), { startHour: 2, endHour: 5, days: all }), false);
        assert.equal(F.inWindow(at(1, 3), { startHour: 2, endHour: 5, days: [0] }), false, "Monday is not in the list");
        assert.equal(F.inWindow(at(0, 3), { startHour: 2, endHour: 5, days: [0] }), true, "Sunday is");
        const over = { startHour: 22, endHour: 4, days: [5] }; // Friday night into Saturday
        assert.equal(F.inWindow(at(5, 23), over), true); assert.equal(F.inWindow(at(6, 2), over), true, "Saturday 02:30 belongs to Friday's window");
        assert.equal(F.inWindow(at(6, 23), over), false); assert.equal(F.inWindow(at(5, 2), over), false);
        assert.equal(F.inWindow(at(2, 14), { startHour: 0, endHour: 0, days: all }), true, "start equal to end means all day");
        assert.equal(F.inWindow(at(2, 14), { startHour: 0, endHour: 0, days: [] }), false);
    });
    await check("weekday lists are read safely", () => {
        assert.deepEqual(F.parseDays("0,1, 6"), [0, 1, 6]);
        assert.deepEqual(F.parseDays("7,-1,x,,3"), [3]);
        assert.deepEqual(F.parseDays(null), []);
    });

    /* ------------------------------- settings, switches ------------------------------- */
    const cur = S.DEFAULT_SETTINGS;
    await check("settings are checked and merged", () => {
        const n = S.normalizeSettings(cur, { autoUpgrade: true, autoScope: "minor", windowStartHour: 1, windowEndHour: 4, windowDays: [6, 0, 6] });
        assert.deepEqual(n, { checkEnabled: true, autoUpgrade: true, autoScope: "minor", windowStartHour: 1, windowEndHour: 4, windowDays: [0, 6] });
        assert.equal(S.normalizeSettings(cur, { checkEnabled: false }).checkEnabled, false);
        for (const bad of [{ autoUpgrade: "yes" }, { autoScope: "major" }, { windowStartHour: 24 }, { windowEndHour: -1 }, { windowStartHour: 1.5 }, { windowDays: [7] }, { windowDays: "1" }, { autoUpgrade: true, windowDays: [] }]) {
            assert.throws(() => S.normalizeSettings(cur, bad), (e) => e.getStatus?.() === 400, JSON.stringify(bad));
        }
    });
    await check("ADG_UPDATE_CHECK=off switches the check off completely", () => {
        const svc = new S.UpdatesService(null, null);
        for (const v of ["off", "OFF", "false", "0", "no", "disabled"]) assert.equal(svc.envOff({ ADG_UPDATE_CHECK: v }), true, v);
        for (const v of [undefined, "", "on", "true", "1"]) assert.equal(svc.envOff({ ADG_UPDATE_CHECK: v }), false, String(v));
        const saved = process.env.ADG_UPDATE_CHECK;
        process.env.ADG_UPDATE_CHECK = "off";
        assert.equal(svc.checksEnabled({ ...cur, checkEnabled: true }), false, "the environment wins over the setting");
        delete process.env.ADG_UPDATE_CHECK;
        assert.equal(svc.checksEnabled({ ...cur, checkEnabled: false }), false);
        assert.equal(svc.checksEnabled({ ...cur, checkEnabled: true }), true);
        if (saved !== undefined) process.env.ADG_UPDATE_CHECK = saved;
    });
    await check("the commands an administrator is shown", () => {
        const c = S.commandsFor("/opt/adgrmm", "0.3.1");
        assert.equal(c.installHelper, "sudo bash /opt/adgrmm/current/install.sh updater");
        assert.equal(c.manualUpgrade, "sudo bash /opt/adgrmm/install.sh upgrade --version 0.3.1");
        assert.equal(S.commandsFor("/srv/adg2", null).installHelper, "sudo ADG_HOME=/srv/adg2 bash /srv/adg2/current/install.sh updater");
        assert.deepEqual(S.updaterEnv({}), { dir: null, home: "/opt/adgrmm" });
        assert.deepEqual(S.updaterEnv({ ADG_UPDATER_DIR: "/data/updater", ADG_HOME: "/srv/x" }), { dir: "/data/updater", home: "/srv/x" });
    });

    /* ------------------------------ permission and template ------------------------------ */
    await check("system.upgrade is in the catalog, Owner holds it, Admin does not by default", () => {
        assert.ok(P.ALL_PERMISSIONS.includes("system.upgrade"));
        assert.ok(P.rolePermissions.owner.includes("system.upgrade"));
        assert.ok(!P.rolePermissions.admin.includes("system.upgrade"));
        assert.ok(!P.rolePermissions.operator.includes("system.upgrade") && !P.rolePermissions.viewer.includes("system.upgrade"));
        assert.ok(P.rolePermissions.admin.includes("settings.environment.read"), "an administrator sees the banner and the Updates page");
        assert.ok(!P.rolePermissions.operator.includes("settings.environment.read") && !P.rolePermissions.viewer.includes("settings.environment.read"), "ordinary technicians do not");
    });
    await check("the result email is registered and fills in", () => {
        const d = T.templateDef("system_upgrade_result");
        assert.equal(d.area, "system");
        const w = T.checkWording(d, d.subject, d.body);
        const out = T.renderText(w.body, { outcome: "failed", from_version: "0.3.0", to_version: "0.3.1", how: "the automatic upgrade", details: "The server went back to 0.3.0." });
        assert.match(out, /failed/); assert.match(out, /automatic upgrade/); assert.match(out, /went back/);
        assert.equal(T.renderSubject(d.subject, { outcome: "succeeded", from_version: "0.3.0", to_version: "0.3.1" }), "ADG RMM upgrade succeeded: 0.3.0 to 0.3.1");
    });

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
