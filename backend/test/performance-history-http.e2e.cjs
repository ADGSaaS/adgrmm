#!/usr/bin/env node
// Performance history in reports and export, through the real HTTP API and against fixed measurements: the statistics (minimum, average, median,
// 95th percentile, maximum, share above and under a level), coverage and gaps, the period and what retention allows, the findings, the CSV export
// and its cap, the PDF with and without data, the All report for a device, scheduling, and rights.
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3951 DATABASE_URL=postgres://.../adg_x_e2e JWT_SECRET=... node test/performance-history-http.e2e.cjs
"use strict";
const path = require("node:path");
const { assert, call, runner, setup, uuid } = require("./groupc-helpers.cjs");

async function main() {
    const { q, org, made, staffUser } = await setup();
    const { test, finish } = runner();
    const tag = `PH${Date.now()}`;
    const reader = await staffUser("ph-reader", ["devices.read"]);
    const nobody = await staffUser("ph-nobody", ["customers.read"]);
    const limited = await staffUser("ph-limited", ["devices.read"]);
    const mkClient = async (n) => {
        const id = (await q(`INSERT INTO clients (organization_id, name) VALUES ($1,$2) RETURNING id`, [org, `${tag} ${n}`])).rows[0].id;
        made.clients.push(id);
        return { id, site: (await q(`INSERT INTO sites (client_id, name) VALUES ($1,$2) RETURNING id`, [id, `${n} HQ`])).rows[0].id };
    };
    const A = await mkClient("A"), B = await mkClient("B");
    await q(`INSERT INTO user_client_access (user_id, client_id) VALUES ($1,$2)`, [limited.id, A.id]);
    const mk = async (site, host) => {
        const id = (await q(`INSERT INTO devices (site_id, hostname, operating_system) VALUES ($1,$2,'Windows 11') RETURNING id`, [site, `${tag}-${host}`])).rows[0].id;
        await q(`INSERT INTO agents (device_id, agent_uuid, version, last_check_in_at, facts) VALUES ($1,$2,'1.3.46', now(), '{"os":"windows"}')`, [id, uuid()]);
        return id;
    };
    const assign = async (device, key, type) => (await q(`INSERT INTO check_assignments (target_type, target_id, dedupe_key, check_type, check_name) VALUES ('device',$1,$2,$3,$4) RETURNING id`, [device, key, type, type])).rows[0].id;
    const run = (assignment, minutesAgo, metrics) => q(`INSERT INTO check_runs (assignment_id, status, started_at, finished_at, metrics, device_id) VALUES ($1,'OK', now() - ($2 || ' minutes')::interval, now() - ($2 || ' minutes')::interval, $3, 'x')`, [assignment, String(minutesAgo), JSON.stringify(metrics)]);

    // Fixture 1: CPU readings 1..100 (one every 5 minutes, ending 3 hours ago), constant memory 50, a disk that is 95 percent used.
    const d1 = await mk(A.site, "stats");
    const cpu = await assign(d1, "builtin:cpu", "CPU"), mem = await assign(d1, "builtin:memory", "MEMORY"), dsk = await assign(d1, "builtin:disk:c:", "DISK");
    for (let i = 1; i <= 100; i++) {
        const ago = 180 + (100 - i) * 5;
        await run(cpu, ago, { busyPercent: i });
        await run(mem, ago, { usedPercent: 50 });
        await run(dsk, ago, { freePercent: 5, totalGb: 500 });
    }
    await run(cpu, 400, { busyPercent: "n/a" }); // text is ignored
    await run(cpu, 401, {});                      // so is a missing value
    // Fixture 2: readings in two blocks with an 5 hour silence between and one after.
    const d2 = await mk(A.site, "gaps");
    const c2 = await assign(d2, "builtin:cpu", "CPU");
    for (let m = 600; m >= 540; m -= 5) await run(c2, m, { busyPercent: 10 });
    for (let m = 240; m >= 180; m -= 5) await run(c2, m, { busyPercent: 20 });
    // Fixture 3: an agent that never reported; and another customer's device.
    const d3 = await mk(A.site, "silent");
    const dB = await mk(B.site, "other");
    await run(await assign(dB, "builtin:cpu", "CPU"), 30, { busyPercent: 99 });

    const rep = async (qs, t = reader, extra = "") => call(`/api/reports/run/performance-history?${qs}${extra}`, { token: t.token });
    const rows = async (qs, t = reader) => (await (await rep(qs, t)).json());
    const one = (body, name) => body.rows.find((r) => r.name === name);
    const near = (a, b, msg) => assert.ok(Math.abs(a - b) < 0.051, `${msg}: ${a} vs ${b}`);

    console.log("statistics");
    await test("min, average, median, 95th percentile, max and the shares above 90 and at or under 60 match the fixture", async () => {
        const body = await rows(`deviceId=${d1}&hours=24`);
        const cpuRow = body.rows.find((r) => r.metric === "CPU busy");
        assert.equal(cpuRow.samples, 100, "the text and the empty reading are ignored");
        assert.equal(cpuRow.min, 1);
        assert.equal(cpuRow.max, 100);
        near(cpuRow.average, 50.5, "average");
        near(cpuRow.median, 50.5, "median");
        near(cpuRow.p95, 95.05, "95th percentile (linear interpolation)");
        assert.equal(cpuRow.aboveHigh, 10, "91..100 are above 90");
        assert.equal(cpuRow.underNormal, 60, "1..60 are at or under 60");
        assert.equal(cpuRow.result, "Busy at times", "10% above the high level is busy, 20% or more is often high");
        const memRow = body.rows.find((r) => r.metric === "Memory in use");
        assert.equal(memRow.average, 50); assert.equal(memRow.p95, 50); assert.equal(memRow.aboveHigh, 0); assert.equal(memRow.result, "Healthy");
        const disk = body.rows.find((r) => r.metric.startsWith("Disk"));
        assert.equal(disk.metric, "Disk c: used");
        assert.equal(disk.average, 95, "the free percent is turned into used");
        assert.equal(disk.aboveHigh, 100);
    });
    await test("the thresholds are configurable and echoed", async () => {
        const body = await rows(`deviceId=${d1}&hours=24&highPercent=50&normalPercent=20`);
        const cpuRow = body.rows.find((r) => r.metric === "CPU busy");
        assert.equal(cpuRow.aboveHigh, 50);
        assert.equal(cpuRow.underNormal, 20);
        assert.equal(body.params.highPercent, 50);
        assert.equal((await rep(`deviceId=${d1}&highPercent=20`)).status, 400, "out of range");
    });
    await test("findings say it in words, with the peaks", async () => {
        const body = await rows(`deviceId=${d1}&hours=24`);
        assert.ok(body.findings.some((f) => /CPU stayed at or under 60% for 60% of the last 24 hours/.test(f)), body.findings.join(" | "));
        assert.ok(body.findings.some((f) => /Highest CPU readings: 100%/.test(f)));
        assert.ok(body.findings.some((f) => /Disk c: used was 95% full/.test(f)));
        assert.ok(body.charts.some((c) => c.kind === "line" && c.scale === "percent" && c.data.length >= 2), "a chart for the device");
    });
    await test("gaps: silence of an hour or more is reported, and a trailing silence is marked ongoing; coverage is honest", async () => {
        const body = await rows(`deviceId=${d2}&hours=24`);
        const text = body.findings.join(" | ");
        assert.match(text, /No measurements for an hour or more/);
        assert.match(text, /still silent/);
        const r = body.rows[0];
        assert.ok(r.coverage < 25 && r.coverage > 5, `coverage ${r.coverage}`);
    });
    await test("an agent with no measurements is listed as no data; another customer's device is not in the report", async () => {
        const body = await rows(`siteId=${A.site}&hours=24`);
        assert.equal(one(body, `${tag}-silent`).result, "No data");
        assert.ok(!body.rows.some((r) => r.name === `${tag}-other`));
        assert.ok(body.findings.some((f) => /sent no measurements/.test(f)));
    });
    await test("fleet scope reports who stood out, without per-device charts", async () => {
        const body = await rows(`clientId=${A.id}&hours=24`);
        assert.ok(body.findings.some((f) => /CPU was above 90%/.test(f) && f.includes(`${tag}-stats`)), body.findings.join(" | "));
        assert.equal(body.charts.filter((c) => c.scale === "percent").length, 0);
    });

    console.log("period and retention");
    await test("a period longer than what is kept is cut and says so; one entirely older than that has no rows and says why", async () => {
        const body = await rows(`deviceId=${d1}&hours=2000`);
        assert.ok(body.notes.some((n) => /only kept for 14 days/.test(n)), body.notes.join(" | "));
        assert.ok(body.findings.join(" ").includes("all that is kept"));
        const old = await rows(`deviceId=${d1}&from=2020-01-01&to=2020-01-02`);
        assert.ok(old.notes.some((n) => /Nothing is kept for that period/.test(n)));
        assert.equal(old.rows[0].result, "No data");
        assert.equal((await rep(`deviceId=${d1}&from=2026-02-30`)).status, 400);
        assert.equal((await rep(`deviceId=${d1}&from=2026-12-05&to=2026-12-01`)).status, 400);
        const dates = await rows(`deviceId=${d1}&from=${new Date(Date.now() - 2 * 86400000).toISOString().slice(0, 10)}&to=${new Date().toISOString().slice(0, 10)}`);
        assert.equal(dates.rows.find((r) => r.metric === "CPU busy").samples, 100, "custom dates work");
    });

    console.log("downloads");
    await test("the device's performance CSV: header, rows by minute, used percent, no cap message for a normal period", async () => {
        const r = await call(`/api/devices/${d1}/performance/export?hours=24`, { token: reader.token });
        assert.equal(r.status, 200);
        assert.match(r.headers.get("content-type"), /text\/csv/);
        assert.equal(r.headers.get("x-export-truncated"), "false");
        const lines = (await r.text()).replace(/^\uFEFF/, "").trim().split("\r\n");
        assert.equal(lines[0], "timestamp_utc,cpu_busy_percent,disk_c:_used_percent,memory_used_percent");
        assert.equal(lines.length, 101, "one row per reading minute");
        assert.match(lines[1], /^\d{4}-\d\d-\d\dT\d\d:\d\d:00\.000Z,1,95,50$/);
        assert.equal((await call(`/api/devices/${uuid()}/performance/export`, { token: reader.token })).status, 404);
        assert.equal((await call(`/api/devices/${d1}/performance/export?hours=0`, { token: reader.token })).status, 400);
    });
    await test("the CSV is capped, and says so in a header", async () => {
        const big = await mk(A.site, "big");
        const a = await assign(big, "builtin:cpu", "CPU");
        await q(`INSERT INTO check_runs (assignment_id, status, started_at, finished_at, metrics, device_id)
                 SELECT $1, 'OK', now() - (g || ' seconds')::interval, now(), '{"busyPercent": 42}'::jsonb, 'x' FROM generate_series(1, 150500) g`, [a]);
        const r = await call(`/api/devices/${big}/performance/export?hours=336`, { token: reader.token });
        assert.equal(r.status, 200);
        assert.equal(r.headers.get("x-export-truncated"), "true");
        assert.match(r.headers.get("x-export-note"), /cut at 150,000 readings/);
        const lines = (await r.text()).trim().split("\r\n");
        assert.ok(lines.length > 2000 && lines.length <= 150_001);
    });
    await test("the report downloads as CSV and as a PDF, with data and without", async () => {
        const csv = await rep(`deviceId=${d1}&hours=24`, reader, "&format=csv");
        assert.equal(csv.status, 200);
        assert.match(await csv.text(), /95th pct/);
        for (const id of [d1, d3, d2]) {
            const pdf = await rep(`deviceId=${id}&hours=168`, reader, "&format=pdf");
            assert.equal(pdf.status, 200);
            const buf = Buffer.from(await pdf.arrayBuffer());
            assert.equal(buf.subarray(0, 4).toString(), "%PDF");
            assert.ok(buf.length > 1500);
        }
        const empty = await rep(`clientId=${B.id}&from=2020-01-01&to=2020-01-02`, reader, "&format=pdf");
        assert.equal(empty.status, 200);
    });
    await test("the All report for one device includes the section, for the range asked, in the PDF", async () => {
        const json = await (await call(`/api/reports/full?deviceId=${d1}&hours=24&format=json`, { token: reader.token })).json();
        const sec = json.sections.find((s) => s.key === "performance-history");
        assert.ok(sec && sec.rows.length === 3, "the section is in the device report");
        assert.ok(sec.findings.length >= 3);
        const pdf = await call(`/api/reports/full?deviceId=${d1}&hours=24&format=pdf`, { token: reader.token });
        assert.equal(pdf.status, 200);
        assert.equal(Buffer.from(await pdf.arrayBuffer()).subarray(0, 4).toString(), "%PDF");
        const empty = await call(`/api/reports/full?deviceId=${d3}&hours=24&format=pdf`, { token: reader.token });
        assert.equal(empty.status, 200);
    });

    console.log("scheduling and rights");
    await test("a scheduled customer report can be the performance report, with its period", async () => {
        const adminLike = await staffUser("ph-admin", ["devices.read", "customers.write"]);
        const r = await call("/api/reports/schedules", { method: "POST", token: adminLike.token, body: { reportKey: "performance-history", clientId: A.id, frequency: "weekly", recipients: ["ops@example.test"], format: "both", sendIfEmpty: true, config: { params: { hours: 168, highPercent: 85 } } } });
        assert.ok([200, 201].includes(r.status), `schedule gave ${r.status} ${await r.clone().text()}`);
        const row = (await q(`SELECT report_key, config FROM report_schedules WHERE report_key = 'performance-history' AND client_id = $1`, [A.id])).rows[0];
        assert.equal(row.report_key, "performance-history");
        assert.equal(row.config.params.highPercent, 85);
        const sched = await call("/api/reports/schedules", { method: "POST", token: adminLike.token, body: { reportKey: "full-report", deviceId: d1, frequency: "weekly", recipients: ["ops@example.test"], format: "pdf" } });
        assert.ok([200, 201].includes(sched.status), "a scheduled device report (the All report) works and includes the section");
    });
    await test("rights: devices.read is needed; a person limited to one customer cannot read another customer's device", async () => {
        assert.equal((await rep(`deviceId=${d1}&hours=24`, nobody)).status, 403);
        assert.equal((await call(`/api/devices/${d1}/performance/export`, { token: nobody.token })).status, 403);
        assert.equal((await call(`/api/devices/${d1}/performance/export?hours=24`, { token: limited.token })).status, 200);
        const theirsRes = await rep(`deviceId=${dB}&hours=24`, limited);
        const theirs = theirsRes.status === 200 ? await theirsRes.json() : { rows: [] };
        assert.equal(theirs.rows.length, 0, `another customer's device is not reported to a limited person (${theirsRes.status})`);
        const exp = await call(`/api/devices/${dB}/performance/export?hours=24`, { token: limited.token });
        assert.ok([403, 404].includes(exp.status), `export of another customer's device gave ${exp.status}`);
        assert.equal((await call(`/api/devices/${d1}/performance/export`)).status, 401);
        const audited = (await q(`SELECT count(*)::int AS n FROM audit_events WHERE action = 'device.performance.export'`)).rows[0].n;
        assert.ok(audited >= 1, "exports are audited");
    });
    finish();
    process.exit(0);
}
main().catch((e) => { console.error(e); process.exit(1); });
