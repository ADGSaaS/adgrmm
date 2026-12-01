#!/usr/bin/env node
// {{agent.*}} in scripts, through every way a script is started, against a throwaway backend (outside production a run only queues a job):
//   the text queued for the device, around the variable and on every line; the cmd shell; saved scripts with parameters; scripts for both systems;
//   unsaved test runs; and a script that is only a variable, which is refused with a message that shows the fix.
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3951 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/script-variables-http.e2e.cjs
"use strict";
const { assert, call, runner, setup, uuid } = require("./groupc-helpers.cjs");

async function main() {
    const { q, org, made, staffUser, cleanup } = await setup();
    const { test, finish } = runner();
    const tag = `SV${Date.now()}`;
    const devices = [];
    const scripts = [];
    const u = await staffUser("sv", ["automation.run", "automation.read", "automation.write", "devices.read", "scripts.test"]);

    const cid = (await q(`INSERT INTO clients (organization_id, name) VALUES ($1,$2) RETURNING id`, [org, `${tag} Customer`])).rows[0].id;
    made.clients.push(cid);
    const site = (await q(`INSERT INTO sites (client_id, name) VALUES ($1,'HQ') RETURNING id`, [cid])).rows[0].id;
    const mk = async (host, alias, os) => {
        const id = (await q(`INSERT INTO devices (site_id, hostname, alias, operating_system, is_test_device) VALUES ($1,$2,$3,$4,true) RETURNING id`, [site, `${tag}-${host}`, alias, os === "windows" ? "Windows 11" : "Ubuntu 24.04"])).rows[0].id;
        const agentId = uuid();
        await q(`INSERT INTO agents (id, device_id, agent_uuid, version, last_check_in_at, facts) VALUES ($1,$2,$3,'1.3.40', now(), $4)`, [agentId, id, uuid(), JSON.stringify({ os })]);
        devices.push(id);
        return { id, agentId, host: `${tag}-${host}` };
    };
    const win = await mk("win", "Front Desk", "windows");
    const lin = await mk("lin", null, "linux");

    const post = (path, body) => call(path, { method: "POST", token: u.token, body });
    const lastJob = async (d) => (await q(`SELECT payload FROM jobs WHERE agent_id=$1 ORDER BY created_at DESC LIMIT 1`, [d.agentId])).rows[0]?.payload;
    const jobCount = async (d) => (await q(`SELECT count(*)::int AS n FROM jobs WHERE agent_id=$1`, [d.agentId])).rows[0].n;
    const mkScript = async (name, body, config) => {
        const id = (await q(`INSERT INTO automations (organization_id, name, type, script, configuration) VALUES ($1,$2,'script',$3,$4) RETURNING id`, [org, `${tag} ${name}`, body, JSON.stringify(config)])).rows[0].id;
        scripts.push(id);
        return id;
    };
    const run = (d, script, shell = "powershell") => post("/api/automation/runs", { deviceId: d.id, script, shell });

    // ------------------------------------------------------------------ text around the variable survives, on every line
    const cases = [
        ["Write-Host {{agent.hostname}}", (h) => `Write-Host ${h}`],
        ['Write-Output "Host: {{agent.hostname}}"', (h) => `Write-Output "Host: ${h}"`],
        ["$a = 1\r\nWrite-Host 'x'\r\nWrite-Host {{agent.hostname}}\r\nWrite-Host done", (h) => `$a = 1\r\nWrite-Host 'x'\r\nWrite-Host ${h}\r\nWrite-Host done`],
        ["Write-Host {{ Agent.HostName }} and {{AGENT.HOSTNAME}}", (h) => `Write-Host ${h} and ${h}`],
        ["# who am I\r\nWrite-Output {{agent.hostname}}", (h) => `# who am I\r\nWrite-Output ${h}`],
    ];
    for (const [body, want] of cases) {
        await test(`run dialog (PowerShell): ${JSON.stringify(body).slice(0, 60)} keeps all its text`, async () => {
            const r = await run(win, body);
            assert.equal(r.status, 202);
            const p = await lastJob(win);
            assert.equal(p.scriptText, want(win.host));
            assert.equal(p.env.ADG_AGENT_HOSTNAME, win.host);
        });
    }

    await test("the same text through the bulk run and the unsaved test run", async () => {
        const body = "$a = 1\nWrite-Host {{agent.hostname}}\nWrite-Host done";
        const want = `$a = 1\nWrite-Host ${win.host}\nWrite-Host done`;
        assert.equal((await post("/api/bulk/devices/run-script", { deviceIds: [win.id], script: body, shell: "powershell" })).status, 200);
        assert.equal((await lastJob(win)).scriptText, want);
        assert.equal((await post("/api/scripts/test-run", { deviceId: win.id, language: "powershell", platform: "windows", script: body })).status, 201);
        assert.equal((await lastJob(win)).scriptText, want);
    });

    await test("a device whose display name differs from its host name: agent.name is the alias, agent.hostname the host name", async () => {
        await run(win, "Write-Host {{agent.name}} {{agent.hostname}}");
        assert.equal((await lastJob(win)).scriptText, `Write-Host Front Desk ${win.host}`);
        await run(lin, "echo {{agent.name}}", "bash");
        assert.equal((await lastJob(lin)).scriptText, `echo ${lin.host}`);
    });

    // ------------------------------------------------------------------ the cmd shell fills the variables in too
    await test("run dialog (cmd): the variables are filled in inside the batch text", async () => {
        const r = await run(win, "echo Host: {{agent.hostname}}\r\necho done", "cmd");
        assert.equal(r.status, 202);
        const p = await lastJob(win);
        assert.match(p.scriptText, /ADG_BATCH_SCRIPT/);
        assert.equal(p.env.ADG_BATCH_SCRIPT, `echo Host: ${win.host}\r\necho done`);
        assert.equal(p.env.ADG_AGENT_HOSTNAME, win.host);
    });

    await test("run dialog (cmd): an unknown property stops the batch instead of running it", async () => {
        const r = await run(win, "echo {{agent.nope}}\r\ndel C:\\important", "cmd");
        assert.equal(r.status, 202);
        const p = await lastJob(win);
        assert.ok(!p.env.ADG_BATCH_SCRIPT.includes("important"), "the author's batch must not be sent");
        assert.match(p.env.ADG_BATCH_SCRIPT, /did not run this script/);
    });

    // ------------------------------------------------------------------ saved scripts
    await test("a saved script with parameters: the text keeps its lines, parameters travel as environment variables", async () => {
        const id = await mkScript("saved", "Write-Host start\nWrite-Host {{agent.hostname}} $env:ADG_MESSAGE", { language: "powershell", timeoutSec: 60, parameters: [{ name: "message", defaultValue: "hi" }], platform: "windows" });
        const r = await post(`/api/scripts/${id}/run`, { deviceIds: [win.id], parameters: { message: "m" } });
        assert.equal(r.status, 201);
        const p = await lastJob(win);
        assert.equal(p.scriptText, `Write-Host start\nWrite-Host ${win.host} $env:ADG_MESSAGE`);
        assert.equal(p.env.ADG_MESSAGE, "m");
        assert.deepEqual(p.args, []);
    });

    await test("a script for both systems fills in each part for its own system", async () => {
        const id = await mkScript("both", "Write-Host win {{agent.hostname}}", { language: "powershell", timeoutSec: 60, parameters: [], platform: "both", linuxScript: "echo lin {{agent.hostname}}" });
        assert.equal((await post(`/api/scripts/${id}/run`, { deviceIds: [win.id, lin.id] })).status, 201);
        assert.equal((await lastJob(win)).scriptText, `Write-Host win ${win.host}`);
        assert.equal((await lastJob(lin)).scriptText, `echo lin ${lin.host}`);
        assert.equal((await post("/api/scripts/test-run", { deviceId: lin.id, language: "powershell", platform: "both", script: "Write-Host W {{agent.hostname}}", linuxScript: "echo L {{agent.hostname}}" })).status, 201);
        assert.equal((await lastJob(lin)).scriptText, `echo L ${lin.host}`);
    });

    // ------------------------------------------------------------------ a script that is only a variable
    for (const [shell, body] of [["powershell", "{{agent.hostname}}"], ["powershell", "  {{ Agent.HostName }}\r\n"], ["powershell", "# the name\n{{agent.hostname}}"], ["cmd", "{{agent.hostname}}"]]) {
        await test(`run dialog (${shell}): ${JSON.stringify(body)} is refused with the fix, and nothing is queued`, async () => {
            const before = await jobCount(win);
            const r = await run(win, body, shell);
            assert.equal(r.status, 400);
            const msg = JSON.stringify(await r.json());
            assert.match(msg, /only a variable/);
            assert.match(msg, /Write-Output \\"\{\{agent\.hostname\}\}\\"/);
            assert.equal(await jobCount(win), before);
        });
    }

    await test("bulk run and unsaved test run refuse it too", async () => {
        const before = await jobCount(win);
        const b = await post("/api/bulk/devices/run-script", { deviceIds: [win.id], script: "{{agent.hostname}}", shell: "powershell" });
        // a batch reports per device; the job must not exist
        assert.ok(b.status === 400 || b.status === 200);
        const t = await post("/api/scripts/test-run", { deviceId: win.id, language: "powershell", platform: "windows", script: "{{agent.hostname}}" });
        assert.equal(t.status, 400);
        assert.equal(await jobCount(win), before);
    });

    await test("a script that is only a variable cannot be saved, and quoting it fixes it", async () => {
        const bad = await post("/api/scripts", { name: `${tag} bare`, language: "powershell", script: "{{agent.hostname}}", parameters: [] });
        assert.equal(bad.status, 400);
        assert.match(JSON.stringify(await bad.json()), /only a variable/);
        const good = await post("/api/scripts", { name: `${tag} quoted`, language: "powershell", script: 'Write-Output "{{agent.hostname}}"', parameters: [] });
        assert.equal(good.status, 201);
        scripts.push((await good.json()).id);
    });

    await q(`DELETE FROM script_runs WHERE device_id = ANY($1::uuid[])`, [devices]);
    await q(`DELETE FROM jobs WHERE agent_id IN (SELECT id FROM agents WHERE device_id = ANY($1::uuid[]))`, [devices]).catch(() => undefined);
    await q(`DELETE FROM automations WHERE name LIKE $1`, [`${tag}%`]).catch(() => undefined);
    await q(`DELETE FROM agents WHERE device_id = ANY($1::uuid[])`, [devices]).catch(() => undefined);
    await q(`DELETE FROM devices WHERE id = ANY($1::uuid[])`, [devices]).catch(() => undefined);
    await cleanup();
    finish();
}

main().catch((e) => { console.error(e); process.exit(1); });
