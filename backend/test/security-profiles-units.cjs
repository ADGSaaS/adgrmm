// Security baseline profiles as plain functions: validation, judging, scoring, the CIS-style data, the generated read-only script.
// No database, no server: node test/security-profiles-units.cjs   (the last part runs the script with PowerShell when it is installed)
const path = require("node:path");
const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const dist = (p) => require(path.join(__dirname, "..", "dist", "security", "profiles", p));
const core = dist("profile.core.js");
const { CIS_L1_PROFILE, CIS_L1_CHECKS } = dist("profile.cis-l1.js");

let failed = 0, n = 0;
const check = (name, fn) => { n++; try { fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); } };

const chk = (over = {}) => ({
    id: "t.one", title: "T", description: "d", category: "c", severity: "medium", type: "registry",
    params: { path: "HKLM\\SOFTWARE\\Test", name: "Value" }, expect: { op: "eq", value: 1 }, remediation: "fix it", ...over,
});
const ok = (v) => ({ s: "ok", v });
const ev = (c, o) => core.evaluateCheck(c, o).result;

// ---- judging ---------------------------------------------------------------------------------------------------
check("eq compares numbers by value and text without case", () => {
    assert.equal(core.meets({ op: "eq", value: 1 }, "1"), true);
    assert.equal(core.meets({ op: "eq", value: 1 }, 1), true);
    assert.equal(core.meets({ op: "eq", value: 1 }, 2), false);
    assert.equal(core.meets({ op: "eq", value: "Block" }, "block"), true);
    assert.equal(core.meets({ op: "eq", value: "True" }, "false"), false);
});
check("ne, in, notin", () => {
    assert.equal(core.meets({ op: "ne", value: 0 }, 1), true);
    assert.equal(core.meets({ op: "ne", value: 0 }, "0"), false);
    assert.equal(core.meets({ op: "in", value: [1, 2] }, "2"), true);
    assert.equal(core.meets({ op: "in", value: [1, 2] }, 3), false);
    assert.equal(core.meets({ op: "notin", value: ["a"] }, "A"), false);
});
check("range boundaries are inclusive, either end optional", () => {
    const r = { op: "range", min: 1, max: 5 };
    for (const [v, e] of [[0, false], [1, true], [5, true], [6, false], ["3", true], ["x", false], [-1, false]]) assert.equal(core.meets(r, v), e, String(v));
    assert.equal(core.meets({ op: "range", min: 14 }, 14), true);
    assert.equal(core.meets({ op: "range", min: 14 }, 13), false);
    assert.equal(core.meets({ op: "range", max: 3 }, 3), true);
    assert.equal(core.meets({ op: "range", max: 3 }, 4), false);
});
check("a boolean is not mistaken for a number", () => assert.equal(core.meets({ op: "eq", value: 1 }, true), false));
check("contains and matches", () => {
    assert.equal(core.meets({ op: "contains", value: "fail" }, "Success and Failure"), true);
    assert.equal(core.meets({ op: "matches", value: "^Protection\\s+On$" }, "protection  on"), true);
    assert.equal(core.meets({ op: "matches", value: "^x" }, "abc"), false);
});
check("evaluateCheck: absent follows absentIs (default fail)", () => {
    assert.equal(ev(chk(), { s: "absent" }), "fail");
    assert.equal(ev(chk({ absentIs: "pass" }), { s: "absent" }), "pass");
    assert.equal(ev(chk({ absentIs: "not_applicable" }), { s: "absent" }), "not_applicable");
});
check("evaluateCheck: errors and missing observations are unknown, never fail", () => {
    assert.equal(ev(chk(), { s: "error", d: "denied" }), "unknown");
    assert.equal(ev(chk(), undefined), "unknown");
    assert.equal(ev(chk(), { s: "ok", v: null }), "unknown");
});
check("evaluateCheck: pass and fail carry the value read", () => {
    const p = core.evaluateCheck(chk(), ok(1)); assert.equal(p.result, "pass"); assert.equal(p.actual, 1);
    const f = core.evaluateCheck(chk(), ok(0)); assert.equal(f.result, "fail"); assert.match(f.detail, /expected equal to 1/);
});

// ---- the vectors shared with the agent (agents/tests/AgentCoreTests/BaselineTests.cs) ---------------------------
const vectors = JSON.parse(require("node:fs").readFileSync(path.join(__dirname, "..", "..", "agents", "tests", "AgentCoreTests", "samples", "baseline-vectors.json"), "utf8"));
check(`all ${vectors.meets.length} shared judging vectors agree with the agent`, () => {
    for (const v of vectors.meets) assert.equal(core.meets(v.expect, v.actual), v.meets, JSON.stringify(v));
});
check(`all ${vectors.outcomes.length} shared outcome vectors agree with the agent`, () => {
    for (const v of vectors.outcomes) assert.equal(core.evaluateCheck({ id: "t", ...v.check }, v.obs.s === "ok" && v.obs.v === undefined ? { s: "ok", v: null } : v.obs).result, v.result, JSON.stringify(v));
});

// ---- scoring ---------------------------------------------------------------------------------------------------
check("score is the weighted share of passed among pass+fail; unknown and n/a are left out", () => {
    const checks = [chk({ id: "a", severity: "critical" }), chk({ id: "b", severity: "low" }), chk({ id: "c", severity: "high" }), chk({ id: "d" }), chk({ id: "e", absentIs: "not_applicable" })];
    const r = core.evaluateProfile({ checks }, { a: ok(1), b: ok(0), c: { s: "error" }, d: ok(1), e: { s: "absent" } });
    // pass: a(8)+d(3)=11, fail: b(1) => 11/12
    assert.equal(r.score, 92); assert.equal(r.grade, "A");
    assert.deepEqual(r.counts, { pass: 2, fail: 1, unknown: 1, not_applicable: 1 });
    assert.equal(r.failedBySeverity.low, 1);
});
check("no readable check means no score", () => {
    const r = core.evaluateProfile({ checks: [chk()] }, {});
    assert.equal(r.score, null); assert.equal(r.grade, null);
});
check("grades", () => { for (const [s, g] of [[100, "A"], [90, "A"], [89, "B"], [80, "B"], [79, "C"], [70, "C"], [69, "D"], [60, "D"], [59, "F"], [0, "F"]]) assert.equal(core.gradeFor(s), g); });

// ---- validation ------------------------------------------------------------------------------------------------
const prof = (over = {}) => ({ key: "my-profile", name: "Mine", description: "d", version: 1, checks: [chk()], ...over });
check("a good profile validates", () => assert.deepEqual(core.validateProfile(prof()), []));
check("bad keys, empty checks and a non-object are refused", () => {
    assert.ok(core.validateProfile(null).length);
    assert.ok(core.validateProfile(prof({ key: "Bad Key" })).length);
    assert.ok(core.validateProfile(prof({ checks: [] })).length);
    assert.ok(core.validateProfile(prof({ version: 0 })).length);
});
check("duplicate check ids are refused", () => assert.ok(core.validateProfile(prof({ checks: [chk(), chk()] })).some((m) => /twice/.test(m))));
check("registry paths must be HKLM and plain (no traversal, quotes or injection)", () => {
    for (const path of ["HKCU\\Software\\X", "HKLM\\SOFTWARE\\..\\X", "HKLM\\SOFTWARE\\X'; calc; '", "HKLM\\SOFTWARE\\$(evil)", "HKLM\\SOFTWARE\\X\"", "HKLM\\SOFTWARE\\a`b"]) {
        assert.ok(core.validateCheck(chk({ params: { path, name: "V" } })).length, path);
    }
    assert.ok(core.validateCheck(chk({ params: { path: "HKLM\\SOFTWARE\\X", name: "V'; calc; '" } })).length);
});
check("unknown policy settings, services with quotes, firewall profiles and commands are refused", () => {
    assert.ok(core.validateCheck(chk({ type: "secpol", params: { setting: "SeDebugPrivilege" } })).length);
    assert.ok(core.validateCheck(chk({ type: "service", params: { name: "x' -or 1=1", field: "state" } })).length);
    assert.ok(core.validateCheck(chk({ type: "service", params: { name: "Spooler", field: "binarypath" } })).length);
    assert.ok(core.validateCheck(chk({ type: "firewall", params: { profile: "guest", property: "Enabled" } })).length);
    assert.ok(core.validateCheck(chk({ type: "command", params: { id: "calc.exe" } })).length, "a profile cannot carry command text");
    assert.ok(core.validateCheck(chk({ type: "command", params: { id: "Get-Process | Stop-Process" } })).length);
    assert.ok(core.validateCheck(chk({ type: "nonsense" })).length);
});
check("each check type has one valid example", () => {
    for (const c of [
        chk({ type: "secpol", params: { setting: "MinimumPasswordLength" } }), chk({ type: "auditpol", params: { subcategory: "Logon" } }),
        chk({ type: "service", params: { name: "Spooler", field: "start" } }), chk({ type: "firewall", params: { profile: "public", property: "Enabled" } }),
        chk({ type: "feature", params: { name: "SMB1Protocol" } }), chk({ type: "command", params: { id: "tpm-ready" } }),
    ]) assert.deepEqual(core.validateCheck(c), [], c.type);
});
check("expectations are validated", () => {
    for (const expect of [null, { op: "eq" }, { op: "range" }, { op: "range", min: 5, max: 1 }, { op: "in", value: [] }, { op: "matches", value: "(" }, { op: "matches", value: "(a+)+" }, { op: "weird", value: 1 }]) {
        assert.ok(core.validateCheck(chk({ expect })).length, JSON.stringify(expect));
    }
});

// ---- the CIS-style profile -------------------------------------------------------------------------------------
check("the CIS-style profile is valid and says what it is not", () => {
    assert.deepEqual(core.validateProfile(CIS_L1_PROFILE), []);
    assert.match(CIS_L1_PROFILE.notice, /not a certified CIS Benchmark/i);
    assert.match(CIS_L1_PROFILE.name, /CIS-aligned/);
});
check("it has a broad, unique set of checks across every check type", () => {
    assert.ok(CIS_L1_CHECKS.length >= 60, String(CIS_L1_CHECKS.length));
    assert.equal(new Set(CIS_L1_CHECKS.map((c) => c.id)).size, CIS_L1_CHECKS.length);
    for (const t of core.CHECK_TYPES) assert.ok(CIS_L1_CHECKS.some((c) => c.type === t), t);
    assert.ok(new Set(CIS_L1_CHECKS.map((c) => c.category)).size >= 10);
});
check("every check has guidance, and no title or id copies a benchmark numbering", () => {
    for (const c of CIS_L1_CHECKS) {
        assert.ok(c.remediation.length > 10 && c.description.length > 10, c.id);
        assert.ok(!/^\d+(\.\d+)+/.test(c.title) && !/^\d+(\.\d+)+/.test(c.id), c.id);
        assert.ok(!/\bCIS Benchmark\b|\(L1\)|\(Automated\)|Ensure '/.test(c.title + c.description), c.id);
    }
});
check("a healthy device passes, a neglected one scores low", () => {
    const good = {}, bad = {};
    for (const c of CIS_L1_CHECKS) {
        const e = c.expect;
        const pickGood = e.op === "eq" ? e.value : e.op === "in" ? e.value[0] : e.op === "range" ? (e.min ?? e.max) : e.op === "ne" ? "__other__" : "";
        good[c.id] = ok(pickGood);
        bad[c.id] = c.absentIs === "pass" ? { s: "absent" } : { s: "absent" };
    }
    const g = core.evaluateProfile(CIS_L1_PROFILE, good);
    assert.equal(g.score, 100, JSON.stringify(g.results.filter((r) => r.result !== "pass").slice(0, 3)));
    const b = core.evaluateProfile(CIS_L1_PROFILE, bad);
    assert.ok(b.score < 60, String(b.score));
});

// ---- the generated script --------------------------------------------------------------------------------------
const script = core.buildProfileScript(CIS_L1_CHECKS);
check("the script only reads: no setting, starting, stopping or writing verbs", () => {
    const banned = /Set-ItemProperty|New-ItemProperty|Remove-ItemProperty|Set-Service|Stop-Service|Start-Service|Restart-|Enable-|Disable-|Set-NetFirewall|New-NetFirewall|Set-MpPreference|Add-MpPreference|Invoke-Expression|\biex\b|Invoke-WebRequest|Start-Process|netsh|reg\.exe|\bsc\.exe|bcdedit|auditpol\.exe \/set|secedit\.exe \/configure|Out-File|Set-Content|Add-Content/i;
    assert.ok(!banned.test(script), script.match(banned)?.[0]);
    assert.ok(script.includes("secedit.exe /export"));
    // the only deletion is of its own temporary export
    const removes = script.match(/Remove-Item[^\n]*/g) ?? [];
    assert.equal(removes.length, 1); assert.match(removes[0], /\$f /);
});
check("check data is carried as base64 data, never as script text", () => {
    const evil = [chk({ id: "x.evil", params: { path: "HKLM\\SOFTWARE\\X", name: "V" } })];
    const s = core.buildProfileScript(evil);
    assert.ok(!s.includes("x.evil"), "the id is inside the encoded blob only");
    assert.throws(() => core.buildProfileScript([chk({ type: "command", params: { id: "calc.exe" } })]));
});
check("output parsing: takes the marked line, ignores noise, survives junk", () => {
    const out = `noise\n${core.PROFILE_OUTPUT_MARKER}{"a":{"s":"ok","v":"1"},"b":{"s":"absent","v":null},"c":{"s":"weird","v":{"x":1}}}\nmore`;
    const o = core.parseProfileOutput(out);
    assert.deepEqual(o.a, { s: "ok", v: "1" });
    assert.equal(o.b.s, "absent");
    assert.equal(o.c.s, "error"); assert.equal(o.c.v, null);
    assert.throws(() => core.parseProfileOutput("nothing here", "Access is denied"), /Access is denied/);
    assert.throws(() => core.parseProfileOutput(`${core.PROFILE_OUTPUT_MARKER}{not json`), /could not be read/);
});

// ---- run the script (PowerShell on Windows only; read-only, so this is safe on a developer machine) -------------------
const fs = require("node:fs"), os = require("node:os");
const runPs = (text) => {
    const f = path.join(os.tmpdir(), `adg-profile-test-${process.pid}-${Math.random().toString(36).slice(2)}.ps1`);
    fs.writeFileSync(f, text);
    try { return spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-File", f], { encoding: "utf8", timeout: 120000 }); } finally { fs.unlinkSync(f); }
};
const ps = process.platform === "win32" ? spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", "$PSVersionTable.PSVersion.Major"], { encoding: "utf8" }) : null;
if (ps && ps.status === 0) {
    check("the script runs under PowerShell and reports every check, with rights-dependent ones as error rather than a crash", () => {
        const r = runPs(script);
        const obs = core.parseProfileOutput(r.stdout, r.stderr);
        assert.equal(Object.keys(obs).length, CIS_L1_CHECKS.length, `reported ${Object.keys(obs).length}: ${r.stderr.slice(0, 300)}`);
        // a value that exists on every Windows machine proves registry reading works
        const probe = core.buildProfileScript([chk({ id: "probe.ver", params: { path: "HKLM\\SOFTWARE\\Microsoft\\Windows NT\\CurrentVersion", name: "CurrentBuildNumber" }, expect: { op: "range", min: 1 } })]);
        const r2 = runPs(probe);
        const o2 = core.parseProfileOutput(r2.stdout, r2.stderr);
        assert.equal(o2["probe.ver"].s, "ok");
        assert.equal(core.evaluateCheck(chk({ id: "probe.ver", expect: { op: "range", min: 1 } }), o2["probe.ver"]).result, "pass");
    });
} else {
    console.log("skip running the script (no Windows PowerShell here)");
}

console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
