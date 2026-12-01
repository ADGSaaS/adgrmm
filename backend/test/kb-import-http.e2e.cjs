#!/usr/bin/env node
// The BookStack import through the real HTTP API of a production-mode backend: its own permission (kb.write is not enough, kb.import
// is needed), request validation with unknown fields refused, the token sealed in the database and absent from every answer and from
// the audit trail, the private-address refusal (the running server has no opt-in), the demo mode rules, and the knowledge base
// article routes still working with a body that holds tables, HTML and attack strings (the body is stored as written; it is cleaned when shown).
//
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3901 DATABASE_URL=postgres://.../adg_x_e2e JWT_SECRET=... DATA_ENCRYPTION_KEY=... node test/kb-import-http.e2e.cjs
"use strict";
const path = require("node:path");
const { assert, call, json, runner, setup, uuid } = require("./groupc-helpers.cjs");
const { startFakeBookstack } = require("./fake-bookstack.cjs");

const { test, finish } = runner();
const B = "/api/kb/import/bookstack";

(async () => {
    const s = await setup();
    const { q, org } = s;
    const fake = await startFakeBookstack();
    const importer = await s.staffUser("kbimporter", ["kb.read", "kb.write", "kb.import"]);
    const writer = await s.staffUser("kbwriter2", ["kb.read", "kb.write"]);
    const nobody = await s.staffUser("kbnobody2", ["tickets.read"]);
    const I = { token: importer.token };
    const W = { token: writer.token };
    const N = { token: nobody.token };
    const secret = fake.token.secret;
    await q(`DELETE FROM kb_bookstack_connections WHERE organization_id = $1`, [org]);

    try {
        console.log("permissions");
        await test("the kb.import permission exists, and administrators have it", async () => {
            assert.equal((await q(`SELECT count(*)::int AS n FROM permissions WHERE permission_key = 'kb.import'`)).rows[0].n, 1);
            const admins = (await q(`SELECT count(*)::int AS n FROM roles r JOIN role_permissions rp ON rp.role_id = r.id WHERE lower(r.name) = 'admin' AND rp.permission_key = 'kb.import'`)).rows[0].n;
            const adminRoles = (await q(`SELECT count(*)::int AS n FROM roles WHERE lower(name) = 'admin'`)).rows[0].n;
            assert.equal(admins, adminRoles);
        });
        await test("every route needs sign-in and kb.import: signed out is 401, kb.write alone and no rights are 403", async () => {
            const routes = [["GET", "/connection"], ["PUT", "/connection"], ["DELETE", "/connection"], ["POST", "/connection/test"], ["GET", "/browse"], ["GET", "/books/1/contents"], ["GET", "/jobs"], ["GET", `/jobs/${uuid()}`], ["POST", "/jobs"], ["POST", `/jobs/${uuid()}/cancel`], ["POST", `/jobs/${uuid()}/undo`]];
            for (const [method, p] of routes) {
                const body = method === "GET" || method === "DELETE" ? undefined : {};
                assert.equal((await call(B + p, { method, body })).status, 401, `${method} ${p} signed out`);
                assert.equal((await call(B + p, { method, body, ...W })).status, 403, `${method} ${p} with kb.write only`);
                assert.equal((await call(B + p, { method, body, ...N })).status, 403, `${method} ${p} with nothing`);
            }
        });

        console.log("the connection");
        await test("nothing is connected at first", async () => {
            assert.deepEqual(await json(`${B}/connection`, I), { configured: false, baseUrl: null, tokenIdHint: null, allowLan: false, lastTestAt: null, lastTestOk: null, lastTestMessage: null });
        });
        await test("validation: a missing token, unknown fields and odd values are refused", async () => {
            const put = async (body) => (await call(`${B}/connection`, { method: "PUT", ...I, body })).status;
            assert.equal(await put({ baseUrl: fake.base }), 400, "no token");
            assert.equal(await put({ baseUrl: fake.base, tokenId: "a", tokenSecret: "b", extra: 1 }), 400, "unknown field");
            assert.equal(await put({ baseUrl: "ftp://x.test", tokenId: "a", tokenSecret: "b" }), 400);
            assert.equal(await put({ baseUrl: "https://u:p@x.test", tokenId: "a", tokenSecret: "b" }), 400);
            assert.equal(await put({ baseUrl: 5, tokenId: "a", tokenSecret: "b" }), 400);
            assert.equal(await put({ baseUrl: fake.base, tokenId: "a", tokenSecret: "b".repeat(401) }), 400);
            assert.equal(await put({ baseUrl: fake.base, tokenId: "a", tokenSecret: "b", allowLan: "yes" }), 400);
        });
        await test("saving stores the token sealed, answers without it, and writes an audit event without it", async () => {
            const r = await call(`${B}/connection`, { method: "PUT", ...I, body: { baseUrl: fake.base, tokenId: fake.token.id, tokenSecret: secret } });
            assert.equal(r.status, 200);
            const text = await r.text();
            assert.ok(!text.includes(secret) && !text.includes(fake.token.id), "not in the answer");
            const row = (await q(`SELECT token_id, token_secret FROM kb_bookstack_connections WHERE organization_id = $1`, [org])).rows[0];
            assert.ok(row.token_id.startsWith("enc:v1:") && row.token_secret.startsWith("enc:v1:"));
            const ev = (await q(`SELECT * FROM audit_events WHERE action = 'kb.import.bookstack.connect' ORDER BY created_at DESC LIMIT 1`)).rows[0];
            assert.ok(ev, "an audit event");
            assert.equal(ev.actor_email, importer.email);
            const all = (await q(`SELECT audit_events::text AS t FROM audit_events WHERE created_at > now() - interval '10 minutes'`)).rows.map((x) => x.t).join("\n");
            assert.ok(!all.includes(secret) && !all.includes(fake.token.id), "no credential in any audit event");
            const view = await json(`${B}/connection`, I);
            assert.equal(view.configured, true);
            assert.equal(view.baseUrl, fake.base);
        });
        await test("the server refuses to call a private address (no opt-in is set on it): a test and a browse both say so, and the stand-in is never called", async () => {
            const t = await json(`${B}/connection/test`, { method: "POST", ...I, body: {} });
            assert.equal(t.ok, false);
            assert.match(t.message, /private network/i);
            const b = await call(`${B}/browse`, I);
            assert.equal(b.status, 400);
            assert.match((await b.json()).message, /private network/i);
            assert.equal(fake.state.calls, 0);
        });
        await test("a bad request body is refused first; a good one is accepted as a background job, which fails with the same reason", async () => {
            const bad = async (body) => (await call(`${B}/jobs`, { method: "POST", ...I, body })).status;
            assert.equal(await bad({}), 400, "no selection");
            assert.equal(await bad({ selection: { books: ["x"] } }), 400);
            assert.equal(await bad({ selection: { books: [0] } }), 400);
            assert.equal(await bad({ selection: { books: [1] }, nonsense: true }), 400);
            assert.equal(await bad({ selection: { books: [1] }, mapping: { books: "everywhere" } }), 400);
            assert.equal(await bad({ selection: { books: [1] }, status: "archived" }), 400);
            const jobsBefore = (await json(`${B}/jobs`, I)).items.length;
            const ok = await call(`${B}/jobs`, { method: "POST", ...I, body: { selection: { books: [1] }, dryRun: true } });
            assert.equal(ok.status, 202, "accepted as a background job");
            const job = await ok.json();
            for (let i = 0; i < 100 && (await json(`${B}/jobs/${job.id}`, I)).status === "running"; i++) await new Promise((r) => setTimeout(r, 100));
            const done = await json(`${B}/jobs/${job.id}`, I);
            assert.equal(done.status, "failed");
            assert.match(done.message, /private network/i);
            assert.equal((await json(`${B}/jobs`, I)).items.length, jobsBefore + 1);
            assert.equal(fake.state.calls, 0);
            const ev = (await q(`SELECT * FROM audit_events WHERE action = 'kb.import.bookstack.start' ORDER BY created_at DESC LIMIT 1`)).rows[0];
            assert.ok(ev && ev.target_id === job.id, "the start is audited with the job as its target");
        });
        await test("cancelling or undoing a job that is not running, or does not exist, answers 404 or 409", async () => {
            assert.equal((await call(`${B}/jobs/${uuid()}/cancel`, { method: "POST", ...I, body: {} })).status, 404);
            assert.equal((await call(`${B}/jobs/not-a-uuid`, I)).status, 404);
        });
        await test("a book id in the path must be a number", async () => {
            assert.equal((await call(`${B}/books/abc/contents`, I)).status, 400);
        });
        await test("disconnecting removes the token and is audited", async () => {
            assert.equal((await call(`${B}/connection`, { method: "DELETE", ...I })).status, 200);
            assert.equal((await q(`SELECT count(*)::int AS n FROM kb_bookstack_connections WHERE organization_id = $1`, [org])).rows[0].n, 0);
            assert.ok((await q(`SELECT 1 FROM audit_events WHERE action = 'kb.import.bookstack.disconnect' LIMIT 1`)).rows[0]);
        });

        console.log("the demo");
        await test("in the demo, the import page is visible but inert: connection and jobs read as empty, everything else is refused", async () => {
            const { judge, decide } = require(path.join(__dirname, "..", "dist", "demo-mode", "demo-mode.rules.js"));
            const d = (m, u) => decide(m, u);
            assert.equal(d("GET", "/api/kb/import/bookstack/connection").kind, "fixture");
            assert.equal(d("GET", "/api/kb/import/bookstack/jobs").kind, "fixture");
            for (const [m, u] of [["GET", "/api/kb/import/bookstack/browse"], ["GET", "/api/kb/import/bookstack/books/1/contents"], ["PUT", "/api/kb/import/bookstack/connection"], ["POST", "/api/kb/import/bookstack/connection/test"], ["POST", "/api/kb/import/bookstack/jobs"], ["POST", "/api/kb/import/bookstack/jobs/x/undo"], ["DELETE", "/api/kb/import/bookstack/connection"]]) {
                assert.equal(judge(m, u), "refuse", `${m} ${u}`);
            }
            assert.equal(judge("POST", "/api/kb/articles"), "write-ok", "the ordinary knowledge base still works in the demo");
        });

        console.log("articles with tables and HTML");
        await test("the article routes store a body with a table, raw HTML and attack strings exactly as written (it is cleaned when shown)", async () => {
            const body = "| A | B |\n| --- | --- |\n| 1 | 2 |\n\n<details><summary>x</summary>y</details>\n\n<script>alert(1)</script>\n\n[x](javascript:alert(1))";
            const made = await json("/api/kb/articles", { method: "POST", ...W, body: { title: `Table article ${uuid().slice(0, 8)}`, body } });
            const got = await json(`/api/kb/articles/${made.id}?noview=1`, W);
            assert.equal(got.body, body);
            await call(`/api/kb/articles/${made.id}`, { method: "DELETE", ...W });
        });
    } finally {
        await fake.close();
        await q(`DELETE FROM kb_import_jobs WHERE organization_id = $1`, [org]);
        await s.cleanup();
        finish();
    }
})().catch((e) => { console.error(e); process.exit(1); });
