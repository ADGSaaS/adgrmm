// Single sign-on sessions kept in step with the identity provider, against a stand-in provider (test/fake-oidc.cjs) and the test database:
// refresh and rotation, a revoked grant ending the session at once, outages failing open and then closed, the age cap, the setting being
// off, local sessions untouched, back-channel and front-channel logout, sockets dropped, and secrets sealed. A stand-in, not a real
// Microsoft Entra ID tenant.
//   ADG_E2E_ALLOW=1 DATABASE_URL=postgres://.../adg_e2e JWT_SECRET=... DATA_ENCRYPTION_KEY=... node test/sso-session.cjs
"use strict";
const path = require("node:path");
const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const { startFakeOidc } = require("./fake-oidc.cjs");
const dist = (p) => require(path.join(__dirname, "..", "dist", p));

if (process.env.ADG_E2E_ALLOW !== "1" || !/e2e/.test(process.env.DATABASE_URL || "")) {
    console.error("Refusing to run: set ADG_E2E_ALLOW=1 and a DATABASE_URL naming an e2e database.");
    process.exit(2);
}

let passed = 0, failed = 0;
async function check(name, fn) {
    try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.stack || e.message}`); }
}

// Everything the process prints is kept, so a test can prove a token never reached the logs.
const printed = [];
for (const stream of [process.stdout, process.stderr]) {
    const write = stream.write.bind(stream);
    stream.write = (chunk, ...rest) => { printed.push(String(chunk)); return write(chunk, ...rest); };
}

(async () => {
    const oidc = dist("auth/oidc.js");
    const idpLib = dist("auth/idp-session.service.js");
    const { PrismaService } = dist("storage/prisma.service.js");
    const { OrganizationContextService } = dist("storage/organization-context.service.js");
    const { SsoService } = dist("auth/sso.service.js");
    const { AuditService } = dist("audit/audit.service.js");
    const { UiSocketRegistry } = dist("common/ui-socket-registry.service.js");
    const { onSessionsEnded } = dist("auth/session-events.js");
    const { AuthRateLimiter } = dist("auth/auth-rate-limiter.service.js");
    const { decryptSecret } = dist("common/secret-box.js");

    // ---- Pure pieces ---------------------------------------------------------------------------------------------
    await check("the sign-in asks for a refresh token only when the setting is on (offline_access; Google uses access_type)", () => {
        assert.deepEqual(idpLib.loginRequest("https://login.microsoftonline.com/t/v2.0", "openid email profile", false), { scopes: "openid email profile", extra: {} });
        assert.deepEqual(idpLib.loginRequest("https://login.microsoftonline.com/t/v2.0", "openid email profile", true), { scopes: "openid email profile offline_access", extra: {} });
        assert.deepEqual(idpLib.loginRequest("https://x.example", "openid offline_access", true).scopes, "openid offline_access");
        assert.deepEqual(idpLib.loginRequest("https://accounts.google.com", "openid email", true), { scopes: "openid email", extra: { access_type: "offline", prompt: "consent" } });
    });
    await check("token endpoint answers are sorted into session ended and could not tell (Entra codes, outages, claims challenges)", () => {
        const c = oidc.classifyRefreshFailure;
        for (const code of ["50173", "700082", "70043", "50132", "50133", "70008", "53003", "50078"]) {
            assert.equal(c(400, { error: "invalid_grant", error_description: `AADSTS${code}: text\r\nTrace ID: x` }).kind, "ended", code);
        }
        assert.equal(c(400, { error: "invalid_grant", error_description: "AADSTS50173: expired" }).code, "50173");
        assert.equal(c(400, { error: "invalid_grant" }).kind, "ended");
        assert.equal(c(400, { error: "interaction_required" }).kind, "ended");
        assert.equal(c(400, { error: "login_required" }).kind, "ended");
        assert.equal(c(400, { error: "interaction_required", claims: "{}" }).kind, "ended", "a CAE claims challenge");
        assert.equal(c(503, {}).kind, "transient");
        assert.equal(c(500, { error: "server_error" }).kind, "transient");
        assert.equal(c(429, {}).kind, "transient");
        assert.equal(c(400, { error: "temporarily_unavailable" }).kind, "transient");
        assert.equal(c(400, { error: "invalid_grant", error_description: "AADSTS90033: transient" }).kind, "transient");
        assert.equal(c(401, { error: "invalid_client", error_description: "AADSTS7000222: secret expired" }).kind, "transient", "our own setup, not the person");
        assert.equal(c(400, { error: "invalid_scope" }).kind, "transient");
    });
    await check("the age cap, and the ID token lifetime when there is no refresh token", () => {
        const created = new Date("2026-01-01T00:00:00Z");
        const exp = new Date("2026-01-01T01:00:00Z");
        assert.equal(idpLib.hardEndOf({ createdAt: created, maxAgeMins: 0, hasRefresh: true, idTokenExp: exp }), null);
        assert.equal(idpLib.hardEndOf({ createdAt: created, maxAgeMins: 30, hasRefresh: true, idTokenExp: exp }).at.toISOString(), "2026-01-01T00:30:00.000Z");
        assert.equal(idpLib.hardEndOf({ createdAt: created, maxAgeMins: 0, hasRefresh: false, idTokenExp: exp }).why, "lifetime");
        const both = idpLib.hardEndOf({ createdAt: created, maxAgeMins: 480, hasRefresh: false, idTokenExp: exp });
        assert.equal(both.at.toISOString(), exp.toISOString(), "never longer than the provider's own lifetime");
        assert.equal(idpLib.hardEndOf({ createdAt: created, maxAgeMins: 30, hasRefresh: false, idTokenExp: exp }).why, "max_age");
    });

    // ---- The service, against the test database ------------------------------------------------------------------
    const prisma = new PrismaService();
    const orgs = new OrganizationContextService(prisma);
    const audit = new AuditService(prisma);
    const sso = new SsoService(prisma, orgs, { findUserById: async (id) => ({ id }) }, { assertCanAddTechnicians: async () => { } });
    const idpSvc = new idpLib.IdpSessionService(prisma, audit);
    const org = await orgs.getDefaultOrganizationId();
    const idp = await startFakeOidc();
    const stamp = Date.now().toString(36);
    const REDIRECT = "http://127.0.0.1:3901/api/auth/sso/callback";
    const madeUsers = [];
    const ended = [];
    const stopListening = onSessionsEnded((e) => ended.push(...e.sessionIds));

    const mkUser = async (n) => {
        const email = `${n}-${stamp}@ssosession.test`;
        const id = (await prisma.$queryRaw`INSERT INTO users (organization_id, email, password_hash, status) VALUES (${org}::uuid, ${email}, 'x', 'active'::user_status) RETURNING id::text AS id`)[0].id;
        madeUsers.push(id);
        return { id, email };
    };

    /** A complete single sign-on login: the redirect, the code exchange, the console session, and what is remembered about the provider. */
    async function login(user, { refresh, sid = `sid-${randomUUID()}`, idTokenExpiresIn = 3600, sub } = {}) {
        const url = new URL(await sso.start("http://localhost:3000/", REDIRECT));
        const code = idp.issueCode({ sub: sub ?? `sub-${user.id}`, email: user.email, email_verified: true, ...(sid ? { sid } : {}) }, {
            nonce: url.searchParams.get("nonce"), challenge: url.searchParams.get("code_challenge"), refreshToken: refresh, expiresIn: idTokenExpiresIn,
        });
        const res = await sso.finish(url.searchParams.get("state"), code, REDIRECT);
        const jti = randomUUID();
        await prisma.sessions.create({ data: { id: jti, user_id: user.id, refresh_token: jti } });
        await idpSvc.recordLogin(user.id, jti, res.idp);
        return { jti, sid, url, res };
    }
    const sessionRow = (jti) => prisma.sessions.findUnique({ where: { id: jti } });
    const idpRow = (jti) => prisma.sso_sessions.findUnique({ where: { session_id: jti } });
    /** Makes the next request count as the end of the interval. */
    const makeDue = async (jti) => {
        idpSvc.dueAt.clear();
        await prisma.sso_sessions.update({ where: { session_id: jti }, data: { next_check_at: new Date(Date.now() - 10_000) } });
    };
    const configure = (extra = {}) => sso.save(org, { issuer: idp.base, clientId: idp.clientId, clientSecret: idp.clientSecret, scopes: "openid email profile", enabled: true, ...extra });
    const auditRows = (jti) => prisma.audit_events.findMany({ where: { target_id: jti, action: "auth.sso.session_ended" } });
    const resetIdp = () => { idp.state.refreshMode = "ok"; idp.state.rotate = true; idp.state.idTokenOnRefresh = true; idp.state.refreshCalls.length = 0; idp.state.presented.length = 0; };

    try {
        await prisma.sso_config.deleteMany({ where: { organization_id: org } });

        await check("settings: defaults leave existing setups unchanged, and the limits are enforced", async () => {
            const saved = await configure({ enabled: false });
            assert.equal(saved.sessionSyncEnabled, false);
            assert.equal(saved.sessionCheckMins, 15);
            assert.equal(saved.sessionMaxAgeMins, 0);
            assert.equal(saved.sessionOutageMins, 60);
            assert.equal(saved.endSessionRedirect, false);
            await assert.rejects(() => sso.save(org, { sessionCheckMins: 4 }), /How often to check/);
            await assert.rejects(() => sso.save(org, { sessionCheckMins: 241 }), /How often to check/);
            await assert.rejects(() => sso.save(org, { sessionCheckMins: 5.5 }), /How often to check/);
            await assert.rejects(() => sso.save(org, { sessionMaxAgeMins: 10 }), /at least 15/);
            await assert.rejects(() => sso.save(org, { sessionMaxAgeMins: 99999 }), /maximum session age/);
            await assert.rejects(() => sso.save(org, { sessionOutageMins: -1 }), /outage/);
            const ok = await sso.save(org, { sessionCheckMins: 5, sessionMaxAgeMins: 15, sessionOutageMins: 0 });
            assert.deepEqual([ok.sessionCheckMins, ok.sessionMaxAgeMins, ok.sessionOutageMins], [5, 15, 0]);
            await sso.save(org, { sessionCheckMins: 15, sessionMaxAgeMins: 0, sessionOutageMins: 60 });
        });

        // ------------------------------------------------------------------ the setting is off
        const off = await mkUser("off");
        await check("setting off: no refresh token is asked for or kept, the session is flagged, and nothing is ever checked or ended", async () => {
            await configure({ enabled: true, sessionSyncEnabled: false });
            const url = new URL(await sso.start("http://localhost:3000/", REDIRECT));
            assert.equal(url.searchParams.get("scope"), "openid email profile", "no offline_access");
            const s = await login(off, { refresh: "rt-sent-anyway" });
            assert.equal((await sessionRow(s.jti)).idp_backed, true);
            const m = await idpRow(s.jti);
            assert.equal(m.issuer, idp.base);
            assert.equal(m.subject, `sub-${off.id}`);
            assert.equal(m.sid, s.sid);
            assert.ok(m.id_token_exp > new Date());
            assert.equal(m.refresh_token, null, "the provider sent one but the setting is off");
            await makeDue(s.jti);
            idp.state.refreshMode = "invalid_grant";
            assert.equal(await idpSvc.guard(s.jti), "ok");
            assert.equal((await idpSvc.sweep()).ended, 0);
            await prisma.sso_sessions.update({ where: { session_id: s.jti }, data: { id_token_exp: new Date(Date.now() - 3600_000), next_check_at: new Date(Date.now() - 10_000) } });
            idpSvc.dueAt.clear();
            assert.equal(await idpSvc.guard(s.jti), "ok", "not even a lapsed ID token ends it while the setting is off");
            assert.equal((await sessionRow(s.jti)).revoked_at, null);
            assert.equal(idp.state.refreshCalls.length, 0, "the provider was never asked");
            resetIdp();
            await prisma.sessions.update({ where: { id: s.jti }, data: { revoked_at: new Date() } });
        });

        await sso.save(org, { sessionSyncEnabled: true });

        // ------------------------------------------------------------------ refresh success and rotation
        const alice = await mkUser("alice");
        await check("setting on: the sign-in asks for offline_access, and the refresh token is kept sealed", async () => {
            const url = new URL(await sso.start("http://localhost:3000/", REDIRECT));
            assert.equal(url.searchParams.get("scope"), "openid email profile offline_access");
            const rt = `rt-secret-${randomUUID()}`;
            const s = await login(alice, { refresh: rt, idTokenExpiresIn: 1800 });
            const m = await idpRow(s.jti);
            assert.ok(m.refresh_token.startsWith("enc:v1:"), "sealed at rest");
            assert.ok(!m.refresh_token.includes(rt));
            assert.equal(decryptSecret(m.refresh_token), rt);
            assert.ok(m.token_expires_at > new Date());
            assert.ok(m.token_ext_expires_at > m.token_expires_at, "ext_expires_in is kept");
            assert.ok(m.next_check_at > new Date(), "the first check is an interval away");
            // Not due yet: nothing is asked.
            assert.equal(await idpSvc.guard(s.jti), "ok");
            assert.equal(idp.state.refreshCalls.length, 0);
            s.rt = rt;
            alice.first = s;
        });

        await check("refresh success: the provider is asked once per interval, and the rotated refresh token and new expiry are stored", async () => {
            const s = alice.first;
            const before = await idpRow(s.jti);
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ok");
            assert.equal(idp.state.refreshCalls.length, 1);
            assert.equal(idp.state.presented[0], s.rt);
            assert.match(idp.state.refreshCalls[0].scope, /offline_access/);
            const after = await idpRow(s.jti);
            assert.notEqual(after.refresh_token, before.refresh_token);
            const rotated = decryptSecret(after.refresh_token);
            assert.notEqual(rotated, s.rt);
            assert.ok(idp.honours(rotated) && !idp.honours(s.rt), "the old one is spent, the new one works");
            assert.equal(after.last_result, "ok");
            assert.equal(after.failures, 0);
            assert.ok(after.last_checked_at > before.last_checked_at);
            assert.ok(after.next_check_at > new Date());
            assert.ok(after.id_token_exp > before.id_token_exp, "the new ID token's expiry is stored");
            // Within the interval a second call asks nothing.
            idpSvc.dueAt.clear();
            assert.equal(await idpSvc.guard(s.jti), "ok");
            assert.equal(idp.state.refreshCalls.length, 1);
            // The rotated token keeps working next time.
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ok");
            assert.equal(idp.state.presented[1], rotated);
            assert.equal((await sessionRow(s.jti)).revoked_at, null);
            resetIdp();
        });

        await check("a refresh that returns no new refresh token keeps the one we have", async () => {
            const u = await mkUser("norotate");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            idp.state.rotate = false;
            const before = (await idpRow(s.jti)).refresh_token;
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ok");
            assert.equal((await idpRow(s.jti)).refresh_token, before);
            resetIdp();
        });

        await check("an ID token on refresh for a different person ends the session", async () => {
            const u = await mkUser("mixup");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            // The provider answers the refresh with a token for someone else.
            await prisma.sso_sessions.update({ where: { session_id: s.jti }, data: { subject: "someone-else" } });
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ended");
            assert.equal((await sessionRow(s.jti)).end_reason, "idp_session_ended");
            resetIdp();
        });

        // ------------------------------------------------------------------ revoked at the provider
        await check("invalid_grant ends the session at once: revoked, reason recorded, tokens dropped, audit entry, sockets told", async () => {
            const u = await mkUser("revoked");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            const registry = new UiSocketRegistry();
            const closed = [];
            const sock = { readyState: 1, OPEN: 1, close: (code, why) => closed.push([code, why]), send() { } };
            const other = { readyState: 1, OPEN: 1, close: () => closed.push(["other"]), send() { } };
            registry.add(u.id, sock, s.jti);
            registry.add(u.id, other, randomUUID());
            idp.state.refreshMode = "invalid_grant";
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ended");
            const row = await sessionRow(s.jti);
            assert.ok(row.revoked_at);
            assert.equal(row.end_reason, "idp_session_ended");
            const m = await idpRow(s.jti);
            assert.equal(m.refresh_token, null);
            assert.equal(m.id_token_hint, null);
            const events = await auditRows(s.jti);
            assert.equal(events.length, 1);
            assert.equal(events[0].details.reason, "IdP session ended");
            assert.equal(events[0].actor_user_id, u.id);
            assert.deepEqual(closed, [[4401, "Session ended"]], "the socket opened with that session is dropped, the other stays");
            assert.ok(ended.includes(s.jti));
            registry.onModuleDestroy();
            // A later request is told the session is over (the middleware reads end_reason).
            assert.equal(await idpSvc.guard(s.jti), "ok", "already revoked: nothing more to do here");
            resetIdp();
        });

        for (const code of ["50173", "700082", "70043"]) {
            await check(`Entra AADSTS${code} ends the session as "IdP session ended"`, async () => {
                const u = await mkUser(`aad${code}`);
                const s = await login(u, { refresh: `rt-${randomUUID()}` });
                idp.state.refreshMode = "aadsts";
                idp.state.aadsts = code;
                await makeDue(s.jti);
                assert.equal(await idpSvc.guard(s.jti), "ended");
                const ev = (await auditRows(s.jti))[0];
                assert.equal(ev.details.reason, "IdP session ended");
                assert.equal(ev.details.aadsts, code);
                resetIdp();
            });
        }

        await check("a Continuous Access Evaluation claims challenge ends the session", async () => {
            const u = await mkUser("cae");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            idp.state.refreshMode = "claims";
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ended");
            resetIdp();
        });

        // ------------------------------------------------------------------ outages
        await check("an outage fails open, counts failures, retries soon, and recovers cleanly", async () => {
            const u = await mkUser("outage");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            for (const mode of ["unavailable", "drop"]) {
                idp.state.refreshMode = mode;
                await makeDue(s.jti);
                assert.equal(await idpSvc.guard(s.jti), "ok", `${mode}: the person keeps working`);
            }
            let m = await idpRow(s.jti);
            assert.equal(m.failures, 2);
            assert.ok(m.first_failure_at);
            assert.equal(m.last_result, "error");
            assert.ok(m.next_check_at.getTime() - Date.now() < 3 * 60_000, "retried within minutes, not a whole interval");
            assert.equal((await sessionRow(s.jti)).revoked_at, null);
            idp.state.refreshMode = "invalid_client"; // our own setup problem counts as not being able to check
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ok");
            // The provider comes back.
            resetIdp();
            // The token was never rotated while it was down, so it is still good.
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ok");
            m = await idpRow(s.jti);
            assert.equal(m.failures, 0);
            assert.equal(m.first_failure_at, null);
            assert.equal(m.last_result, "ok");
        });

        await check("an outage longer than the window ends the session as \"IdP check failed\"", async () => {
            const u = await mkUser("longoutage");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            idp.state.refreshMode = "unavailable";
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ok");
            // The first failure was an hour and a bit ago.
            await prisma.sso_sessions.update({ where: { session_id: s.jti }, data: { first_failure_at: new Date(Date.now() - 61 * 60_000) } });
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ended");
            const row = await sessionRow(s.jti);
            assert.equal(row.end_reason, "idp_check_failed");
            assert.equal((await auditRows(s.jti))[0].details.reason, "IdP check failed");
            resetIdp();
        });

        await check("the outage window is configurable: 0 ends at the first failed check", async () => {
            await sso.save(org, { sessionOutageMins: 0 });
            const u = await mkUser("strict");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            idp.state.refreshMode = "unavailable";
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ended");
            assert.equal((await sessionRow(s.jti)).end_reason, "idp_check_failed");
            await sso.save(org, { sessionOutageMins: 60 });
            resetIdp();
        });

        // ------------------------------------------------------------------ the age cap and the no-refresh-token case
        await check("the maximum session age ends a session even though the provider still stands behind it", async () => {
            await sso.save(org, { sessionMaxAgeMins: 15 });
            const u = await mkUser("aged");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            assert.equal(await idpSvc.guard(s.jti), "ok");
            await prisma.sessions.update({ where: { id: s.jti }, data: { created_at: new Date(Date.now() - 16 * 60_000) } });
            idpSvc.dueAt.clear();
            assert.equal(await idpSvc.guard(s.jti), "ended");
            assert.equal((await auditRows(s.jti))[0].details.cause, "max_age");
            assert.equal(idp.state.refreshCalls.length, 0, "no need to ask the provider");
            await sso.save(org, { sessionMaxAgeMins: 0 });
            resetIdp();
        });

        await check("no refresh token: the session is capped at the ID token lifetime, then the person signs in again", async () => {
            const u = await mkUser("norefresh");
            const s = await login(u, { refresh: undefined, idTokenExpiresIn: 3600 });
            const m = await idpRow(s.jti);
            assert.equal(m.refresh_token, null);
            assert.ok(Math.abs(m.max_age_at.getTime() - m.id_token_exp.getTime()) < 2000, "capped at the ID token's expiry");
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ok", "within the lifetime");
            assert.equal(idp.state.refreshCalls.length, 0, "there is nothing to ask with");
            await prisma.sso_sessions.update({ where: { session_id: s.jti }, data: { id_token_exp: new Date(Date.now() - 1000) } });
            idpSvc.dueAt.clear();
            assert.equal(await idpSvc.guard(s.jti), "ended");
            const ev = (await auditRows(s.jti))[0];
            assert.equal(ev.details.cause, "lifetime");
            assert.equal(ev.details.reason, "IdP session ended");
        });

        await check("a provider that was swapped for another can no longer vouch for old sessions", async () => {
            const u = await mkUser("swapped");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            await prisma.sso_sessions.update({ where: { session_id: s.jti }, data: { issuer: "https://old-provider.example" } });
            await makeDue(s.jti);
            assert.equal(await idpSvc.guard(s.jti), "ended");
        });

        // ------------------------------------------------------------------ the background sweep
        await check("the background sweep ends idle sessions the provider ended, and leaves healthy ones", async () => {
            const bad = await login(await mkUser("sweepbad"), { refresh: `rt-${randomUUID()}` });
            const good = await login(await mkUser("sweepgood"), { refresh: `rt-${randomUUID()}` });
            // Only these two are due.
            await prisma.sso_sessions.updateMany({ where: { next_check_at: { lt: new Date() } }, data: { next_check_at: new Date(Date.now() + 3600_000) } });
            for (const s of [bad, good]) await makeDue(s.jti);
            // The provider revokes just one grant: valid until it is removed there.
            idp.state.refreshMode = "ok";
            const badRt = decryptSecret((await idpRow(bad.jti)).refresh_token);
            idp.honours(badRt); // present
            // Forget the grant on the provider side by spending it elsewhere.
            idp.state.rotate = true;
            await fetch(`${idp.base}/token`, { method: "POST", headers: { "content-type": "application/x-www-form-urlencoded" }, body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: badRt, client_id: idp.clientId, client_secret: idp.clientSecret }) });
            assert.ok(!idp.honours(badRt));
            const r = await idpSvc.sweep();
            assert.equal(r.checked, 2);
            assert.equal(r.ended, 1);
            assert.ok((await sessionRow(bad.jti)).revoked_at);
            assert.equal((await sessionRow(good.jti)).revoked_at, null);
            resetIdp();
        });

        await check("two checks at once redeem a rotating refresh token only once", async () => {
            const u = await mkUser("race");
            const s = await login(u, { refresh: `rt-${randomUUID()}` });
            await makeDue(s.jti);
            const [a, b] = await Promise.all([idpSvc.guard(s.jti), idpSvc.guard(s.jti)]);
            assert.deepEqual([a, b], ["ok", "ok"]);
            assert.equal(idp.state.refreshCalls.length, 1);
            resetIdp();
        });

        // ------------------------------------------------------------------ local sessions
        await check("a local (password) session is never touched, by a check, a sweep or a logout call", async () => {
            const u = await mkUser("local");
            const jti = randomUUID();
            await prisma.sessions.create({ data: { id: jti, user_id: u.id, refresh_token: jti, created_at: new Date(Date.now() - 30 * 24 * 3600_000) } });
            assert.equal((await sessionRow(jti)).idp_backed, false);
            assert.equal(await idpSvc.guard(jti), "ok");
            await idpSvc.sweep();
            assert.equal(await idpSvc.backChannelLogout(idp.logoutToken({ sub: `sub-${u.id}` })), true);
            assert.equal(await idpSvc.frontChannelLogout({ iss: idp.base, sid: "x" }, jti), 0);
            assert.equal((await sessionRow(jti)).revoked_at, null);
        });

        // ------------------------------------------------------------------ back-channel logout
        const bc = await mkUser("backchannel");
        const newBc = async () => login(bc, { refresh: `rt-${randomUUID()}` });
        await check("back-channel logout: a valid token for a session id ends exactly that session", async () => {
            const a = await newBc();
            const b = await newBc();
            assert.equal(await idpSvc.backChannelLogout(idp.logoutToken({ sid: a.sid })), true);
            assert.ok((await sessionRow(a.jti)).revoked_at);
            assert.equal((await sessionRow(a.jti)).end_reason, "idp_session_ended");
            assert.equal((await sessionRow(b.jti)).revoked_at, null);
            assert.equal((await auditRows(a.jti))[0].details.trigger, "backchannel_logout");
            assert.ok((await idpRow(a.jti)).refresh_token === null);
            assert.ok(ended.includes(a.jti));
        });
        await check("back-channel logout: a token for a person (no session id) ends all of their sessions", async () => {
            const a = await newBc();
            const b = await newBc();
            assert.equal(await idpSvc.backChannelLogout(idp.logoutToken({ sub: `sub-${bc.id}` })), true);
            assert.ok((await sessionRow(a.jti)).revoked_at && (await sessionRow(b.jti)).revoked_at);
        });
        await check("back-channel logout: a token for nobody known is accepted and ends nothing", async () => {
            const a = await newBc();
            assert.equal(await idpSvc.backChannelLogout(idp.logoutToken({ sid: "no-such-session" })), true);
            assert.equal((await sessionRow(a.jti)).revoked_at, null);
        });
        await check("back-channel logout: bad signature, wrong audience, wrong issuer, no events, a nonce, no jti, no subject or sid, and stale tokens are all refused", async () => {
            const a = await newBc();
            const refused = async (token, why) => {
                assert.equal(await idpSvc.backChannelLogout(token), false, why);
                assert.equal((await sessionRow(a.jti)).revoked_at, null, `${why}: the session must survive`);
            };
            await refused(idp.logoutToken({ sid: a.sid }, { key: idp.otherKey }), "signed with another key");
            await refused(idp.logoutToken({ sid: a.sid }, { key: idp.otherKey, kid: "unknown" }), "an unpublished key");
            await refused(idp.logoutToken({ sid: a.sid }, { aud: "someone-else" }), "wrong audience");
            await refused(idp.logoutToken({ sid: a.sid }, { iss: "https://evil.example" }), "wrong issuer");
            await refused(idp.logoutToken({ sid: a.sid }, { omit: ["events"] }), "no events claim");
            await refused(idp.logoutToken({ sid: a.sid, events: { "http://example/other-event": {} } }), "a different event");
            await refused(idp.logoutToken({ sid: a.sid }, { extra: { nonce: "abc" } }), "a logout token must not carry a nonce");
            await refused(idp.logoutToken({ sid: a.sid }, { omit: ["jti"] }), "no jti");
            await refused(idp.logoutToken({}), "neither sub nor sid");
            await refused(idp.logoutToken({ sid: a.sid, iat: Math.floor(Date.now() / 1000) - 3600 }), "issued an hour ago");
            await refused("not-a-jwt-at-all-but-long-enough", "garbage");
            await refused(undefined, "missing");
            await refused({ evil: 1 }, "an object");
            // An ID token is not a logout token.
            const url = new URL(await sso.start("http://localhost:3000/", REDIRECT));
            const idTokenLike = require("jsonwebtoken").sign({ sub: `sub-${bc.id}`, sid: a.sid, nonce: "n" }, idp.goodKey.privateKey, { algorithm: "RS256", keyid: "good-1", audience: idp.clientId, issuer: idp.base });
            void url;
            await refused(idTokenLike, "an ID token is not a logout token");
        });
        await check("back-channel logout: a token cannot be replayed (jti), even after the session was replaced", async () => {
            const a = await newBc();
            const token = idp.logoutToken({ sid: a.sid });
            assert.equal(await idpSvc.backChannelLogout(token), true);
            const again = await login(bc, { refresh: `rt-${randomUUID()}`, sid: a.sid });
            assert.equal(await idpSvc.backChannelLogout(token), false, "the same token twice");
            assert.equal((await sessionRow(again.jti)).revoked_at, null);
        });
        await check("back-channel logout does nothing while the setting is off", async () => {
            await sso.save(org, { sessionSyncEnabled: false });
            const a = await newBc();
            assert.equal(await idpSvc.backChannelLogout(idp.logoutToken({ sid: a.sid })), false);
            assert.equal((await sessionRow(a.jti)).revoked_at, null);
            await sso.save(org, { sessionSyncEnabled: true });
        });

        // ------------------------------------------------------------------ front-channel logout
        await check("front-channel logout: the provider's session id ends that session; a wrong issuer or unknown id ends nothing", async () => {
            const a = await newBc();
            const b = await newBc();
            assert.equal(await idpSvc.frontChannelLogout({ iss: "https://evil.example", sid: a.sid }, null), 0);
            assert.equal(await idpSvc.frontChannelLogout({ iss: idp.base, sid: "unknown" }, null), 0);
            assert.equal(await idpSvc.frontChannelLogout({ iss: idp.base }, null), 0, "no sid and no cookie: nothing to end");
            assert.equal((await sessionRow(a.jti)).revoked_at, null);
            assert.equal(await idpSvc.frontChannelLogout({ iss: idp.base, sid: a.sid }, null), 1);
            assert.ok((await sessionRow(a.jti)).revoked_at);
            assert.equal((await sessionRow(b.jti)).revoked_at, null);
            assert.equal((await auditRows(a.jti))[0].details.trigger, "frontchannel_logout");
        });
        await check("front-channel logout with no session id ends the session the browser's own cookie belongs to", async () => {
            const a = await newBc();
            assert.equal(await idpSvc.frontChannelLogout({ iss: idp.base }, a.jti), 1);
            assert.ok((await sessionRow(a.jti)).revoked_at);
        });

        // ------------------------------------------------------------------ signing out of ADG, secrets, admin view
        await check("signing out of ADG can go on to the provider's end_session_endpoint, only when the setting is on", async () => {
            const s = await login(alice, { refresh: `rt-${randomUUID()}` });
            assert.equal(await idpSvc.logoutRedirect(s.jti, "http://localhost:3000/login"), null, "off by default");
            await sso.save(org, { endSessionRedirect: true });
            const s2 = await login(alice, { refresh: `rt-${randomUUID()}` });
            const m = await idpRow(s2.jti);
            assert.ok(m.id_token_hint.startsWith("enc:v1:"), "the hint is sealed too");
            const u = new URL(await idpSvc.logoutRedirect(s2.jti, "http://localhost:3000/login"));
            assert.equal(u.origin + u.pathname, `${idp.base}/logout`);
            assert.equal(u.searchParams.get("client_id"), idp.clientId);
            assert.equal(u.searchParams.get("post_logout_redirect_uri"), "http://localhost:3000/login");
            assert.ok(u.searchParams.get("id_token_hint").split(".").length === 3);
            await sso.save(org, { endSessionRedirect: false });
            assert.equal(await idpSvc.logoutRedirect(s2.jti, null), null);
        });

        await check("the administrator's view shows the settings and counts, and never a token", async () => {
            const stats = await idpSvc.stats(org);
            assert.ok(stats.activeSessions >= 1);
            assert.ok(stats.endedByProvider24h >= 3);
            assert.ok(stats.endedByFailedCheck24h >= 2);
            assert.ok(stats.lastCheckedAt instanceof Date);
            const view = JSON.stringify({ admin: await sso.admin(org), stats });
            assert.ok(!view.includes("enc:v1:") && !/rt-/.test(view) && !view.includes("the-secret"));
            const rows = await prisma.sso_sessions.findMany({ where: { organization_id: org }, select: { session_id: true } });
            assert.ok(rows.length > 0);
        });

        await check("secrets: every stored refresh token is sealed, and none of them appears in anything printed", async () => {
            const stored = await prisma.sso_sessions.findMany({ where: { refresh_token: { not: null } }, select: { refresh_token: true } });
            assert.ok(stored.length > 0);
            for (const r of stored) assert.ok(r.refresh_token.startsWith("enc:v1:"));
            const out = printed.join("");
            assert.ok(!/rt-secret-/.test(out) && !/rt-\d+-/.test(out), "a refresh token reached the output");
            assert.ok(!/rt-[0-9a-f]{8}-[0-9a-f]{4}/.test(out), "a refresh token reached the output");
            const audits = JSON.stringify(await prisma.audit_events.findMany({ where: { action: "auth.sso.session_ended" } }));
            assert.ok(!/rt-/.test(audits) && !audits.includes("enc:v1:"), "an audit entry carries a token");
        });

        await check("the public logout calls have a request budget", async () => {
            const lim = new AuthRateLimiter();
            for (let i = 0; i < 60; i++) lim.assertRate("k", 60, 60_000);
            assert.throws(() => lim.assertRate("k", 60, 60_000), /Too many/);
            lim.assertRate("other", 60, 60_000);
        });
    } finally {
        stopListening();
        await prisma.sso_login_states.deleteMany({ where: { organization_id: org } });
        await prisma.sso_config.deleteMany({ where: { organization_id: org } });
        await prisma.sso_logout_jtis.deleteMany({ where: { issuer: idp.base } });
        if (madeUsers.length) {
            await prisma.$executeRawUnsafe(`DELETE FROM audit_events WHERE actor_user_id = ANY($1::uuid[])`, madeUsers);
            await prisma.$executeRawUnsafe(`DELETE FROM users WHERE id = ANY($1::uuid[])`, madeUsers);
        }
        await idp.close();
        await prisma.$disconnect();
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
