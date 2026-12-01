// A stand-in OpenID Connect provider that signs real tokens, for the single sign-on tests that need more than a sign-in:
// refresh tokens that rotate, a refresh that can be made to fail the way Microsoft Entra ID fails (invalid_grant with AADSTS codes,
// outages), and back-channel logout tokens. It is NOT a real Entra tenant: nothing here proves Entra behaves this way.
"use strict";
const http = require("node:http");
const { generateKeyPairSync, createHash, randomUUID } = require("node:crypto");
const jwt = require("jsonwebtoken");

const jwkOf = (k, kid) => ({ ...k.publicKey.export({ format: "jwk" }), kid, use: "sig", alg: "RS256" });

async function startFakeOidc({ clientId = "client-123", clientSecret = "the-secret", port = 0 } = {}) {
    const goodKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const otherKey = generateKeyPairSync("rsa", { modulusLength: 2048 });
    const codes = new Map();
    // Refresh tokens the provider still honours, and who they belong to.
    const valid = new Map();
    let counter = 0;

    const state = {
        /** "ok", "invalid_grant", "aadsts" (invalid_grant with an AADSTS code), "unavailable" (HTTP 503), "drop" (connection cut), "invalid_client", "claims". */
        refreshMode: "ok",
        aadsts: "50173",
        /** Whether a refresh hands out a new refresh token (Microsoft does) and an ID token. */
        rotate: true,
        idTokenOnRefresh: true,
        refreshCalls: [],
        /** Every refresh token presented, in order. */
        presented: [],
        /** The scope string of the last authorization request is not seen here; tests read it from the URL the service builds. */
    };

    const srv = http.createServer((req, res) => {
        const send = (code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); };
        const base = `http://127.0.0.1:${srv.address().port}`;
        if (req.url === "/.well-known/openid-configuration") {
            return send(200, { issuer: base, authorization_endpoint: `${base}/authorize`, token_endpoint: `${base}/token`, jwks_uri: `${base}/jwks`, end_session_endpoint: `${base}/logout` });
        }
        if (req.url === "/jwks") return send(200, { keys: [jwkOf(goodKey, "good-1")] });
        if (req.url === "/token" && req.method === "POST") {
            let raw = "";
            req.on("data", (c) => (raw += c));
            req.on("end", () => {
                const f = new URLSearchParams(raw);
                if (f.get("client_secret") !== clientSecret || f.get("client_id") !== clientId) return send(401, { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided." });
                if (f.get("grant_type") === "authorization_code") {
                    const entry = codes.get(f.get("code"));
                    if (!entry) return send(400, { error: "invalid_grant", error_description: "bad code" });
                    if (createHash("sha256").update(f.get("code_verifier") || "").digest("base64url") !== entry.challenge) return send(400, { error: "invalid_grant", error_description: "PKCE verification failed" });
                    codes.delete(f.get("code"));
                    const body = { id_token: entry.idToken, access_token: "unused", token_type: "Bearer", expires_in: 3599, ext_expires_in: 7199 };
                    if (entry.refreshToken) {
                        body.refresh_token = entry.refreshToken;
                        valid.set(entry.refreshToken, { sub: entry.sub, sid: entry.sid, email: entry.email });
                    }
                    return send(200, body);
                }
                if (f.get("grant_type") === "refresh_token") {
                    const rt = f.get("refresh_token") || "";
                    state.refreshCalls.push({ scope: f.get("scope") });
                    state.presented.push(rt);
                    switch (state.refreshMode) {
                        case "drop": return req.socket.destroy();
                        case "unavailable": return send(503, { error: "temporarily_unavailable", error_description: "AADSTS90033: A transient error has occurred. Please try again." });
                        case "invalid_grant": return send(400, { error: "invalid_grant", error_description: "The refresh token has been revoked." });
                        case "aadsts": return send(400, { error: "invalid_grant", error_description: `AADSTS${state.aadsts}: The user could not be authenticated.\r\nTrace ID: x`, error_codes: [Number(state.aadsts)] });
                        case "claims": return send(400, { error: "interaction_required", error_description: "Claims challenge", claims: "{\"access_token\":{\"nbf\":{\"essential\":true}}}" });
                        case "invalid_client": return send(401, { error: "invalid_client", error_description: "AADSTS7000222: The provided client secret keys are expired." });
                        default: break;
                    }
                    const who = valid.get(rt);
                    if (!who) return send(400, { error: "invalid_grant", error_description: "AADSTS70000: The refresh token was already used or never existed." });
                    const body = { access_token: "unused", token_type: "Bearer", expires_in: 3599, ext_expires_in: 7199 };
                    if (state.rotate) {
                        valid.delete(rt);
                        const next = `rt-${++counter}-${randomUUID()}`;
                        valid.set(next, who);
                        body.refresh_token = next;
                    }
                    if (state.idTokenOnRefresh) {
                        body.id_token = jwt.sign({ sub: who.sub, email: who.email, ...(who.sid ? { sid: who.sid } : {}) }, goodKey.privateKey, { algorithm: "RS256", keyid: "good-1", audience: clientId, issuer: base, expiresIn: 3600 });
                    }
                    return send(200, body);
                }
                return send(400, { error: "unsupported_grant_type" });
            });
            return;
        }
        send(404, {});
    });
    await new Promise((resolve) => srv.listen(port, "127.0.0.1", resolve));
    const base = `http://127.0.0.1:${srv.address().port}`;

    return {
        srv,
        base,
        state,
        goodKey,
        otherKey,
        clientId,
        clientSecret,
        /** A code the service can exchange for an ID token with these claims (and a refresh token, when one is given). */
        issueCode(claims, { nonce, challenge, refreshToken, key = goodKey, kid = "good-1", aud = clientId, iss = base, expiresIn = 3600 } = {}) {
            const idToken = jwt.sign({ ...claims, nonce }, key.privateKey, { algorithm: "RS256", keyid: kid, audience: aud, issuer: iss, expiresIn });
            const code = randomUUID();
            codes.set(code, { idToken, challenge, refreshToken, sub: claims.sub, sid: claims.sid, email: claims.email });
            return code;
        },
        /** Does the provider still honour this refresh token? */
        honours: (rt) => valid.has(rt),
        /** A back-channel logout token. Override any claim; pass `omit` to drop some; `key` to sign with another key. */
        logoutToken(claims = {}, { key = goodKey, kid = "good-1", aud = clientId, iss = base, omit = [], extra = {} } = {}) {
            const payload = {
                jti: randomUUID(),
                events: { "http://schemas.openid.net/event/backchannel-logout": {} },
                ...claims,
                ...extra,
            };
            for (const k of omit) delete payload[k];
            return jwt.sign(payload, key.privateKey, { algorithm: "RS256", keyid: kid, audience: aud, issuer: iss });
        },
        close: () => new Promise((resolve) => srv.close(() => resolve())),
    };
}

module.exports = { startFakeOidc };
