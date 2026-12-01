#!/usr/bin/env node
// "Preview for a device" and the variables list of the script editor, through the real HTTP API:
//   POST /api/scripts/preview  the script as one device would be sent it ({{agent.*}} and {{customer.*}} filled in by the same function a real run uses)
//   GET  /api/scripts/variables  what the variables panel lists
//   GET  /api/scripts/history  the hint on a run that failed because a filled-in value was run as a command
// Read-only: no job and no run is created by a preview, it needs the right to see scripts, and the device must be one the person may see.
// Run against a throwaway backend and database only:
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3951 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/script-preview-http.e2e.cjs
"use strict";
const { assert, call, runner, setup, uuid } = require("./groupc-helpers.cjs");

async function main() {
    const { q, org, made, staffUser, cleanup } = await setup();
    const { test, finish } = runner();
    const tag = `SP${Date.now()}`;
    const madeDevices = [];
    const fieldKeys = [];

    const viewer = await staffUser("sp-viewer", ["automation.read", "devices.read"]);
    const noRead = await staffUser("sp-noread", ["devices.read"]);
    const limited = await staffUser("sp-limited", ["automation.read", "devices.read"]);

    const mkClient = async (n, fields = {}) => {
        const id = (await q(`INSERT INTO clients (organization_id, name, custom_fields) VALUES ($1,$2,$3) RETURNING id`, [org, `${tag} ${n}`, JSON.stringify(fields)])).rows[0].id;
        made.clients.push(id);
        const site = (await q(`INSERT INTO sites (client_id, name) VALUES ($1,$2) RETURNING id`, [id, `${n} HQ`])).rows[0].id;
        return { id, site };
    };
    const field = async (key, label, type = "text") => {
        await q(`INSERT INTO custom_field_defs (organization_id, entity, key, label, type) VALUES ($1,'customer',$2,$3,$4) ON CONFLICT DO NOTHING`, [org, key, label, type]);
        fieldKeys.push(key);
    };
    const mkDevice = async (site, host, { os = "windows", agent = true, alias = null } = {}) => {
        const id = (await q(`INSERT INTO devices (site_id, hostname, alias, operating_system) VALUES ($1,$2,$3,$4) RETURNING id`, [site, `${tag}-${host}`, alias, os === "windows" ? "Windows 11" : "Ubuntu 24.04"])).rows[0].id;
        madeDevices.push(id);
        let agentId = null;
        if (agent) {
            agentId = uuid();
            await q(`INSERT INTO agents (id, device_id, agent_uuid, version, last_check_in_at, facts) VALUES ($1,$2,$3,'1.3.40', now(), $4)`, [agentId, id, uuid(), JSON.stringify({ os })]);
        }
        return { id, agentId, host: `${tag}-${host}` };
    };

    await field(`am_${tag.toLowerCase()}`, "Account manager");
    await field(`risky_${tag.toLowerCase()}`, "Risky");
    await field(`empty_${tag.toLowerCase()}`, "Empty");
    const amKey = `am_${tag.toLowerCase()}`;
    const riskyKey = `risky_${tag.toLowerCase()}`;
    const emptyKey = `empty_${tag.toLowerCase()}`;

    const A = await mkClient("Alpha", { [amKey]: "Dana", [riskyKey]: "a;b" });
    const B = await mkClient("Bravo");
    await q(`INSERT INTO user_client_access (user_id, client_id) VALUES ($1,$2)`, [limited.id, A.id]);

    const win = await mkDevice(A.site, "win");
    const lnx = await mkDevice(A.site, "lnx", { os: "linux" });
    const odd = await mkDevice(A.site, "odd", { alias: "x$(rm)" });
    const noAgent = await mkDevice(A.site, "noagent", { agent: false });
    const other = await mkDevice(B.site, "other");

    const preview = (t, body) => call("/api/scripts/preview", { method: "POST", token: t?.token, body });
    const ps = (deviceId, script, extra = {}) => ({ deviceId, language: "powershell", platform: "windows", script, ...extra });
    const counts = async () => ({
        jobs: Number((await q(`SELECT count(*) FROM jobs`)).rows[0].count),
        runs: Number((await q(`SELECT count(*) FROM script_runs`)).rows[0].count),
    });

    console.log("preview");
    await test("it needs the right to see scripts, and a sign-in", async () => {
        assert.equal((await preview(noRead, ps(win.id, "Get-Date"))).status, 403);
        assert.equal((await preview(null, ps(win.id, "Get-Date"))).status, 401);
        assert.equal((await preview(viewer, ps(win.id, "Get-Date"))).status, 200);
    });

    await test("a variable is filled in exactly as a real run would, and the quoted form keeps it a string", async () => {
        const r = await (await preview(viewer, ps(win.id, `Write-Output "{{agent.hostname}}"\n{{ agent.customer }}`))).json();
        assert.equal(r.applies, true);
        assert.equal(r.used, true);
        assert.equal(r.ok, true);
        assert.equal(r.language, "powershell");
        assert.equal(r.scriptText, `Write-Output "${win.host}"\n${tag} Alpha`);
        assert.ok(r.envNames.includes("ADG_AGENT_HOSTNAME"));
    });

    await test("the tester's case: a script that is only the variable becomes the bare word", async () => {
        const r = await (await preview(viewer, ps(win.id, "{{agent.hostname}}"))).json();
        assert.equal(r.ok, true);
        assert.equal(r.scriptText, win.host);
    });

    await test("a script with no variables is shown unchanged and says so", async () => {
        const r = await (await preview(viewer, ps(win.id, "Get-Date"))).json();
        assert.equal(r.used, false);
        assert.equal(r.ok, true);
        assert.equal(r.scriptText, "Get-Date");
        assert.deepEqual(r.problems, []);
    });

    await test("no job and no run is created by any preview", async () => {
        const before = await counts();
        await preview(viewer, ps(win.id, "{{agent.hostname}}"));
        await preview(viewer, ps(win.id, "{{agent.nope}}"));
        await preview(viewer, ps(odd.id, "echo {{agent.name}}"));
        const after = await counts();
        assert.deepEqual(after, before);
    });

    await test("an unknown property gives the clear error a run would give, and the stop script", async () => {
        const r = await (await preview(viewer, ps(win.id, "Write-Output {{agent.nope}}"))).json();
        assert.equal(r.ok, false);
        assert.match(r.problems[0], /agent\.nope.*not a property ADG RMM knows/);
        assert.match(r.scriptText, /ADG RMM did not run this script/);
        assert.ok(!r.scriptText.includes("Write-Output"), "nothing the author wrote is in what would be sent");
    });

    await test("a value that is not safe to put into text points at the environment variable", async () => {
        const r = await (await preview(viewer, ps(odd.id, "echo {{agent.name}}"))).json();
        assert.equal(r.ok, false);
        assert.match(r.problems[0], /not safe to put into script text/);
        assert.match(r.problems[0], /ADG_AGENT_NAME/);
        assert.ok(!r.scriptText.includes("rm"), "the unsafe value itself is not echoed");
    });

    await test("a property the device has no value for is a problem too", async () => {
        const r = await (await preview(viewer, ps(win.id, "echo {{agent.user}}"))).json();
        assert.equal(r.ok, false);
        assert.match(r.problems[0], /agent\.user.*no value/);
    });

    await test("customer fields are filled in, and a missing or unsafe one is explained", async () => {
        const good = await (await preview(viewer, ps(win.id, `Write-Output "{{customer.${amKey}}}"`))).json();
        assert.equal(good.ok, true);
        assert.equal(good.scriptText, `Write-Output "Dana"`);
        assert.ok(good.envNames.includes(`ADG_CUSTOMER_${amKey.toUpperCase()}`));
        const unsafe = await (await preview(viewer, ps(win.id, `echo {{customer.${riskyKey}}}`))).json();
        assert.equal(unsafe.ok, false);
        assert.match(unsafe.problems[0], new RegExp(`ADG_CUSTOMER_${riskyKey.toUpperCase()}`));
        const empty = await (await preview(viewer, ps(win.id, `echo {{customer.${emptyKey}}}`))).json();
        assert.equal(empty.ok, false);
        assert.match(empty.problems[0], /has no value for this device's customer/);
        const unknown = await (await preview(viewer, ps(win.id, "echo {{customer.no_such_field}}"))).json();
        assert.equal(unknown.ok, false);
        assert.match(unknown.problems[0], /is not a custom field/);
    });

    await test("for a script on several systems, the part for that device's system is previewed", async () => {
        const body = (deviceId) => ({ deviceId, language: "powershell", platform: "both", script: "Write-Output {{agent.os}}", linuxScript: `echo "{{agent.hostname}}"` });
        const onWin = await (await preview(viewer, body(win.id))).json();
        assert.equal(onWin.language, "powershell");
        assert.equal(onWin.scriptText, "Write-Output windows");
        const onLinux = await (await preview(viewer, body(lnx.id))).json();
        assert.equal(onLinux.language, "bash");
        assert.equal(onLinux.scriptText, `echo "${lnx.host}"`);
    });

    await test("a script that does not fit the device, or a device with no agent, says why and shows nothing", async () => {
        const wrong = await (await preview(viewer, { deviceId: lnx.id, language: "powershell", platform: "windows", script: "Get-Date" })).json();
        assert.equal(wrong.applies, false);
        assert.match(wrong.reason, /does not run on/);
        const none = await (await preview(viewer, ps(noAgent.id, "Get-Date"))).json();
        assert.equal(none.applies, false);
        assert.match(none.reason, /no agent/);
    });

    await test("a person who may only see one customer cannot preview on another customer's device", async () => {
        assert.equal((await preview(limited, ps(win.id, "{{agent.hostname}}"))).status, 200);
        assert.equal((await preview(limited, ps(other.id, "{{agent.hostname}}"))).status, 404);
    });

    await test("bad input is refused: unknown fields, a bad id, an empty script, an unknown language", async () => {
        assert.equal((await preview(viewer, { ...ps(win.id, "x"), extra: 1 })).status, 400);
        assert.equal((await preview(viewer, ps("nope", "x"))).status, 400);
        assert.equal((await preview(viewer, ps(win.id, "   "))).status, 400);
        assert.equal((await preview(viewer, { ...ps(win.id, "x"), language: "cmd" })).status, 400);
        assert.equal((await preview(viewer, ps(uuid(), "x"))).status, 404);
    });

    console.log("variables");
    await test("the list holds every agent property with what it is, and the customer's custom fields", async () => {
        const r = await (await call("/api/scripts/variables", { token: viewer.token })).json();
        const host = r.agent.find((v) => v.name === "hostname");
        assert.deepEqual(host, { name: "hostname", token: "{{agent.hostname}}", env: "ADG_AGENT_HOSTNAME", description: "The device's host name" });
        assert.ok(r.agent.length >= 14);
        const am = r.customer.find((v) => v.key === amKey);
        assert.equal(am.token, `{{customer.${amKey}}}`);
        assert.equal(am.env, `ADG_CUSTOMER_${amKey.toUpperCase()}`);
        assert.equal(am.label, "Account manager");
        assert.equal((await call("/api/scripts/variables", { token: noRead.token })).status, 403);
    });

    console.log("history hint");
    await test("a failed run whose error names the filled-in value gets a hint; other failures do not", async () => {
        const mkRun = async (scriptText, stderr, env) => {
            const jobId = uuid();
            await q(`INSERT INTO jobs (id, agent_id, type, payload, status, finished_at) VALUES ($1,$2,'RUN_SCRIPT',$3,'failed', now())`, [jobId, win.agentId, JSON.stringify({ language: "powershell", scriptText, env })]);
            await q(`INSERT INTO job_results (job_id, exit_code, stdout, stderr) VALUES ($1,1,'',$2)`, [jobId, stderr]);
            return (await q(`INSERT INTO script_runs (script_name, job_id, device_id) VALUES ('hint test',$1,$2) RETURNING id`, [jobId, win.id])).rows[0].id;
        };
        const err = (w) => `${w} : The term '${w}' is not recognized as the name of a cmdlet, function, script file, or operable program.`;
        const hinted = await mkRun(win.host, err(win.host), { ADG_AGENT_HOSTNAME: win.host });
        const plain = await mkRun("Get-Nothing", err("Get-Nothing"), { ADG_AGENT_HOSTNAME: win.host });
        const hist = await (await call(`/api/scripts/history?deviceId=${win.id}&limit=50`, { token: viewer.token })).json();
        const a = hist.items.find((i) => i.id === hinted);
        const b = hist.items.find((i) => i.id === plain);
        assert.match(a.hint, /Write-Output/);
        assert.match(a.hint, /ADG_AGENT_HOSTNAME/);
        assert.equal(b.hint, null);
    });

    // ------------------------------------------------------------------ clean up
    await q(`DELETE FROM script_runs WHERE device_id = ANY($1::uuid[])`, [madeDevices]);
    await q(`DELETE FROM jobs WHERE agent_id IN (SELECT id FROM agents WHERE device_id = ANY($1::uuid[]))`, [madeDevices]);
    await q(`DELETE FROM user_client_access WHERE user_id = ANY($1::uuid[])`, [made.users]);
    await q(`DELETE FROM devices WHERE id = ANY($1::uuid[])`, [madeDevices]);
    await q(`DELETE FROM sites WHERE client_id = ANY($1::uuid[])`, [made.clients]);
    await q(`DELETE FROM custom_field_defs WHERE organization_id = $1 AND key = ANY($2::text[])`, [org, fieldKeys]);
    await cleanup().catch((e) => console.log("cleanup:", e.message));
    finish();
}

main().catch((e) => { console.error(e); process.exit(1); });
