#!/usr/bin/env node
// Single sign-on sessions kept in step with the identity provider, over HTTP against a running backend, a stand-in provider
// (test/fake-oidc.cjs) and the e2e database: the middleware and guard answering a session the provider ended, the lazy re-check on a
// request, the public back-channel and front-channel logout routes, sockets dropped, the administrator's view, and the logout redirect.
// A stand-in, not a real Microsoft Entra ID tenant.
//
//   PORT=3901 NODE_ENV=production FRONTEND_ORIGINS=http://console.test node dist/main.js
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3901 CONSOLE_ORIGIN=http://console.test DATABASE_URL=... JWT_SECRET=... \
//   DATA_ENCRYPTION_KEY=... node test/sso-session-http.e2e.cjs
//
// It writes test rows, so it refuses any database whose name lacks "e2e". It uses the single sign-on settings of the default organization.
"use strict";
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const path = require("node:path");
const { Client } = require("pg");
const jwt = require("jsonwebtoken");
const WebSocket = require("ws");
const { startFakeOidc } = require("./fake-oidc.cjs");

const BASE = process.env.BASE_URL || "http://127.0.0.1:3901";
const CONSOLE_ORIGIN = process.env.CONSOLE_ORIGIN || "http://console.test";
const DB_URL = process.env.DATABASE_URL || "";
const SECRET = process.env.JWT_SECRET || "";
const COOKIE = process.env.AUTH_COOKIE_NAME || "auth_token";
const DIST = process.env.ADG_DIST || path.join(__dirname, "..", "dist");

if (process.env.ADG_E2E_ALLOW !== "1" || !/e2e/.test(new URL(DB_URL).pathname) || !SECRET) {
    console.error("Refusing to run: set ADG_E2E_ALLOW=1, JWT_SECRET, and a DATABASE_URL naming an e2e database.");
    process.exit(2);
}

const { encryptSecret } = require(path.join(DIST, "common", "secret-box.js"));
const uuid = () => crypto.randomUUID();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0;
const failures = [];
async function test(name, fn) {
    try { await fn(); passed++; console.log(`  ok    ${name}`); } catch (e) { failures.push(name); console.log(`  FAIL  ${name}\n        ${e?.stack ?? e}`); }
}

const call = (p, { method = "GET", token, body, form, headers = {}, redirect } = {}) =>
    fetch(`${BASE}${p}`, {
        method,
        redirect,
        headers: {
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            ...(form ? { "content-type": "application/x-www-form-urlencoded" } : {}),
            ...(token ? { cookie: `${COOKIE}=${token}` } : {}),
            ...headers,
        },
        body: form ? new URLSearchParams(form).toString() : body !== undefined ? JSON.stringify(body) : undefined,
    });

async function main() {
    const db = new Client({ connectionString: DB_URL });
    await db.connect();
    const q = (sql, params) => db.query(sql, params);
    const idp = await startFakeOidc({ port: Number(process.env.FAKE_OIDC_PORT || 0) });
    const org = (await q(`INSERT INTO organizations (name, slug) VALUES ('Default Organization','default') ON CONFLICT (slug) DO UPDATE SET slug = EXCLUDED.slug RETURNING id`)).rows[0].id;
    const created = [];

    const setConfig = async (over = {}) => {
        const c = { enabled: true, sync: true, check: 15, maxAge: 0, outage: 60, endRedirect: false, ...over };
        await q(
            `INSERT INTO sso_config (organization_id, enabled, issuer, client_id, client_secret, scopes, session_sync_enabled, session_check_mins, session_max_age_mins, session_outage_mins, end_session_redirect)
             VALUES ($1,$2,$3,$4,$5,'openid email profile',$6,$7,$8,$9,$10)
             ON CONFLICT (organization_id) DO UPDATE SET enabled=$2, issuer=$3, client_id=$4, client_secret=$5, scopes='openid email profile', session_sync_enabled=$6, session_check_mins=$7, session_max_age_mins=$8, session_outage_mins=$9, end_session_redirect=$10`,
            [org, c.enabled, idp.base, idp.clientId, encryptSecret(idp.clientSecret), c.sync, c.check, c.maxAge, c.outage, c.endRedirect]
        );
    };

    /** A person with a console session. With `idpBacked`, the session is a single sign-on one and remembers the provider side. */
    async function person(label, { idpBacked = false, refresh, permissions = [] } = {}) {
        const id = uuid();
        const email = `${label}-${id}@example.test`;
        await q(`INSERT INTO users (id, organization_id, email, first_name, last_name, status, password_hash) VALUES ($1,$2,$3,'E2E',$4,'active','x')`, [id, org, email, label]);
        if (permissions.length) {
            const role = uuid();
            await q(`INSERT INTO roles (id, organization_id, scope, name) VALUES ($1,$2,'organization',$3)`, [role, org, `e2e-${label}-${id}`]);
            for (const p of permissions) await q(`INSERT INTO role_permissions (role_id, permission_key) VALUES ($1,$2) ON CONFLICT DO NOTHING`, [role, p]);
            await q(`INSERT INTO user_roles (user_id, role_id) VALUES ($1,$2)`, [id, role]);
        }
        created.push(id);
        const sid = `sid-${uuid()}`;
        const sub = `sub-${id}`;
        const session = async ({ rt = refresh, due = false } = {}) => {
            const jti = uuid();
            await q(`INSERT INTO sessions (id, user_id, refresh_token, idp_backed) VALUES ($1,$2,$3,$4)`, [jti, id, jti, idpBacked]);
            if (idpBacked) {
                const mySid = `${sid}-${jti.slice(0, 4)}`;
                if (rt) await idpSeed(rt, sub, mySid, email);
                await q(
                    `INSERT INTO sso_sessions (session_id, organization_id, issuer, subject, sid, id_token_exp, refresh_token, last_checked_at, next_check_at, last_result)
                     VALUES ($1,$2,$3,$4,$5, now() + interval '1 hour', $6, now(), $7, 'signed_in')`,
                    [jti, org, idp.base, sub, mySid, rt ? encryptSecret(rt) : null, due ? new Date(Date.now() - 60_000) : new Date(Date.now() + 15 * 60_000)]
                );
                return { jti, sid: mySid, token: jwt.sign({ sub: id, email, jti }, SECRET, { expiresIn: "1h" }) };
            }
            return { jti, sid: null, token: jwt.sign({ sub: id, email, jti }, SECRET, { expiresIn: "1h" }) };
        };
        return { id, email, sub, session, ...(await session()) };
    }
    // The provider must honour a refresh token we planted: register it by running a code exchange for it.
    async function idpSeed(rt, sub, sid, email) {
        const verifier = crypto.randomBytes(32).toString("base64url");
        const code = idp.issueCode({ sub, sid, email, email_verified: true }, { nonce: "n", challenge: crypto.createHash("sha256").update(verifier).digest("base64url"), refreshToken: rt });
        const r = await fetch(`${idp.base}/token`, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded" },
            body: new URLSearchParams({ grant_type: "authorization_code", code, client_id: idp.clientId, client_secret: idp.clientSecret, code_verifier: verifier, redirect_uri: "x" }),
        });
        assert.equal(r.status, 200);
    }
    const me = (token) => call("/api/auth/me", { token });
    const rowOf = async (jti) => (await q(`SELECT revoked_at, end_reason FROM sessions WHERE id = $1`, [jti])).rows[0];

    try {
        await setConfig();

        console.log("the middleware and guard answer a session the provider ended");
        await test("a single sign-on session works, and the people with a local session are unaffected by it", async () => {
            const a = await person("sso-ok", { idpBacked: true, refresh: `rt-${uuid()}` });
            const l = await person("local-ok");
            assert.equal((await me(a.token)).status, 200);
            assert.equal((await me(l.token)).status, 200);
        });

        await test("back-channel logout: a valid token ends the session; the next request is told so, with the message and code", async () => {
            const a = await person("bc-ok", { idpBacked: true, refresh: `rt-${uuid()}` });
            const b = await person("bc-other", { idpBacked: true, refresh: `rt-${uuid()}` });
            const token = idp.logoutToken({ sid: a.sid });
            const r = await call("/api/auth/sso/logout/backchannel", { method: "POST", form: { logout_token: token } });
            assert.equal(r.status, 200);
            assert.equal(await r.text(), "", "a minimal body");
            assert.match(r.headers.get("cache-control") || "", /no-store/);
            const next = await me(a.token);
            assert.equal(next.status, 401);
            const body = await next.json();
            assert.equal(body.code, "idp_session_ended");
            assert.equal(body.message, "Your organisation's sign-in session ended. Please sign in again.");
            assert.equal((await rowOf(a.jti)).end_reason, "idp_session_ended");
            assert.equal((await me(b.token)).status, 200, "someone else's session is untouched");
            const audit = (await q(`SELECT details FROM audit_events WHERE action = 'auth.sso.session_ended' AND target_id = $1`, [a.jti])).rows;
            assert.equal(audit.length, 1);
            assert.equal(audit[0].details.reason, "IdP session ended");
            assert.ok(!JSON.stringify(audit[0].details).includes("rt-"));
        });

        await test("back-channel logout: refusals are all the same minimal 400, and a replayed token is refused", async () => {
            const a = await person("bc-bad", { idpBacked: true, refresh: `rt-${uuid()}` });
            const bad = [
                idp.logoutToken({ sid: a.sid }, { key: idp.otherKey }),
                idp.logoutToken({ sid: a.sid }, { aud: "someone-else" }),
                idp.logoutToken({ sid: a.sid }, { omit: ["events"] }),
                "garbage-that-is-not-a-token",
            ];
            for (const t of bad) {
                const r = await call("/api/auth/sso/logout/backchannel", { method: "POST", form: { logout_token: t } });
                assert.equal(r.status, 400);
                assert.deepEqual(await r.json(), { error: "invalid_request" });
            }
            assert.equal((await call("/api/auth/sso/logout/backchannel", { method: "POST", form: {} })).status, 400);
            assert.equal((await call("/api/auth/sso/logout/backchannel", { method: "POST", body: {} })).status, 400);
            assert.equal((await me(a.token)).status, 200, "none of those ended it");
            const good = idp.logoutToken({ sid: a.sid });
            assert.equal((await call("/api/auth/sso/logout/backchannel", { method: "POST", form: { logout_token: good } })).status, 200);
            const replay = await call("/api/auth/sso/logout/backchannel", { method: "POST", form: { logout_token: good } });
            assert.equal(replay.status, 400);
        });

        await test("front-channel logout: the provider's session id ends that session; always a bare 200", async () => {
            const a = await person("fc", { idpBacked: true, refresh: `rt-${uuid()}` });
            const unknown = await call(`/api/auth/sso/logout/frontchannel?iss=${encodeURIComponent(idp.base)}&sid=nope`);
            assert.equal(unknown.status, 200);
            assert.equal(await unknown.text(), "");
            const wrongIss = await call(`/api/auth/sso/logout/frontchannel?iss=${encodeURIComponent("https://evil.example")}&sid=${a.sid}`);
            assert.equal(wrongIss.status, 200);
            assert.equal((await me(a.token)).status, 200, "a wrong issuer ends nothing");
            const r = await call(`/api/auth/sso/logout/frontchannel?iss=${encodeURIComponent(idp.base)}&sid=${a.sid}`);
            assert.equal(r.status, 200);
            assert.equal(await r.text(), "");
            assert.equal((await me(a.token)).status, 401);
        });

        await test("a socket opened with a session closes when the provider ends that session", async () => {
            const a = await person("ws", { idpBacked: true, refresh: `rt-${uuid()}` });
            const ws = new WebSocket(`${BASE.replace(/^http/, "ws")}/ws`, { headers: { cookie: `${COOKIE}=${a.token}`, origin: CONSOLE_ORIGIN } });
            const welcome = await new Promise((resolve, reject) => {
                ws.on("message", (d) => { try { const m = JSON.parse(String(d)); if (m.t === "welcome") resolve(m); } catch { /* ignore */ } });
                ws.on("error", reject);
                ws.on("close", () => reject(new Error("closed before welcome")));
                setTimeout(() => reject(new Error("no welcome")), 8000);
            });
            assert.equal(welcome.userId, a.id);
            const closed = new Promise((resolve) => ws.on("close", (code) => resolve(code)));
            const r = await call("/api/auth/sso/logout/backchannel", { method: "POST", form: { logout_token: idp.logoutToken({ sid: a.sid }) } });
            assert.equal(r.status, 200);
            const code = await Promise.race([closed, sleep(6000).then(() => "still open")]);
            assert.equal(code, 4401);
        });

        console.log("the re-check on a request");
        await test("a session whose interval has passed is checked on the next request: rotated token stored, request goes on", async () => {
            const rt = `rt-${uuid()}`;
            const a = await person("lazy-ok", { idpBacked: true, refresh: rt });
            idp.state.refreshCalls.length = 0;
            assert.equal((await me(a.token)).status, 200);
            assert.equal(idp.state.refreshCalls.length, 0, "not due: the provider is not asked");
            // The server remembers when it last looked for up to half a minute, so a new session is made for the due one.
            const due = await a.session({ rt: `rt-${uuid()}`, due: true });
            idp.state.refreshCalls.length = 0;
            assert.equal((await me(due.token)).status, 200);
            assert.equal(idp.state.refreshCalls.length, 1);
            const stored = (await q(`SELECT refresh_token, last_result FROM sso_sessions WHERE session_id = $1`, [due.jti])).rows[0];
            assert.equal(stored.last_result, "ok");
            assert.ok(stored.refresh_token.startsWith("enc:v1:"));
        });

        await test("a revoked grant at the provider ends the session on the next request (the Entra \"revoke sessions\" case)", async () => {
            const a = await person("lazy-revoked", { idpBacked: true, refresh: `rt-${uuid()}`, });
            const due = await a.session({ rt: `rt-${uuid()}`, due: true });
            idp.state.refreshMode = "aadsts";
            idp.state.aadsts = "50173";
            const r = await me(due.token);
            idp.state.refreshMode = "ok";
            assert.equal(r.status, 401);
            const body = await r.json();
            assert.equal(body.code, "idp_session_ended");
            assert.equal((await rowOf(due.jti)).end_reason, "idp_session_ended");
            // And it stays ended, with the same message.
            const again = await me(due.token);
            assert.equal(again.status, 401);
            assert.equal((await again.json()).code, "idp_session_ended");
            // An ordinary API route says the same.
            const api = await call("/api/admin/sessions", { token: due.token });
            assert.equal(api.status, 401);
        });

        await test("a provider outage lets the person keep working; after the window the session ends as an IdP check failed", async () => {
            const a = await person("lazy-outage", { idpBacked: true, refresh: `rt-${uuid()}` });
            const fresh = await a.session({ rt: `rt-${uuid()}`, due: true });
            const stale = await a.session({ rt: `rt-${uuid()}`, due: true });
            await q(`UPDATE sso_sessions SET first_failure_at = now() - interval '2 hours' WHERE session_id = $1`, [stale.jti]);
            idp.state.refreshMode = "unavailable";
            assert.equal((await me(fresh.token)).status, 200, "the first failed check fails open");
            const due = stale;
            const r = await me(due.token);
            idp.state.refreshMode = "ok";
            assert.equal(r.status, 401);
            assert.equal((await r.json()).code, "idp_session_ended");
            assert.equal((await rowOf(due.jti)).end_reason, "idp_check_failed");
        });

        await test("the setting off changes nothing: a revoked provider grant does not end a session", async () => {
            await setConfig({ sync: false });
            const a = await person("off", { idpBacked: true, refresh: `rt-${uuid()}` });
            const due = await a.session({ rt: `rt-${uuid()}`, due: true });
            idp.state.refreshMode = "invalid_grant";
            idp.state.refreshCalls.length = 0;
            assert.equal((await me(due.token)).status, 200);
            assert.equal(idp.state.refreshCalls.length, 0);
            // The logout routes are quiet too.
            const r = await call("/api/auth/sso/logout/backchannel", { method: "POST", form: { logout_token: idp.logoutToken({ sid: due.sid }) } });
            assert.equal(r.status, 400);
            assert.equal((await me(due.token)).status, 200);
            idp.state.refreshMode = "ok";
            await setConfig();
        });

        await test("a local session is unaffected whatever the provider says", async () => {
            const l = await person("local-calm");
            idp.state.refreshMode = "invalid_grant";
            for (let i = 0; i < 3; i++) assert.equal((await me(l.token)).status, 200);
            idp.state.refreshMode = "ok";
            assert.equal((await rowOf(l.jti)).revoked_at, null);
        });

        console.log("the administrator's view and signing out");
        await test("Administration > Single sign-on shows the settings, the URLs to register and the counts, and no token", async () => {
            const admin = await person("admin", { permissions: ["settings.read", "settings.write", "users.read", "users.write"] });
            const r = await call("/api/admin/sso", { token: admin.token });
            assert.equal(r.status, 200);
            const text = await r.text();
            const j = JSON.parse(text);
            assert.equal(j.sessionSyncEnabled, true);
            assert.equal(j.sessionCheckMins, 15);
            assert.equal(j.sessionOutageMins, 60);
            assert.equal(j.logoutUrls.frontChannel, `${BASE}/api/auth/sso/logout/frontchannel`);
            assert.equal(j.logoutUrls.backChannel, `${BASE}/api/auth/sso/logout/backchannel`);
            assert.ok(j.sessionStats.activeSessions >= 1);
            assert.ok(j.sessionStats.endedByProvider24h >= 1);
            assert.ok(!text.includes("enc:v1:") && !/rt-[0-9a-f]{8}/.test(text) && !text.includes(idp.clientSecret));
            // Saving the new fields works (production validation included), and bad ones are refused.
            const put = await call("/api/admin/sso", { method: "PUT", token: admin.token, body: { sessionCheckMins: 30, sessionMaxAgeMins: 480, sessionOutageMins: 30, endSessionRedirect: true } });
            assert.equal(put.status, 200);
            const saved = await put.json();
            assert.deepEqual([saved.sessionCheckMins, saved.sessionMaxAgeMins, saved.sessionOutageMins, saved.endSessionRedirect], [30, 480, 30, true]);
            assert.equal((await call("/api/admin/sso", { method: "PUT", token: admin.token, body: { sessionCheckMins: 2 } })).status, 400);
            // The session list shows which sessions are provider-backed and when they were last checked.
            const list = await (await call("/api/admin/sessions?limit=200", { token: admin.token })).json();
            const mine = list.items.filter((s) => s.idpBacked);
            assert.ok(mine.length > 0 && mine.every((s) => "idpCheckedAt" in s));
            assert.ok(list.items.some((s) => s.idpBacked === false));
            await setConfig();
        });

        await test("signing out of ADG goes on to the provider only when the setting is on", async () => {
            const a = await person("logout", { idpBacked: true, refresh: `rt-${uuid()}` });
            const plain = await call("/api/auth/logout", { method: "POST", token: a.token, headers: { origin: CONSOLE_ORIGIN } });
            assert.equal(plain.status, 201);
            assert.deepEqual(await plain.json(), { ok: true });
            await setConfig({ endRedirect: true });
            const b = await person("logout2", { idpBacked: true, refresh: `rt-${uuid()}` });
            const r = await call("/api/auth/logout", { method: "POST", token: b.token, headers: { origin: CONSOLE_ORIGIN } });
            const j = await r.json();
            const u = new URL(j.redirect);
            assert.equal(u.origin + u.pathname, `${idp.base}/logout`);
            assert.equal(u.searchParams.get("post_logout_redirect_uri"), `${CONSOLE_ORIGIN}/login`);
            assert.equal((await rowOf(b.jti)).end_reason, null, "an ordinary sign-out is not an IdP end");
            assert.ok((await rowOf(b.jti)).revoked_at);
            // An origin that is not a console origin is never put in the redirect.
            const c = await person("logout3", { idpBacked: true, refresh: `rt-${uuid()}` });
            const evil = await (await call("/api/auth/logout", { method: "POST", token: c.token, headers: { origin: "http://evil.test" } })).json();
            assert.ok(!evil.redirect || !new URL(evil.redirect).searchParams.get("post_logout_redirect_uri"));
            await setConfig();
        });

        await test("the sign-in asks for offline_access only while the setting is on", async () => {
            const on = await call("/api/auth/sso/start?returnTo=" + encodeURIComponent(`${CONSOLE_ORIGIN}/`), { redirect: "manual" });
            assert.equal(on.status, 302);
            assert.match(new URL(on.headers.get("location")).searchParams.get("scope"), /offline_access/);
            await setConfig({ sync: false });
            const off = await call("/api/auth/sso/start?returnTo=" + encodeURIComponent(`${CONSOLE_ORIGIN}/`), { redirect: "manual" });
            assert.ok(!/offline_access/.test(new URL(off.headers.get("location")).searchParams.get("scope")));
            await setConfig();
        });

        await test("the public logout routes are rate limited", async () => {
            let limited = 0;
            for (let i = 0; i < 70; i++) {
                const r = await call("/api/auth/sso/logout/backchannel", { method: "POST", form: { logout_token: "x" } });
                if (r.status === 429) limited++;
            }
            assert.ok(limited > 0, "a flood is refused");
            const f = await call("/api/auth/sso/logout/frontchannel");
            assert.equal(f.status, 429);
        });
    } finally {
        await q(`DELETE FROM sso_logout_jtis WHERE issuer = $1`, [idp.base]);
        await q(`DELETE FROM sso_config WHERE organization_id = $1`, [org]);
        if (created.length) {
            await q(`DELETE FROM audit_events WHERE actor_user_id = ANY($1::uuid[])`, [created]);
            await q(`DELETE FROM users WHERE id = ANY($1::uuid[])`, [created]);
        }
        await idp.close();
        await db.end();
    }
    console.log(`\n${passed} passed, ${failures.length} failed`);
    process.exit(failures.length ? 1 : 0);
}
main().catch((e) => { console.error(e); process.exit(1); });
