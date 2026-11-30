#!/usr/bin/env node
// Security baseline profiles through the real HTTP API, with a fake agent that answers the profile scan job: rights, choosing a profile
// globally and per customer, the device view for the default and for a profile, scanning and reading back, history, importing and
// removing custom profiles, hostile input, and the audit trail.
//
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3901 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/security-profiles-http.e2e.cjs
"use strict";
const path = require("node:path");
const { assert, call, runner, setup, uuid } = require("./groupc-helpers.cjs");
const core = require(path.join(__dirname, "..", "dist", "security", "profiles", "profile.core.js"));
const { CIS_L1_PROFILE } = require(path.join(__dirname, "..", "dist", "security", "profiles", "profile.cis-l1.js"));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
    const { q, org, made, staffUser, cleanup } = await setup();
    const { test, finish } = runner();
    const tag = `SP${Date.now()}`;
    await q(`DELETE FROM security_profile_assignments WHERE organization_id = $1`, [org]);

    const admin = await staffUser("sp-admin", ["settings.read", "settings.write", "devices.read", "devices.actions"]);
    const reader = await staffUser("sp-reader", ["devices.read"]);
    const nobody = await staffUser("sp-nobody", ["customers.read"]);

    const mkClient = async (n) => {
        const id = (await q(`INSERT INTO clients (organization_id, name) VALUES ($1,$2) RETURNING id`, [org, `${tag} ${n}`])).rows[0].id;
        made.clients.push(id);
        return { id, site: (await q(`INSERT INTO sites (client_id, name) VALUES ($1,$2) RETURNING id`, [id, `${n} HQ`])).rows[0].id };
    };
    const A = await mkClient("A");
    const B = await mkClient("B");
    const devs = [];
    const mkDev = async (site, host) => {
        const id = (await q(`INSERT INTO devices (site_id, hostname, operating_system) VALUES ($1,$2,'Windows 11 Pro') RETURNING id`, [site, `${tag}-${host}`])).rows[0].id;
        devs.push(id);
        await q(`INSERT INTO agents (id, device_id, agent_uuid, version, last_check_in_at, facts) VALUES ($1,$2,$3,'1.3.30', now(), $4)`, [uuid(), id, uuid(), JSON.stringify({ os: "windows" })]);
        return id;
    };
    const devA = await mkDev(A.site, "a");
    const devB = await mkDev(B.site, "b");

    // The fake agent: answers profile scan jobs with the values that meet each check's expectation, except the ones named in `breakIds`.
    let breakIds = new Set();
    const seen = [];
    const handled = new Set();
    const goodValue = (e) => (e.op === "eq" ? e.value : e.op === "in" ? e.value[0] : e.op === "range" ? (e.min ?? e.max) : "x");
    const answer = (profile) => {
        const obs = {};
        for (const c of profile.checks) obs[c.id] = breakIds.has(c.id) ? { s: "ok", v: "999999" } : { s: "ok", v: goodValue(c.expect) };
        return `junk line\n${core.PROFILE_OUTPUT_MARKER}${JSON.stringify(obs)}`;
    };
    let profileForAnswer = CIS_L1_PROFILE;
    const timer = setInterval(async () => {
        try {
            const rows = (await q(`SELECT j.id, j.payload FROM jobs j JOIN agents a ON a.id = j.agent_id WHERE j.status = 'queued' AND a.device_id = ANY($1::uuid[])`, [devs])).rows;
            for (const r of rows) {
                if (r.payload?.env?.ADG_TOOL !== "security.profile" || handled.has(r.id)) continue;
                handled.add(r.id);
                seen.push(r.payload);
                await q(`UPDATE jobs SET status='succeeded', finished_at=now() WHERE id=$1`, [r.id]);
                await q(`INSERT INTO job_results (job_id, exit_code, stdout, stderr) VALUES ($1,0,$2,'') ON CONFLICT (job_id) DO NOTHING`, [r.id, answer(profileForAnswer)]);
            }
        } catch { /* next tick */ }
    }, 150);

    const view = async (id, t = reader) => (await call(`/api/devices/${id}/security/profile`, { token: t.token })).json();
    const assign = (body, t = admin) => call("/api/security/profile-assignments", { method: "PUT", token: t.token, body });

    console.log("rights");
    await test("reading profiles needs devices.read; choosing, importing and removing need settings.write", async () => {
        assert.equal((await call("/api/security/profiles", { token: nobody.token })).status, 403);
        assert.equal((await call("/api/security/profiles", { token: reader.token })).status, 200);
        assert.ok([401, 403].includes((await call("/api/security/profiles")).status));
        assert.equal((await call("/api/security/profile-assignments", { token: reader.token })).status, 403);
        assert.equal((await assign({ scope: "global", profile: CIS_L1_PROFILE.key }, reader)).status, 403);
        assert.equal((await call("/api/security/profiles/import", { method: "POST", token: reader.token, body: {} })).status, 403);
        assert.equal((await call("/api/security/profiles/x", { method: "DELETE", token: reader.token })).status, 403);
        assert.equal((await call(`/api/devices/${devA}/security/profile/scan`, { method: "POST", token: reader.token, body: {} })).status, 403);
    });

    console.log("the list and the default");
    await test("the list has the default first, then the CIS-style profile with its honest notice", async () => {
        const l = await (await call("/api/security/profiles", { token: reader.token })).json();
        assert.equal(l.items[0].key, "msp-hygiene"); assert.equal(l.items[0].default, true);
        const cis = l.items.find((i) => i.key === CIS_L1_PROFILE.key);
        assert.ok(cis.checks >= 60); assert.match(cis.notice, /not a certified CIS Benchmark/i);
        const d = await (await call(`/api/security/profiles/${CIS_L1_PROFILE.key}`, { token: reader.token })).json();
        assert.ok(d.checks.every((c) => c.remediation && c.expected));
        assert.equal((await call("/api/security/profiles/nope", { token: reader.token })).status, 404);
    });
    await test("with nothing chosen, a device is on the default baseline and a profile scan is refused", async () => {
        const v = await view(devA);
        assert.equal(v.state, "default"); assert.equal(v.profile.key, "msp-hygiene"); assert.equal(v.profile.source, "default");
        const r = await call(`/api/devices/${devA}/security/profile/scan`, { method: "POST", token: admin.token, body: {} });
        assert.equal(r.status, 400);
    });

    console.log("choosing a profile");
    await test("an unknown profile or customer is refused", async () => {
        assert.equal((await assign({ scope: "global", profile: "nope" })).status, 404);
        assert.equal((await assign({ scope: "customer", customerId: uuid(), profile: CIS_L1_PROFILE.key })).status, 404);
        assert.equal((await assign({ scope: "bogus", profile: null })).status, 400);
    });
    await test("global choice applies to every device, with its source shown", async () => {
        assert.equal((await assign({ scope: "global", profile: CIS_L1_PROFILE.key })).status, 200);
        const v = await view(devA);
        assert.equal(v.profile.key, CIS_L1_PROFILE.key); assert.equal(v.profile.source, "global"); assert.equal(v.state, "not_scanned");
        assert.match(v.profile.notice, /CIS/);
    });
    await test("a customer's own choice wins, and clearing it falls back to the global one", async () => {
        assert.equal((await assign({ scope: "customer", customerId: B.id, profile: "msp-hygiene" })).status, 200);
        let v = await view(devB);
        assert.equal(v.profile.key, "msp-hygiene"); assert.equal(v.profile.source, "customer"); assert.equal(v.state, "default");
        assert.equal((await view(devA)).profile.key, CIS_L1_PROFILE.key, "the other customer is unaffected");
        assert.equal((await assign({ scope: "customer", customerId: B.id, profile: null })).status, 200);
        v = await view(devB);
        assert.equal(v.profile.key, CIS_L1_PROFILE.key); assert.equal(v.profile.source, "global");
        const a = await (await call("/api/security/profile-assignments", { token: admin.token })).json();
        assert.equal(a.global, CIS_L1_PROFILE.key); assert.ok(a.customers.some((c) => c.id === B.id && c.profile === null));
    });

    console.log("scanning");
    await test("a scan is queued as a read-only script, answered, scored and kept with its history", async () => {
        breakIds = new Set(["uac.enabled", "fw.public-on"]);
        const r = await call(`/api/devices/${devA}/security/profile/scan`, { method: "POST", token: admin.token, body: {} });
        assert.equal(r.status, 200, await r.clone().text());
        assert.equal((await r.json()).pending, false);
        assert.equal(seen.length, 1);
        const script = seen[0].scriptText;
        assert.ok(!/Set-ItemProperty|Stop-Service|Disable-/i.test(script));
        assert.equal(seen[0].language, "powershell");
        const v = await view(devA);
        assert.equal(v.state, "scanned");
        assert.equal(v.scan.counts.fail, 2);
        const failing = v.scan.checks.filter((c) => c.result === "fail").map((c) => c.id).sort();
        assert.deepEqual(failing, ["fw.public-on", "uac.enabled"]);
        assert.ok(v.scan.score > 80 && v.scan.score < 100, String(v.scan.score));
        assert.equal(v.scan.checks[0].result, "fail", "failures come first");
        assert.ok(v.scan.checks[0].remediation);
        assert.equal(v.history.length, 1); assert.equal(v.history[0].version, CIS_L1_PROFILE.version);
    });
    await test("a second scan adds to the history, comparable within the profile", async () => {
        breakIds = new Set();
        await call(`/api/devices/${devA}/security/profile/scan`, { method: "POST", token: admin.token, body: {} });
        const v = await view(devA);
        assert.equal(v.scan.score, 100); assert.equal(v.history.length, 2);
        assert.ok(v.history[0].score > v.history[1].score);
    });
    await test("the default baseline's own scan data is untouched by any of this", async () => {
        const n = (await q(`SELECT count(*)::int AS n FROM device_security_scans WHERE device_id = $1`, [devA])).rows[0].n;
        assert.equal(n, 0);
    });

    console.log("custom profiles");
    const custom = (over = {}) => ({
        key: `acme-${tag.toLowerCase()}`, name: "Acme minimum", description: "Our own", version: 1,
        checks: [{ id: "a.uac", title: "UAC is on", description: "d", category: "UAC", severity: "high", type: "registry", params: { path: "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System", name: "EnableLUA" }, expect: { op: "eq", value: 1 }, remediation: "Turn UAC on." }],
        ...over,
    });
    await test("an import is validated, with the problems named", async () => {
        const r = await call("/api/security/profiles/import", { method: "POST", token: admin.token, body: custom({ checks: [{ id: "x", type: "command", params: { id: "calc.exe" } }] }) });
        assert.equal(r.status, 400);
        const b = await r.json();
        assert.ok(b.problems.some((p) => /command text/.test(p)), JSON.stringify(b));
        assert.equal((await call("/api/security/profiles/import", { method: "POST", token: admin.token, body: custom({ key: "msp-hygiene" }) })).status, 400);
        assert.equal((await call("/api/security/profiles/import", { method: "POST", token: admin.token, body: custom({ key: CIS_L1_PROFILE.key }) })).status, 400);
    });
    await test("a good profile imports, shows in the list, can be chosen and used, and a replay needs a higher version", async () => {
        const p = custom();
        const r = await call("/api/security/profiles/import", { method: "POST", token: admin.token, body: { ...p, extra: "ignored" } });
        assert.equal(r.status, 200, await r.clone().text());
        assert.equal((await call("/api/security/profiles/import", { method: "POST", token: admin.token, body: p })).status, 409);
        assert.equal((await call("/api/security/profiles/import", { method: "POST", token: admin.token, body: custom({ version: 2 }) })).status, 200);
        const l = await (await call("/api/security/profiles", { token: reader.token })).json();
        assert.ok(l.items.some((i) => i.key === p.key && i.custom && i.version === 2));
        assert.equal((await assign({ scope: "customer", customerId: A.id, profile: p.key })).status, 200);
        profileForAnswer = { checks: custom().checks };
        const v0 = await view(devA);
        assert.equal(v0.profile.key, p.key); assert.equal(v0.profile.source, "customer");
        const r2 = await call(`/api/devices/${devA}/security/profile/scan`, { method: "POST", token: admin.token, body: {} });
        assert.equal(r2.status, 200);
        const v = await view(devA);
        assert.equal(v.scan.score, 100); assert.equal(v.history.length, 1, "history is per profile");
    });
    await test("removing a custom profile also clears the choices that used it; built-ins cannot be removed", async () => {
        const key = custom().key;
        assert.equal((await call(`/api/security/profiles/${key}`, { method: "DELETE", token: admin.token })).status, 200);
        assert.equal((await view(devA)).profile.key, CIS_L1_PROFILE.key, "the customer is back on the global profile");
        assert.equal((await call(`/api/security/profiles/${key}`, { method: "DELETE", token: admin.token })).status, 404);
        assert.equal((await call("/api/security/profiles/msp-hygiene", { method: "DELETE", token: admin.token })).status, 400);
        assert.equal((await call(`/api/security/profiles/${CIS_L1_PROFILE.key}`, { method: "DELETE", token: admin.token })).status, 400);
    });

    console.log("audit");
    await test("choosing, importing, removing and scanning are in the audit trail", async () => {
        for (const a of ["security.profile.assign", "security.profile.import", "security.profile.delete", "device.security.profile_scan"]) {
            const n = (await q(`SELECT count(*)::int AS n FROM audit_events WHERE action = $1`, [a])).rows[0].n;
            assert.ok(n >= 1, a);
        }
        const rows = (await q(`SELECT details::text AS d FROM audit_events WHERE action = 'device.security.profile_scan'`)).rows;
        assert.ok(rows.every((r) => !/EnableLUA|ProtectionStatus/.test(r.d)), "no scan data in the audit trail");
    });

    clearInterval(timer);
    await q(`DELETE FROM security_profile_assignments WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM security_profiles WHERE organization_id = $1`, [org]);
    await q(`DELETE FROM device_profile_scans WHERE device_id = ANY($1::uuid[])`, [devs]);
    await q(`DELETE FROM device_profile_scan_history WHERE device_id = ANY($1::uuid[])`, [devs]);
    await q(`DELETE FROM devices WHERE id = ANY($1::uuid[])`, [devs]);
    await cleanup();
    finish();
}

main().catch((e) => { console.error(e); process.exit(1); });
