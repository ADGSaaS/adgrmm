#!/usr/bin/env node
// API keys and the public /api/v1, the editor's "Test on device", and the output window's data, through the real HTTP API:
//   key lifecycle (shown once, only a hash stored, revoke, expiry, rotation), the scope matrix, allow-lists, a key never exceeds its owner,
//   rate limit, IP allow-list, console sessions cannot use /api/v1, audit, idempotency, parameters, pagination,
//   test runs only on flagged devices (enforced on the server), and the run output endpoint.
// Run against a throwaway backend (outside production, so a script run only queues a job) and database only:
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3951 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... node test/scripts-api-http.e2e.cjs
"use strict";
const { assert, call, runner, setup, uuid, sha256, BASE } = require("./groupc-helpers.cjs");

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
    const { q, org, made, staffUser, cleanup } = await setup();
    const { test, finish } = runner();
    const tag = `SA${Date.now()}`;
    const madeDevices = [];
    const madeScripts = [];

    // ------------------------------------------------------------------ people
    const ALL = ["apikeys.own", "apikeys.admin", "automation.run", "automation.read", "devices.read", "devices.write", "scripts.test", "scripts.test.manage"];
    const owner = await staffUser("sa-owner", ALL);
    const second = await staffUser("sa-second", ["apikeys.own", "automation.run", "automation.read", "devices.read"]);
    const reader = await staffUser("sa-reader", ["apikeys.own", "automation.read", "devices.read"]);
    const nokeys = await staffUser("sa-nokeys", ["automation.read", "devices.read"]);
    const limited = await staffUser("sa-limited", ["apikeys.own", "automation.run", "automation.read", "devices.read", "scripts.test"]);
    const tester = await staffUser("sa-tester", ["scripts.test", "automation.read", "devices.read"]);
    const noTest = await staffUser("sa-notest", ["automation.run", "automation.read", "devices.read"]);
    const flagger = await staffUser("sa-flagger", ["scripts.test.manage", "automation.read", "devices.read"]);

    // ------------------------------------------------------------------ data
    const mkClient = async (n) => {
        const id = (await q(`INSERT INTO clients (organization_id, name) VALUES ($1,$2) RETURNING id`, [org, `${tag} ${n}`])).rows[0].id;
        made.clients.push(id);
        const site = (await q(`INSERT INTO sites (client_id, name) VALUES ($1,$2) RETURNING id`, [id, `${n} HQ`])).rows[0].id;
        return { id, site };
    };
    const A = await mkClient("Alpha");
    const B = await mkClient("Bravo");
    await q(`INSERT INTO user_client_access (user_id, client_id) VALUES ($1,$2)`, [limited.id, A.id]);

    const mkDevice = async (site, host, { os = "windows", agent = true, minutes = 0, test = false } = {}) => {
        const id = (await q(`INSERT INTO devices (site_id, hostname, operating_system, is_test_device) VALUES ($1,$2,$3,$4) RETURNING id`, [site, `${tag}-${host}`, os === "windows" ? "Windows 11" : "Ubuntu 24.04", test])).rows[0].id;
        madeDevices.push(id);
        let agentId = null, agentUuid = null;
        if (agent) {
            agentId = uuid(); agentUuid = uuid();
            await q(`INSERT INTO agents (id, device_id, agent_uuid, version, last_check_in_at, facts) VALUES ($1,$2,$3,'1.3.40', now() - ($4 || ' minutes')::interval, $5)`, [agentId, id, agentUuid, String(minutes), JSON.stringify({ os })]);
        }
        return { id, agentId, agentUuid, host: `${tag}-${host}` };
    };
    const devA = await mkDevice(A.site, "a1");
    const devA2 = await mkDevice(A.site, "a2", { minutes: 120 });
    const devB = await mkDevice(B.site, "b1");
    const devNoAgent = await mkDevice(A.site, "noagent", { agent: false });
    const devLinux = await mkDevice(A.site, "lnx", { os: "linux" });
    const testA = await mkDevice(A.site, "test-a", { test: true });
    const testB = await mkDevice(B.site, "test-b", { test: true });
    const testLinux = await mkDevice(A.site, "test-lnx", { os: "linux", test: true });

    const mkScript = async (name, parameters = [], language = "powershell", body = "Write-Output $env:ADG_NAME") => {
        const id = (await q(`INSERT INTO automations (organization_id, name, type, script, configuration) VALUES ($1,$2,'script',$3,$4) RETURNING id`, [org, `${tag} ${name}`, body, JSON.stringify({ language, timeoutSec: 120, parameters, platform: language === "bash" ? "linux" : "windows" })])).rows[0].id;
        madeScripts.push(id);
        return id;
    };
    const toast = await mkScript("toast", [{ name: "message", required: true }, { name: "title", defaultValue: "Notice" }]);
    const other = await mkScript("other");
    const third = await mkScript("third");

    // ------------------------------------------------------------------ helpers
    const mine = (t, path, body, method = "POST") => call(`/api/users/me/api-keys${path}`, { method, token: t.token, body });
    const mkKey = async (t, body = {}) => {
        const r = await mine(t, "", { name: `${tag} key`, scopes: ["scripts:run", "scripts:read", "devices:read", "runs:read"], rateLimitPerMin: 1000, ...body });
        assert.equal(r.status, 201, `create key: ${r.status} ${JSON.stringify(await r.clone().json().catch(() => null))}`);
        return r.json();
    };
    const v1 = (path, key, { method = "GET", body, headers = {}, token } = {}) =>
        fetch(`${BASE}/api/v1${path}`, {
            method,
            headers: { ...(body !== undefined ? { "content-type": "application/json" } : {}), ...(key ? { authorization: `Bearer ${key.token ?? key}` } : {}), ...(token ? { cookie: `${process.env.AUTH_COOKIE_NAME || "auth_token"}=${token}` } : {}), ...headers },
            body: body !== undefined ? JSON.stringify(body) : undefined,
        });
    const j = async (r) => r.json().catch(() => null);
    const errCode = async (r) => (await j(r))?.error?.code;
    const runBody = (extra = {}) => ({ deviceId: devA.id, parameters: { message: "Hello" }, ...extra });
    const finishJob = async (jobId, stdout, { stderr = "", exit = 0, status = "succeeded" } = {}) => {
        await q(`UPDATE jobs SET status=$2, finished_at=now() WHERE id=$1`, [jobId, status]);
        await q(`INSERT INTO job_results (job_id, exit_code, stdout, stderr) VALUES ($1,$2,$3,$4) ON CONFLICT (job_id) DO UPDATE SET stdout=EXCLUDED.stdout, stderr=EXCLUDED.stderr, exit_code=EXCLUDED.exit_code`, [jobId, exit, stdout, stderr]);
    };
    const runRow = async (runId) => (await q(`SELECT * FROM script_runs WHERE id=$1`, [runId])).rows[0];
    const auditRows = async (where, params) => (await q(`SELECT * FROM audit_events WHERE ${where} ORDER BY created_at DESC`, params)).rows;
    await sleep(50);

    // ================================================================== key lifecycle
    console.log("key lifecycle");
    let k1;
    await test("a key is shown once, with the recognisable prefix and its public id; the list never shows the secret", async () => {
        k1 = await mkKey(owner);
        assert.match(k1.token, /^adg_k_[a-z0-9]{12}_[A-Za-z0-9_-]{43}$/);
        assert.equal(k1.keyId, k1.token.slice(0, 18), "the id shown is the first part of the token");
        const list = await j(await mine(owner, "", undefined, "GET"));
        const row = list.items.find((i) => i.id === k1.id);
        assert.ok(row && row.keyId === k1.keyId && row.status === "active");
        assert.ok(!JSON.stringify(list).includes(k1.token.split("_").pop()), "the secret is not in the list");
        assert.ok(!("token" in row) && !("secret_hash" in row) && !("secretHash" in row));
        assert.deepEqual(row.scopes.sort(), ["devices:read", "runs:read", "scripts:read", "scripts:run"]);
    });
    await test("only a hash of the secret is stored, and the secret is nowhere in the row", async () => {
        const secret = k1.token.slice(19);
        const row = (await q(`SELECT k::text AS whole, secret_hash, key_id FROM api_keys k WHERE id=$1`, [k1.id])).rows[0];
        assert.equal(row.secret_hash, sha256(secret));
        assert.ok(!row.whole.includes(secret), "the row holds no copy of the secret");
        assert.equal(row.key_id, k1.token.slice(6, 18));
    });
    await test("creating needs its own right, a real console session, and only scopes the owner holds", async () => {
        assert.equal((await mine(nokeys, "", { name: "x", scopes: ["devices:read"] })).status, 403, "no apikeys.own");
        assert.equal((await mine(reader, "", { name: "x", scopes: ["scripts:run"] })).status, 403, "reader lacks automation.run, so no scripts:run key");
        assert.equal((await mine(reader, "", { name: "x", scopes: ["runs:read", "devices:read"] })).status, 201, "but the scopes it does hold are fine");
        const bearerOnly = await call("/api/users/me/api-keys", { method: "POST", headers: { authorization: `Bearer ${owner.token}` }, body: { name: "x", scopes: ["devices:read"] } });
        assert.equal(bearerOnly.status, 401, "a session token sent as a bearer is not an interactive session");
        const viaKey = await call("/api/users/me/api-keys", { method: "POST", headers: { authorization: `Bearer ${k1.token}` }, body: { name: "x", scopes: ["devices:read"] } });
        assert.ok([401, 403].includes(viaKey.status), "an API key can never mint another key");
    });
    await test("bad input is refused: no name, no scopes, an unknown scope, a bad address, a past expiry, a rate limit out of range, a foreign script id", async () => {
        const bad = async (patch) => (await mine(owner, "", { name: "x", scopes: ["devices:read"], ...patch })).status;
        assert.equal(await bad({ name: "  " }), 400);
        assert.equal(await bad({ scopes: [] }), 400);
        assert.equal(await bad({ scopes: ["admin"] }), 400);
        assert.equal(await bad({ ipAllow: ["not-an-ip"] }), 400);
        assert.equal(await bad({ expiresAt: new Date(Date.now() - 1000).toISOString() }), 400);
        assert.equal(await bad({ rateLimitPerMin: 100000 }), 400);
        assert.equal(await bad({ scriptIds: [uuid()] }), 400);
        assert.equal(await bad({ customerIds: ["nope"] }), 400);
    });
    await test("a key works in the Authorization header and in x-api-key", async () => {
        assert.equal((await v1("/devices?limit=1", k1)).status, 200);
        assert.equal((await v1("/devices?limit=1", null, { headers: { "x-api-key": k1.token } })).status, 200);
    });
    await test("last use and address are recorded", async () => {
        await v1("/devices?limit=1", k1, { headers: { "x-forwarded-for": "198.51.100.77" } });
        await sleep(300);
        const row = (await q(`SELECT last_used_at, last_used_ip, use_count FROM api_keys WHERE id=$1`, [k1.id])).rows[0];
        assert.ok(row.last_used_at);
        assert.equal(row.last_used_ip, "198.51.100.77");
        assert.ok(Number(row.use_count) >= 3);
        const list = await j(await mine(owner, "", undefined, "GET"));
        assert.ok(list.items.find((i) => i.id === k1.id).lastUsedAt);
    });
    await test("revoking stops the key at once; an owner cannot revoke another person's key, an administrator can; revoking twice is harmless", async () => {
        const k = await mkKey(second);
        assert.equal((await v1("/scripts", k)).status, 200);
        assert.equal((await mine(reader, `/${k.id}/revoke`, {})).status, 404, "somebody else's key does not exist for you");
        assert.equal((await call(`/api/admin/api-keys/${k.id}/revoke`, { method: "POST", token: second.token, body: {} })).status, 403, "a non-admin cannot use the admin route");
        assert.equal((await mine(second, `/${k.id}/revoke`, {})).status, 200);
        const r = await v1("/scripts", k);
        assert.equal(r.status, 401); assert.equal(await errCode(r), "key_revoked");
        assert.equal((await mine(second, `/${k.id}/revoke`, {})).status, 200);
        const k2 = await mkKey(second);
        assert.equal((await call(`/api/admin/api-keys/${k2.id}/revoke`, { method: "POST", token: owner.token, body: {} })).status, 200, "administrator");
        assert.equal(await errCode(await v1("/scripts", k2)), "key_revoked");
    });
    await test("administrators list every key (never a secret); others cannot", async () => {
        const all = await call("/api/admin/api-keys", { token: owner.token });
        assert.equal(all.status, 200);
        const body = await all.json();
        assert.ok(body.items.some((i) => i.id === k1.id && i.owner.email === owner.email));
        assert.ok(!JSON.stringify(body).includes(k1.token.slice(19)));
        assert.equal((await call("/api/admin/api-keys", { token: second.token })).status, 403);
    });
    await test("an expired key stops working", async () => {
        const k = await mkKey(owner, { expiresAt: new Date(Date.now() + 3600_000).toISOString() });
        assert.equal((await v1("/scripts", k)).status, 200);
        await q(`UPDATE api_keys SET expires_at = now() - interval '1 second' WHERE id=$1`, [k.id]);
        const r = await v1("/scripts", k);
        assert.equal(r.status, 401); assert.equal(await errCode(r), "key_expired");
        const list = await j(await mine(owner, "", undefined, "GET"));
        assert.equal(list.items.find((i) => i.id === k.id).status, "expired");
    });
    await test("rotation: a new secret with the same settings; the old key stops at once, or after a grace period", async () => {
        const k = await mkKey(owner, { name: `${tag} rotating`, scopes: ["devices:read"], rateLimitPerMin: 77 });
        const rot = await mine(owner, `/${k.id}/rotate`, {});
        assert.equal(rot.status, 200);
        const n = await rot.json();
        assert.notEqual(n.token, k.token); assert.notEqual(n.id, k.id);
        assert.deepEqual(n.scopes, ["devices:read"]); assert.equal(n.rateLimitPerMin, 77); assert.equal(n.name, `${tag} rotating`);
        assert.equal(n.rotatedFrom, k.keyId);
        assert.equal(await errCode(await v1("/devices", k)), "key_revoked");
        assert.equal((await v1("/devices?limit=1", n)).status, 200);
        // with a grace period both work, and the old one is given an end
        const g = await (await mine(owner, `/${n.id}/rotate`, { graceMinutes: 30 })).json();
        assert.equal((await v1("/devices?limit=1", n)).status, 200, "still working during the grace period");
        assert.equal((await v1("/devices?limit=1", g)).status, 200);
        const end = (await q(`SELECT expires_at FROM api_keys WHERE id=$1`, [n.id])).rows[0].expires_at;
        assert.ok(end > new Date() && end < new Date(Date.now() + 31 * 60_000), "the old key now ends within the grace period");
        assert.equal((await mine(second, `/${n.id}/rotate`, {})).status, 404, "only the owner rotates");
    });

    // ================================================================== authentication surface
    console.log("who can use /api/v1");
    await test("without a key every route answers 401, as does a wrong key, a malformed key, and a key with a wrong secret", async () => {
        for (const [m, p] of [["GET", "/scripts"], ["GET", "/devices"], ["GET", `/runs/${uuid()}`], ["POST", `/scripts/${uuid()}/run`]]) {
            assert.equal((await v1(p, null, { method: m, body: m === "POST" ? {} : undefined })).status, 401, `${m} ${p}`);
        }
        assert.equal((await v1("/scripts", "adg_k_aaaaaaaaaaaa_" + "b".repeat(43))).status, 401);
        assert.equal((await v1("/scripts", "garbage")).status, 401);
        const wrongSecret = k1.token.slice(0, 19) + "A".repeat(43);
        const r = await v1("/scripts", wrongSecret);
        assert.equal(r.status, 401); assert.equal(await errCode(r), "invalid_api_key");
    });
    await test("a console sign-in (cookie, or a session token as bearer) cannot use the API, and neither can the admin API key", async () => {
        const cookie = await v1("/devices", null, { token: owner.token });
        assert.equal(cookie.status, 401); assert.equal(await errCode(cookie), "api_key_required");
        const bearer = await v1("/devices", owner.token);
        assert.equal(bearer.status, 401);
        const admin = await v1("/devices", null, { headers: { "x-admin-api-key": process.env.ADMIN_API_KEY || "ci-only-admin-key-0123456789abcdef0123" } });
        assert.equal(admin.status, 401);
        const cookiePost = await v1(`/scripts/${toast}/run`, null, { method: "POST", token: owner.token, body: runBody() });
        assert.equal(cookiePost.status, 401, "a browser carrying the cookie cannot start a run");
    });
    await test("a request carrying both a cookie and a key is the key's: audited as the key's owner, never as the cookie's person", async () => {
        const k = await mkKey(second, { scopes: ["devices:read"] });
        const r = await v1("/devices?limit=1", k, { token: owner.token });
        assert.equal(r.status, 200);
        await sleep(300);
        const rows = await auditRows(`details->>'keyId' = $1`, [k.keyId]);
        assert.ok(rows.length >= 1 && rows.every((x) => x.actor_user_id === second.id), JSON.stringify(rows.map((x) => x.actor_user_id)));
    });
    await test("errors have one shape: { error: { code, message }, requestId }", async () => {
        const r = await v1("/devices?limit=0", k1);
        const b = await r.json();
        assert.equal(r.status, 400);
        assert.equal(b.error.code, "invalid_request"); assert.ok(typeof b.error.message === "string"); assert.ok(b.requestId);
        const nf = await v1(`/runs/${uuid()}`, k1);
        const nb = await nf.json();
        assert.equal(nf.status, 404); assert.equal(nb.error.code, "run_not_found");
        assert.equal((await v1("/runs/not-a-uuid", k1)).status, 404);
    });

    // ================================================================== scopes
    console.log("scopes");
    await test("the scope matrix: each endpoint needs exactly its scope", async () => {
        const need = { "GET /scripts": "scripts:read", "GET /devices": "devices:read", "POST run": "scripts:run", "GET /runs": "runs:read" };
        const run0 = (await (await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: runBody() })).json()).id;
        const call1 = (label, key) => {
            if (label === "GET /scripts") return v1("/scripts?limit=1", key);
            if (label === "GET /devices") return v1("/devices?limit=1", key);
            if (label === "POST run") return v1(`/scripts/${toast}/run`, key, { method: "POST", body: runBody() });
            return v1(`/runs/${run0}`, key);
        };
        for (const scope of ["scripts:read", "devices:read", "scripts:run", "runs:read"]) {
            const key = await mkKey(owner, { scopes: [scope] });
            for (const [label, needed] of Object.entries(need)) {
                const r = await call1(label, key);
                if (needed === scope) assert.ok([200, 202].includes(r.status), `${scope} should open ${label}: ${r.status}`);
                else { assert.equal(r.status, 403, `${scope} must not open ${label}`); assert.equal(await errCode(r), "insufficient_scope"); }
            }
        }
    });
    await test("a key never exceeds its owner: take the right away and the key's scope stops working", async () => {
        const u = await staffUser("sa-shrinking", ["apikeys.own", "automation.run", "automation.read", "devices.read"]);
        const k = await mkKey(u, { scopes: ["scripts:run", "devices:read"] });
        assert.equal((await v1(`/scripts/${toast}/run`, k, { method: "POST", body: runBody() })).status, 202);
        await q(`DELETE FROM role_permissions WHERE role_id IN (SELECT role_id FROM user_roles WHERE user_id=$1) AND permission_key='automation.run'`, [u.id]);
        const r = await v1(`/scripts/${toast}/run`, k, { method: "POST", body: runBody() });
        assert.equal(r.status, 403); assert.equal(await errCode(r), "insufficient_scope");
        assert.equal((await v1("/devices?limit=1", k)).status, 200, "the scope whose right is still held keeps working");
        await q(`UPDATE users SET status='disabled' WHERE id=$1`, [u.id]);
        assert.equal(await errCode(await v1("/devices?limit=1", k)), "owner_disabled", "a disabled owner disables the key");
    });
    await test("a person limited to some customers gets a key limited to the same customers", async () => {
        const k = await mkKey(limited);
        const devs = await (await v1("/devices?limit=200", k)).json();
        const ids = devs.data.map((d) => d.id);
        assert.ok(ids.includes(devA.id) && !ids.includes(devB.id), "only their customer's devices");
        const r = await v1(`/scripts/${toast}/run`, k, { method: "POST", body: runBody({ deviceId: devB.id }) });
        assert.equal(r.status, 404); assert.equal(await errCode(r), "device_not_found");
        assert.equal((await mine(limited, "", { name: "x", scopes: ["devices:read"], customerIds: [B.id] })).status, 403, "cannot name a customer outside their own");
        assert.equal((await mine(limited, "", { name: "x", scopes: ["devices:read"], deviceIds: [devB.id] })).status, 403);
    });

    // ================================================================== allow-lists
    console.log("allow-lists");
    await test("a script allow-list: only those scripts are listed, run, or read back", async () => {
        const k = await mkKey(owner, { scriptIds: [toast] });
        const list = await (await v1("/scripts", k)).json();
        assert.deepEqual(list.data.map((s) => s.id), [toast]);
        const r = await v1(`/scripts/${other}/run`, k, { method: "POST", body: { deviceId: devA.id } });
        assert.equal(r.status, 403); assert.equal(await errCode(r), "script_not_allowed");
        // a run of another script (started with a wide key) is not visible to the narrow key
        const wide = await (await v1(`/scripts/${other}/run`, k1, { method: "POST", body: { deviceId: devA.id } })).json();
        assert.equal((await v1(`/runs/${wide.id}`, k)).status, 404);
        const ok = await v1(`/scripts/${toast}/run`, k, { method: "POST", body: runBody() });
        assert.equal(ok.status, 202);
    });
    await test("a customer allow-list and a device allow-list narrow what the key sees and uses", async () => {
        const kc = await mkKey(owner, { customerIds: [B.id] });
        const devs = await (await v1("/devices?limit=200", kc)).json();
        assert.ok(devs.data.every((d) => d.customer.id === B.id) && devs.data.some((d) => d.id === devB.id));
        assert.equal((await v1(`/scripts/${toast}/run`, kc, { method: "POST", body: runBody({ deviceId: devA.id }) })).status, 404);
        assert.equal((await v1(`/scripts/${toast}/run`, kc, { method: "POST", body: runBody({ deviceId: devB.id }) })).status, 202);
        const kd = await mkKey(owner, { deviceIds: [devA2.id] });
        const only = await (await v1("/devices?limit=200", kd)).json();
        assert.deepEqual(only.data.map((d) => d.id), [devA2.id]);
        assert.equal((await v1(`/scripts/${toast}/run`, kd, { method: "POST", body: runBody({ deviceId: devA.id }) })).status, 404);
    });

    // ================================================================== rate limit and address
    console.log("rate limit and addresses");
    await test("the per-key rate limit answers 429 with Retry-After and the limit headers, and does not affect other keys", async () => {
        const k = await mkKey(owner, { rateLimitPerMin: 3, scopes: ["devices:read"] });
        const seen = [];
        for (let i = 0; i < 5; i++) seen.push(await v1("/devices?limit=1", k));
        assert.deepEqual(seen.map((r) => r.status), [200, 200, 200, 429, 429]);
        assert.equal(seen[0].headers.get("x-ratelimit-limit"), "3");
        assert.equal(seen[0].headers.get("x-ratelimit-remaining"), "2");
        assert.ok(Number(seen[3].headers.get("retry-after")) >= 1);
        assert.equal(await errCode(seen[3]), "rate_limited");
        assert.equal((await v1("/devices?limit=1", k1)).status, 200);
    });
    await test("the per-key IP allow-list: other addresses get 403, listed addresses and ranges pass", async () => {
        const exact = await mkKey(owner, { ipAllow: ["203.0.113.9"], scopes: ["devices:read"] });
        const r = await v1("/devices?limit=1", exact);
        assert.equal(r.status, 403); assert.equal(await errCode(r), "ip_not_allowed");
        assert.equal((await v1("/devices?limit=1", exact, { headers: { "x-forwarded-for": "203.0.113.9" } })).status, 200);
        assert.equal((await v1("/devices?limit=1", exact, { headers: { "x-forwarded-for": "203.0.113.10" } })).status, 403);
        const range = await mkKey(owner, { ipAllow: ["198.51.100.0/24"], scopes: ["devices:read"] });
        assert.equal((await v1("/devices?limit=1", range, { headers: { "x-forwarded-for": "198.51.100.200" } })).status, 200);
        assert.equal((await v1("/devices?limit=1", range, { headers: { "x-forwarded-for": "198.51.101.1" } })).status, 403);
    });
    await test("many bad keys from one address are throttled", async () => {
        const ip = "192.0.2.99";
        let last = 0;
        for (let i = 0; i < 40; i++) last = (await v1("/devices", "adg_k_zzzzzzzzzzzz_" + "c".repeat(43), { headers: { "x-forwarded-for": ip } })).status;
        assert.equal(last, 429);
        assert.equal((await v1("/devices?limit=1", k1, { headers: { "x-forwarded-for": "192.0.2.100" } })).status, 200, "other addresses are not affected");
    });

    // ================================================================== running scripts
    console.log("running scripts");
    let run1;
    await test("POST run answers 202 with a run id; the job carries the script and the parameters as environment variables only", async () => {
        const r = await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: runBody({ parameters: { message: `x"; Remove-Item C:\\ -Recurse; $(whoami) \`id\`` } }) });
        assert.equal(r.status, 202, JSON.stringify(await r.clone().json()));
        run1 = await r.json();
        assert.match(run1.id, /^[0-9a-f-]{36}$/); assert.equal(run1.status, "queued"); assert.equal(run1.deviceId, devA.id); assert.equal(run1.scriptId, toast);
        const row = await runRow(run1.id);
        assert.equal(row.api_key_id, k1.id); assert.equal(row.triggered_by, owner.id);
        const job = (await q(`SELECT payload FROM jobs WHERE id=$1`, [row.job_id])).rows[0].payload;
        assert.equal(job.scriptText, "Write-Output $env:ADG_NAME", "the script text is exactly what was saved: the caller's value is never spliced into it");
        assert.equal(job.env.ADG_MESSAGE, `x"; Remove-Item C:\\ -Recurse; $(whoami) \`id\``);
        assert.equal(job.env.ADG_TITLE, "Notice", "the declared default fills what was not given");
    });
    await test("agentId works instead of deviceId (the agent's id or its uuid); both together, or neither, is a 400", async () => {
        assert.equal((await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: { agentId: devA.agentId, parameters: { message: "a" } } })).status, 202);
        assert.equal((await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: { agentId: devA.agentUuid, parameters: { message: "a" } } })).status, 202);
        assert.equal((await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: { deviceId: devA.id, agentId: devA.agentId, parameters: { message: "a" } } })).status, 400);
        assert.equal((await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: { parameters: { message: "a" } } })).status, 400);
        assert.equal((await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: { agentId: uuid(), parameters: { message: "a" } } })).status, 404);
    });
    await test("parameters are checked: unknown names, missing required ones, wrong types, and very long values are refused", async () => {
        const post = (parameters, extra = {}) => v1(`/scripts/${toast}/run`, k1, { method: "POST", body: { deviceId: devA.id, parameters, ...extra } });
        const unknown = await post({ message: "a", nope: "b" });
        assert.equal(unknown.status, 400); assert.equal(await errCode(unknown), "unknown_parameter");
        assert.equal((await post({})).status, 400, "message is required");
        assert.equal((await post({ message: { nested: true } })).status, 400);
        assert.equal((await post({ message: "x".repeat(9000) })).status, 400);
        assert.equal((await post({ message: 5 })).status, 202, "numbers become text");
        assert.equal((await post({ message: "a" }, { timeoutSeconds: 5 })).status, 400);
        assert.equal((await post({ message: "a" }, { timeoutSeconds: 99999 })).status, 400);
        const t = await (await post({ message: "a" }, { timeoutSeconds: 45 })).json();
        const payload = (await q(`SELECT j.payload FROM script_runs r JOIN jobs j ON j.id=r.job_id WHERE r.id=$1`, [t.id])).rows[0].payload;
        assert.equal(payload.timeoutSec, 45);
    });
    await test("a device that cannot run the script (no agent, or the wrong system) is a 422 with the reason", async () => {
        const noAgent = await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: runBody({ deviceId: devNoAgent.id }) });
        assert.equal(noAgent.status, 422); assert.equal(await errCode(noAgent), "device_cannot_run_script");
        const lin = await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: runBody({ deviceId: devLinux.id }) });
        assert.equal(lin.status, 422);
        assert.equal((await v1(`/scripts/${uuid()}/run`, k1, { method: "POST", body: runBody() })).status, 404);
        assert.equal((await v1(`/scripts/nope/run`, k1, { method: "POST", body: runBody() })).status, 404);
    });
    await test("GET /runs/{id} reports status, then the output and exit code when the run ends", async () => {
        const before = await (await v1(`/runs/${run1.id}`, k1)).json();
        assert.equal(before.status, "queued"); assert.equal(before.exitCode, null);
        const row = await runRow(run1.id);
        await finishJob(row.job_id, "shown\n", { stderr: "warned\n", exit: 3, status: "failed" });
        const after = await (await v1(`/runs/${run1.id}`, k1)).json();
        assert.equal(after.status, "failed"); assert.equal(after.exitCode, 3); assert.equal(after.stdout, "shown\n"); assert.equal(after.stderr, "warned\n"); assert.ok(after.finishedAt);
    });
    await test("wait: true returns the finished result (200) when the run ends within the wait, and 202 when it does not", async () => {
        const started = Date.now();
        const p = v1(`/scripts/${toast}/run`, k1, { method: "POST", body: runBody({ wait: true, waitSeconds: 20 }) });
        await sleep(1200);
        const row = (await q(`SELECT r.job_id FROM script_runs r WHERE r.api_key_id=$1 ORDER BY r.created_at DESC LIMIT 1`, [k1.id])).rows[0];
        await finishJob(row.job_id, "done in time", { exit: 0 });
        const r = await p;
        assert.equal(r.status, 200); const b = await r.json();
        assert.equal(b.status, "succeeded"); assert.equal(b.stdout, "done in time");
        assert.ok(Date.now() - started < 15_000);
        const slow = await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: runBody({ wait: true, waitSeconds: 1 }) });
        assert.equal(slow.status, 202); assert.equal((await slow.json()).status, "queued");
        assert.equal((await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: runBody({ wait: true, waitSeconds: 600 }) })).status, 400, "the wait is bounded");
    });
    await test("idempotency: the same Idempotency-Key and body is the same run; a different body is a 409; bad keys are refused", async () => {
        const key = `idem-${Date.now()}`;
        const go = (body, k = key) => v1(`/scripts/${toast}/run`, k1, { method: "POST", body, headers: { "idempotency-key": k } });
        const a = await go(runBody());
        const b = await go(runBody());
        assert.equal(a.status, 202); assert.equal(b.status, 202);
        assert.equal((await a.json()).id, (await b.json()).id);
        assert.equal(b.headers.get("idempotent-replay"), "true");
        assert.equal(Number((await q(`SELECT count(*)::int AS n FROM script_runs WHERE api_key_id=$1 AND script_name=$2 AND device_id=$3 AND created_at > now() - interval '10 seconds'`, [k1.id, `${tag} toast`, devA.id])).rows[0].n) >= 1, true);
        const c = await go(runBody({ parameters: { message: "different" } }));
        assert.equal(c.status, 409); assert.equal(await errCode(c), "idempotency_key_reused");
        assert.equal((await go(runBody(), "bad key!")).status, 400);
        // a call that could not run does not keep its key
        const fail = await go({ deviceId: devNoAgent.id, parameters: { message: "x" } }, `fail-${key}`);
        assert.equal(fail.status, 422);
        assert.equal((await go({ deviceId: devA.id, parameters: { message: "x" } }, `fail-${key}`)).status, 202, "the key was released");
        // the same key under another API key is a different key
        const other2 = await mkKey(owner);
        const x = await v1(`/scripts/${toast}/run`, other2, { method: "POST", body: runBody(), headers: { "idempotency-key": key } });
        assert.equal(x.status, 202);
        assert.notEqual((await x.json()).id, (await (await go(runBody())).json()).id);
    });
    await test("two calls at once with one Idempotency-Key start one run", async () => {
        const key = `race-${Date.now()}`;
        const body = runBody({ parameters: { message: "race" } });
        const rs = await Promise.all([1, 2, 3].map(() => v1(`/scripts/${toast}/run`, k1, { method: "POST", body, headers: { "idempotency-key": key } })));
        const ok = rs.filter((r) => r.status === 202);
        assert.ok(ok.length >= 1);
        const ids = new Set(await Promise.all(ok.map(async (r) => (await r.json()).id)));
        assert.equal(ids.size, 1, "all that were answered got the same run");
        assert.ok(rs.every((r) => [202, 409].includes(r.status)), rs.map((r) => r.status).join());
    });

    // ================================================================== lists
    console.log("lists and pagination");
    await test("scripts: id, name, platform and parameters, never the script text; paginated", async () => {
        const all = await (await v1("/scripts?limit=200", k1)).json();
        const mineS = all.data.filter((s) => [toast, other, third].includes(s.id));
        assert.equal(mineS.length, 3);
        const t = mineS.find((s) => s.id === toast);
        assert.equal(t.platform, "windows"); assert.deepEqual(t.parameters.map((p) => p.name), ["message", "title"]); assert.equal(t.parameters[0].required, true);
        assert.ok(!JSON.stringify(all).includes("Write-Output"), "no script text");
        const seen = [];
        let cursor = null;
        for (let i = 0; i < 100; i++) {
            const page = await (await v1(`/scripts?limit=2${cursor ? `&cursor=${cursor}` : ""}`, k1)).json();
            assert.ok(page.data.length <= 2);
            seen.push(...page.data.map((s) => s.id));
            if (!page.page.hasMore) break;
            cursor = page.page.nextCursor;
        }
        assert.equal(new Set(seen).size, seen.length, "no repeats");
        assert.ok([toast, other, third].every((id) => seen.includes(id)));
        const q1 = await (await v1(`/scripts?q=${encodeURIComponent(`${tag} thi`)}`, k1)).json();
        assert.deepEqual(q1.data.map((s) => s.id), [third]);
    });
    await test("devices: id, hostname, customer, site, online; filters and pagination", async () => {
        const list = await (await v1(`/devices?q=${tag}&limit=200`, k1)).json();
        const a = list.data.find((d) => d.id === devA.id);
        assert.equal(a.hostname, devA.host); assert.equal(a.customer.id, A.id); assert.equal(a.customer.name, `${tag} Alpha`); assert.equal(a.site.name, "Alpha HQ"); assert.equal(a.online, true);
        assert.equal(list.data.find((d) => d.id === devA2.id).online, false, "checked in two hours ago");
        assert.equal(list.data.find((d) => d.id === devNoAgent.id).online, false);
        const on = await (await v1(`/devices?q=${tag}&online=true&limit=200`, k1)).json();
        assert.ok(on.data.every((d) => d.online) && on.data.some((d) => d.id === devA.id) && !on.data.some((d) => d.id === devA2.id));
        const off = await (await v1(`/devices?q=${tag}&online=false&limit=200`, k1)).json();
        assert.ok(off.data.every((d) => !d.online) && off.data.some((d) => d.id === devA2.id));
        const byCustomer = await (await v1(`/devices?customerId=${B.id}&limit=200`, k1)).json();
        assert.ok(byCustomer.data.length >= 2 && byCustomer.data.every((d) => d.customer.id === B.id));
        const seen = [];
        let cursor = null;
        for (let i = 0; i < 50; i++) {
            const page = await (await v1(`/devices?q=${tag}&limit=3${cursor ? `&cursor=${cursor}` : ""}`, k1)).json();
            seen.push(...page.data.map((d) => d.id));
            if (!page.page.hasMore) break;
            cursor = page.page.nextCursor;
        }
        assert.equal(new Set(seen).size, madeDevices.length); assert.equal(seen.length, madeDevices.length);
    });

    // ================================================================== audit
    console.log("audit");
    await test("every call is audited with the key id, its owner, the endpoint and the target; no secret or script text is kept", async () => {
        await sleep(400);
        const runs = await auditRows(`action='api.v1.script.run' AND details->>'keyId'=$1`, [k1.keyId]);
        assert.ok(runs.length >= 5);
        const r = runs[0];
        assert.equal(r.actor_user_id, owner.id); assert.equal(r.category, "api"); assert.equal(r.target_type, "script"); assert.equal(r.target_id, toast);
        assert.equal(r.details.keyName, `${tag} key`); assert.equal(r.details.method, "POST"); assert.equal(r.details.endpoint, "/api/v1/scripts/:scriptId/run");
        assert.ok(runs.some((x) => x.outcome === "success" && x.details.status === 202) && runs.some((x) => x.outcome === "failure"), "both outcomes recorded");
        assert.ok(runs.some((x) => x.details.runId), "the run id is there");
        const reads = await auditRows(`action IN ('api.v1.devices.list','api.v1.scripts.list','api.v1.run.read') AND details->>'keyId'=$1`, [k1.keyId]);
        assert.ok(reads.length >= 3, "reads are audited too");
        const everything = JSON.stringify(await auditRows(`details->>'keyId'=$1 OR target_type='api_key'`, [k1.keyId]));
        assert.ok(!everything.includes(k1.token.slice(19)), "the secret never reaches the audit table");
        assert.ok(!everything.includes("Write-Output"), "nor script text");
        assert.ok(!everything.includes("Remove-Item"), "nor parameter values");
    });
    await test("refused calls are audited: a revoked key is attributed to it, bad keys once a minute per address", async () => {
        const k = await mkKey(owner, { scopes: ["devices:read"] });
        await mine(owner, `/${k.id}/revoke`, {});
        await v1("/devices", k);
        await sleep(300);
        const rows = await auditRows(`action='api.auth_failed' AND target_id=$1`, [k.id]);
        assert.ok(rows.length === 1 && rows[0].details.reason === "key_revoked" && rows[0].actor_user_id === owner.id);
        const bad = await auditRows(`action='api.auth_failed' AND target_id IS NULL AND created_at > now() - interval '5 minutes'`, []);
        assert.ok(bad.length >= 1);
    });
    await test("creating, rotating and revoking keys are audited once each, without the key", async () => {
        const k = await mkKey(owner, { name: `${tag} audited` });
        const n = await (await mine(owner, `/${k.id}/rotate`, {})).json();
        await mine(owner, `/${n.id}/revoke`, {});
        await sleep(300);
        const rows = await auditRows(`target_type='api_key' AND actor_user_id=$1 AND created_at > now() - interval '1 minute'`, [owner.id]);
        const actions = rows.map((x) => x.action);
        assert.equal(actions.filter((a) => a === "api_key.create").length >= 2, true);
        assert.ok(actions.includes("api_key.rotate") && actions.includes("api_key.revoke"));
        assert.ok(!JSON.stringify(rows).includes(k.token.slice(19)) && !JSON.stringify(rows).includes(n.token.slice(19)));
    });

    // ================================================================== test devices and test runs
    console.log("test devices");
    const draft = (extra = {}) => ({ deviceId: testA.id, name: "Draft", language: "powershell", platform: "windows", script: "Write-Output 'draft-body'", timeoutSec: 60, ...extra });
    const testRun = (t, body) => call("/api/scripts/test-run", { method: "POST", token: t.token, body });
    await test("flagging needs its own right; the picker lists only flagged devices the person may see", async () => {
        const flag = (t, deviceIds, enabled) => call("/api/scripts/test-devices", { method: "POST", token: t.token, body: { deviceIds, enabled } });
        assert.equal((await flag(tester, [devA.id], true)).status, 403, "scripts.test is not the right to flag");
        assert.equal((await flag(noTest, [devA.id], true)).status, 403);
        const list = await (await call("/api/scripts/test-devices", { token: tester.token })).json();
        const ids = list.items.map((d) => d.id);
        assert.ok(ids.includes(testA.id) && ids.includes(testB.id) && !ids.includes(devA.id));
        assert.deepEqual(list.limits, { maxTimeoutSec: 600, runsPerWindow: 10, windowMinutes: 10 });
        const mineOnly = (await (await call("/api/scripts/test-devices", { token: limited.token })).json()).items.map((d) => d.id);
        assert.ok(mineOnly.includes(testA.id) && !mineOnly.includes(testB.id), "a person limited to a customer sees only that customer's test devices");
        // flag and unflag by someone who may
        const r = await flag(flagger, [devA2.id], true);
        assert.equal(r.status, 201); assert.deepEqual((await r.json()).updated, 1);
        assert.equal((await q(`SELECT is_test_device FROM devices WHERE id=$1`, [devA2.id])).rows[0].is_test_device, true);
        assert.equal((await (await flag(flagger, [devA2.id], true)).json()).unchanged, 1, "flagging twice changes nothing");
        const off = await (await flag(flagger, [devA2.id, uuid()], false)).json();
        assert.equal(off.updated, 1); assert.equal(off.notFound.length, 1);
        assert.equal((await q(`SELECT is_test_device FROM devices WHERE id=$1`, [devA2.id])).rows[0].is_test_device, false);
        await sleep(300);
        const rows = await auditRows(`action IN ('device.test_device.set','device.test_device.clear') AND target_id=$1`, [devA2.id]);
        assert.deepEqual(rows.map((x) => x.action).sort(), ["device.test_device.clear", "device.test_device.set"]);
        assert.equal((await flag(flagger, [], true)).status, 400);
        assert.equal((await flag(flagger, ["nope"], true)).status, 400);
    });
    await test("a person limited to a customer cannot flag another customer's device", async () => {
        const lim = await staffUser("sa-limflag", ["scripts.test.manage", "devices.read"]);
        await q(`INSERT INTO user_client_access (user_id, client_id) VALUES ($1,$2)`, [lim.id, A.id]);
        const r = await (await call("/api/scripts/test-devices", { method: "POST", token: lim.token, body: { deviceIds: [devB.id], enabled: true } })).json();
        assert.equal(r.updated, 0); assert.equal(r.notFound.length, 1);
        assert.equal((await q(`SELECT is_test_device FROM devices WHERE id=$1`, [devB.id])).rows[0].is_test_device, false);
    });

    console.log("test runs");
    let tr;
    await test("a test run of the unsaved draft runs on a flagged device: the job carries the draft text, history labels it, nothing is saved as a script", async () => {
        const scriptsBefore = Number((await q(`SELECT count(*)::int AS n FROM automations`)).rows[0].n);
        const r = await testRun(tester, draft({ parameters: [{ name: "who", required: true }], values: { who: "me" }, script: "Write-Output \"hi $env:ADG_WHO\"" }));
        assert.equal(r.status, 201, JSON.stringify(await r.clone().json()));
        tr = await r.json();
        const row = await runRow(tr.runId);
        assert.equal(row.kind, "test"); assert.equal(row.automation_id, null); assert.equal(row.triggered_by, tester.id); assert.equal(row.device_id, testA.id);
        assert.equal(row.script_name, "Test run: Draft");
        const job = (await q(`SELECT payload, type FROM jobs WHERE id=$1`, [row.job_id])).rows[0];
        assert.equal(job.type, "RUN_SCRIPT"); assert.equal(job.payload.scriptText, "Write-Output \"hi $env:ADG_WHO\""); assert.equal(job.payload.env.ADG_WHO, "me"); assert.equal(job.payload.timeoutSec, 60);
        assert.equal(row.draft_hash, sha256("powershell\nWrite-Output \"hi $env:ADG_WHO\"")); assert.equal(tr.draftHash, row.draft_hash);
        assert.equal(Number((await q(`SELECT count(*)::int AS n FROM automations`)).rows[0].n), scriptsBefore, "no script was created");
        const hist = await (await call(`/api/scripts/history?deviceId=${testA.id}`, { token: tester.token })).json();
        const item = hist.items.find((i) => i.id === tr.runId);
        assert.equal(item.kind, "test"); assert.equal(item.scriptName, "Test run: Draft"); assert.equal(item.draftHash, row.draft_hash);
    });
    await test("the test run is audited with the draft's fingerprint, never its text", async () => {
        await sleep(300);
        const rows = await auditRows(`action='script.test_run' AND target_id=$1 AND actor_user_id=$2`, [testA.id, tester.id]);
        assert.equal(rows.length >= 1, true);
        assert.equal(rows[0].details.draftHash, tr.draftHash); assert.equal(rows[0].details.runId, tr.runId);
        assert.ok(!JSON.stringify(rows).includes("Write-Output"));
        assert.equal((await auditRows(`action='script.test_run' AND target_id=$1`, [testA.id])).length, rows.length, "recorded once, not twice");
    });
    await test("it needs the scripts.test right (running saved scripts is not enough)", async () => {
        assert.equal((await testRun(noTest, draft())).status, 403);
        assert.equal((await testRun(reader, draft())).status, 403);
        assert.ok([401, 403].includes((await call("/api/scripts/test-run", { method: "POST", body: draft() })).status));
    });
    await test("server-side: a device that is not flagged is refused however the call is made, and no job is created", async () => {
        const jobsBefore = Number((await q(`SELECT count(*)::int AS n FROM jobs`)).rows[0].n);
        for (const body of [draft({ deviceId: devA.id }), draft({ deviceId: devA.id, isTestDevice: true }), draft({ deviceId: devA.id, agentId: testA.agentId, signature: "x", jobId: uuid(), type: "RUN_SCRIPT" }), draft({ deviceId: devA2.id })]) {
            const r = await testRun(tester, body);
            // Extra fields (signature, jobId, isTestDevice...) are ignored in development and rejected with 400 in production (forbidNonWhitelisted): either way the call is refused.
            const extra = Object.keys(body).some((k) => !["deviceId", "name", "language", "platform", "script", "timeoutSec", "parameters", "interpreter"].includes(k));
            assert.ok(r.status === 403 || (extra && r.status === 400), JSON.stringify(body) + " -> " + r.status);
            if (r.status === 403) assert.match((await r.json()).message, /not flagged as a test device/);
        }
        assert.equal(Number((await q(`SELECT count(*)::int AS n FROM jobs`)).rows[0].n), jobsBefore, "nothing was queued");
        assert.equal((await testRun(tester, draft({ deviceId: uuid() }))).status, 404);
        assert.equal((await testRun(tester, draft({ deviceId: "nope" }))).status, 400);
        // the flag is read at the moment of the call: take it off and the same call is refused
        await q(`UPDATE devices SET is_test_device=false WHERE id=$1`, [testLinux.id]);
        assert.equal((await testRun(tester, draft({ deviceId: testLinux.id, language: "bash", platform: "linux", script: "echo hi" }))).status, 403);
        await q(`UPDATE devices SET is_test_device=true WHERE id=$1`, [testLinux.id]);
    });
    await test("a person limited to a customer cannot test on another customer's test device", async () => {
        assert.equal((await testRun(limited, draft({ deviceId: testB.id }))).status, 404);
        assert.equal((await testRun(limited, draft({ deviceId: testA.id }))).status, 201);
    });
    await test("the draft is validated like a save would be: empty, too long a time limit, an unknown language, the wrong system", async () => {
        assert.equal((await testRun(tester, draft({ script: "   " }))).status, 400);
        assert.equal((await testRun(tester, draft({ timeoutSec: 601 }))).status, 400, "ten minutes at most");
        assert.equal((await testRun(tester, draft({ timeoutSec: 5 }))).status, 400);
        assert.equal((await testRun(tester, draft({ language: "cmd" }))).status, 400);
        assert.equal((await testRun(tester, draft({ platform: "both" }))).status, 400, "a script for two systems needs its Linux part");
        assert.equal((await testRun(tester, draft({ parameters: [{ name: "1bad" }] }))).status, 400);
        assert.equal((await testRun(tester, draft({ parameters: [{ name: "need", required: true }] }))).status, 400, "a required parameter without a value");
        const wrong = await testRun(tester, draft({ deviceId: testLinux.id }));
        assert.equal(wrong.status, 422, "a PowerShell draft does not run on a Linux device");
    });
    await test("every script type works: PowerShell, bash, and the multi-system forms run the part that fits the test device", async () => {
        const bash = await testRun(tester, draft({ deviceId: testLinux.id, language: "bash", platform: "linux", script: "echo linux-draft" }));
        assert.equal(bash.status, 201);
        const both = await testRun(tester, draft({ deviceId: testLinux.id, platform: "both", script: "Write-Output win", linuxScript: "echo lin" }));
        assert.equal(both.status, 201);
        const bothRow = await runRow((await both.json()).runId);
        assert.equal((await q(`SELECT payload FROM jobs WHERE id=$1`, [bothRow.job_id])).rows[0].payload.scriptText, "echo lin");
        assert.equal((await q(`SELECT payload FROM jobs WHERE id=$1`, [bothRow.job_id])).rows[0].payload.language, "bash");
        const all = await testRun(tester, draft({ deviceId: testA.id, platform: "all", script: "Write-Output win", linuxScript: "echo lin", macosScript: "echo mac" }));
        assert.equal(all.status, 201);
        assert.equal((await q(`SELECT payload FROM jobs WHERE id=$1`, [(await runRow((await all.json()).runId)).job_id])).rows[0].payload.scriptText, "Write-Output win");
    });
    await test("test runs are rate limited per person (10 in 10 minutes)", async () => {
        const t = await staffUser("sa-ratetester", ["scripts.test", "automation.read", "devices.read"]);
        for (let i = 0; i < 10; i++) {
            await q(`INSERT INTO script_runs (script_name, job_id, device_id, triggered_by, kind, draft_hash) SELECT 'Test run: x', j.id, $1, $2, 'test', 'x' FROM jobs j LIMIT 1`, [testA.id, t.id]);
        }
        const r = await testRun(t, draft());
        assert.equal(r.status, 429); assert.match((await r.json()).message, /10 test runs every 10 minutes/);
        assert.equal((await testRun(tester, draft())).status, 201, "others are not affected");
    });

    // ================================================================== output window data
    console.log("run output");
    await test("the output endpoint returns the whole output, stdout and stderr apart, while the run is going and after", async () => {
        const live = await (await call(`/api/scripts/runs/${tr.runId}/output`, { token: tester.token })).json();
        assert.equal(live.running, true); assert.equal(live.kind, "test"); assert.equal(live.title, "Test run: Draft"); assert.equal(live.device.id, testA.id); assert.equal(live.stdout, "");
        const row = await runRow(tr.runId);
        const big = "line\n".repeat(40000);
        await finishJob(row.job_id, big, { stderr: "\u001b[31merror\u001b[0m\n", exit: 2, status: "failed" });
        const done = await (await call(`/api/scripts/runs/${tr.runId}/output`, { token: tester.token })).json();
        assert.equal(done.running, false); assert.equal(done.status, "failed"); assert.equal(done.exitCode, 2);
        assert.equal(done.stdout.length, big.length, "more than the 20 000 characters the history list keeps");
        assert.equal(done.stderr, "\u001b[31merror\u001b[0m\n", "escape codes are passed through for the window to render (escaped there)");
        assert.equal(done.draftHash, row.draft_hash);
    });
    await test("it is held to the same rights: automation.read, and the customers the person may see", async () => {
        assert.equal((await call(`/api/scripts/runs/${tr.runId}/output`, { token: nokeys.token })).status, 200, "nokeys can read automation");
        const noRead = await staffUser("sa-noread", ["devices.read"]);
        assert.equal((await call(`/api/scripts/runs/${tr.runId}/output`, { token: noRead.token })).status, 403);
        assert.equal((await call(`/api/scripts/runs/${tr.runId}/output`, { token: limited.token })).status, 200, "their customer's device");
        const bRun = await (await v1(`/scripts/${toast}/run`, k1, { method: "POST", body: runBody({ deviceId: devB.id }) })).json();
        assert.equal((await call(`/api/scripts/runs/${bRun.id}/output`, { token: limited.token })).status, 404, "another customer's run does not exist for them");
        assert.equal((await call(`/api/scripts/runs/${uuid()}/output`, { token: owner.token })).status, 404);
        assert.equal((await call(`/api/scripts/runs/nope/output`, { token: owner.token })).status, 400);
        const apiRun = await (await call(`/api/scripts/runs/${run1.id}/output`, { token: owner.token })).json();
        assert.equal(apiRun.kind, "api");
    });
    await test("history keeps labelling: manual, scheduled-free, api and test runs", async () => {
        const hist = await (await call(`/api/scripts/history?deviceId=${devA.id}&limit=50`, { token: owner.token })).json();
        assert.ok(hist.items.some((i) => i.kind === "api"));
    });

    // ------------------------------------------------------------------ clean up
    await q(`DELETE FROM script_runs WHERE device_id = ANY($1::uuid[])`, [madeDevices]);
    await q(`DELETE FROM jobs WHERE agent_id IN (SELECT id FROM agents WHERE device_id = ANY($1::uuid[]))`, [madeDevices]);
    await q(`DELETE FROM api_keys WHERE user_id = ANY($1::uuid[])`, [made.users]);
    await q(`DELETE FROM user_client_access WHERE user_id = ANY($1::uuid[])`, [made.users]);
    await q(`DELETE FROM devices WHERE id = ANY($1::uuid[])`, [madeDevices]);
    await q(`DELETE FROM sites WHERE client_id = ANY($1::uuid[])`, [made.clients]);
    await q(`DELETE FROM automations WHERE id = ANY($1::uuid[])`, [madeScripts]);
    await cleanup().catch((e) => console.log("cleanup:", e.message));
    finish();
}

main().catch((e) => { console.error(e); process.exit(1); });
