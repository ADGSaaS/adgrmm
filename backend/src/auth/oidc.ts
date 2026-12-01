// OpenID Connect pieces that need no database: finding the provider's endpoints, proof keys for the code exchange,
// checking an ID token, asking the provider whether a sign-in is still alive, and checking a logout token.
// Kept apart so they can be tested against a stand-in provider.
import { createHash, createPublicKey, randomBytes } from "node:crypto";
import * as jwt from "jsonwebtoken";

export type Discovery = {
    issuer: string;
    authorization_endpoint: string;
    token_endpoint: string;
    jwks_uri: string;
    /** Where to send the browser to sign out at the provider, when it publishes one. */
    end_session_endpoint?: string;
};

export class OidcError extends Error {
    constructor(message: string, readonly code: string = "sso_failed") {
        super(message);
    }
}

/** The provider is reached over https, except on this machine (used by tests and local setups). */
export function checkProviderUrl(raw: string, what: string): URL {
    let u: URL;
    try {
        u = new URL(raw);
    } catch {
        throw new OidcError(`${what} is not a valid address.`, "sso_misconfigured");
    }
    const local = ["localhost", "127.0.0.1", "[::1]"].includes(u.hostname);
    if (u.protocol !== "https:" && !(local && u.protocol === "http:")) {
        throw new OidcError(`${what} must start with https://`, "sso_misconfigured");
    }
    if (u.username || u.password) throw new OidcError(`${what} must not contain a username or password.`, "sso_misconfigured");
    return u;
}

async function getJson(url: string, what: string): Promise<any> {
    const res = await fetch(url, { signal: AbortSignal.timeout(15_000), headers: { accept: "application/json" } });
    if (!res.ok) throw new OidcError(`${what} returned HTTP ${res.status}.`, "sso_unreachable");
    const text = await res.text();
    if (text.length > 1_000_000) throw new OidcError(`${what} sent too much data.`, "sso_unreachable");
    try {
        return JSON.parse(text);
    } catch {
        throw new OidcError(`${what} did not send valid JSON.`, "sso_unreachable");
    }
}

/** Reads the provider's published settings. The issuer it names must be the one that was entered. */
export async function discover(issuer: string): Promise<Discovery> {
    const base = checkProviderUrl(issuer, "The issuer");
    const url = `${base.toString().replace(/\/+$/, "")}/.well-known/openid-configuration`;
    const d = await getJson(url, "The provider's settings page");
    if (String(d.issuer ?? "").replace(/\/+$/, "") !== issuer.replace(/\/+$/, "")) {
        throw new OidcError("The provider says it is a different issuer than the one entered.", "sso_misconfigured");
    }
    for (const k of ["authorization_endpoint", "token_endpoint", "jwks_uri"] as const) {
        if (typeof d[k] !== "string") throw new OidcError(`The provider's settings have no ${k}.`, "sso_misconfigured");
        checkProviderUrl(d[k], k);
    }
    // Optional: a bad value is dropped rather than failing sign-in.
    let endSession: string | undefined;
    if (typeof d.end_session_endpoint === "string") {
        try {
            checkProviderUrl(d.end_session_endpoint, "end_session_endpoint");
            endSession = d.end_session_endpoint;
        } catch {
            endSession = undefined;
        }
    }
    return { issuer: String(d.issuer), authorization_endpoint: d.authorization_endpoint, token_endpoint: d.token_endpoint, jwks_uri: d.jwks_uri, end_session_endpoint: endSession };
}

const b64url = (b: Buffer) => b.toString("base64url");

/** A fresh secret for one sign-in, and the challenge made from it (PKCE, S256). */
export function newPkce() {
    const verifier = b64url(randomBytes(48));
    return { verifier, challenge: b64url(createHash("sha256").update(verifier).digest()) };
}

export const randomToken = (bytes = 24) => randomBytes(bytes).toString("hex");

export function authorizationUrl(
    d: Discovery,
    p: { clientId: string; redirectUri: string; scopes: string; state: string; nonce: string; challenge: string; extra?: Record<string, string> }
): string {
    const u = new URL(d.authorization_endpoint);
    u.searchParams.set("client_id", p.clientId);
    u.searchParams.set("response_type", "code");
    u.searchParams.set("redirect_uri", p.redirectUri);
    u.searchParams.set("scope", p.scopes);
    u.searchParams.set("state", p.state);
    u.searchParams.set("nonce", p.nonce);
    u.searchParams.set("code_challenge", p.challenge);
    u.searchParams.set("code_challenge_method", "S256");
    for (const [k, v] of Object.entries(p.extra ?? {})) u.searchParams.set(k, v);
    return u.toString();
}

/** What a token endpoint answered at sign-in. The refresh token only exists when the provider issued one. */
export type TokenSet = { idToken: string; refreshToken?: string; expiresIn?: number; extExpiresIn?: number };

const secs = (v: unknown): number | undefined => {
    const n = typeof v === "string" && /^\d+$/.test(v) ? Number(v) : v;
    return typeof n === "number" && Number.isFinite(n) && n >= 0 ? Math.floor(n) : undefined;
};

export async function exchangeCode(d: Discovery, p: { clientId: string; clientSecret: string; redirectUri: string; code: string; verifier: string }): Promise<TokenSet> {
    const res = await fetch(d.token_endpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({
            grant_type: "authorization_code",
            code: p.code,
            redirect_uri: p.redirectUri,
            client_id: p.clientId,
            client_secret: p.clientSecret,
            code_verifier: p.verifier,
        }).toString(),
        signal: AbortSignal.timeout(15_000),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok || typeof json.id_token !== "string") {
        const why = String(json.error_description ?? json.error ?? `HTTP ${res.status}`).split(/\r?\n/)[0].slice(0, 200);
        throw new OidcError(`The provider refused the sign-in: ${why}`, "sso_failed");
    }
    return {
        idToken: json.id_token,
        refreshToken: typeof json.refresh_token === "string" && json.refresh_token ? json.refresh_token : undefined,
        expiresIn: secs(json.expires_in),
        extExpiresIn: secs(json.ext_expires_in),
    };
}

// ---- Asking the provider whether a sign-in is still alive ------------------------------------------------------

export type RefreshOutcome =
    | ({ kind: "ok" } & Partial<TokenSet>)
    /** The provider says the sign-in is over (revoked, expired, signed out, or a policy now blocks it). */
    | { kind: "ended"; error: string; code: string | null }
    /** The provider could not be asked, or answered with a problem that is not about this person. */
    | { kind: "transient"; error: string; code: string | null };

/** Errors that mean the grant is gone, whatever the provider (RFC 6749 and OpenID Connect core). */
const ENDED_ERRORS = new Set(["invalid_grant", "interaction_required", "login_required", "consent_required", "account_selection_required", "invalid_token", "access_denied"]);

/**
 * Microsoft Entra ID writes AADSTS codes into error_description. These end a sign-in at the provider:
 * 50173 and 50132/50133 (session revoked, or password changed), 70043 and 700082 (refresh token expired by a sign-in frequency
 * policy or by inactivity), 70008 and 700084 (expired), 50078/50079/50076 (a new second step is required), 53003 (Conditional
 * Access blocks it), 50058 (no signed-in user), 50089 (flow expired). Anything else with invalid_grant ends it too, because a dead
 * grant is a dead grant. Throttling and loop codes say nothing about the person.
 */
const ENTRA_ENDED = new Set(["50173", "50132", "50133", "70043", "700082", "70008", "700084", "50078", "50079", "50076", "53003", "50058", "50089"]);
const ENTRA_TRANSIENT = new Set(["90033", "90036", "90038", "90043", "90051", "50196"]);

export function aadstsCode(description: unknown): string | null {
    const m = /AADSTS(\d{4,7})/.exec(String(description ?? ""));
    return m ? m[1] : null;
}

/** Sorts a refused or failed token request into "the sign-in is over" or "could not tell". Pure, so it is easy to test. */
export function classifyRefreshFailure(status: number, body: any): { kind: "ended" | "transient"; error: string; code: string | null } {
    const error = typeof body?.error === "string" ? body.error.slice(0, 60) : `http_${status}`;
    const code = aadstsCode(body?.error_description);
    if (code && ENTRA_TRANSIENT.has(code)) return { kind: "transient", error, code };
    if (code && ENTRA_ENDED.has(code)) return { kind: "ended", error, code };
    // A claims challenge (Continuous Access Evaluation) means the person has to sign in again to satisfy it.
    if (typeof body?.claims === "string" && body.claims) return { kind: "ended", error, code };
    if (status >= 500 || status === 429 || status === 408) return { kind: "transient", error, code };
    if (error === "temporarily_unavailable" || error === "server_error") return { kind: "transient", error, code };
    if (ENDED_ERRORS.has(error)) return { kind: "ended", error, code };
    // invalid_client (an expired client secret), invalid_request, invalid_scope: ADG's own setup, not this person.
    return { kind: "transient", error, code };
}

export async function redeemRefreshToken(d: Discovery, p: { clientId: string; clientSecret: string; refreshToken: string; scope?: string }): Promise<RefreshOutcome> {
    let res: Response;
    try {
        res = await fetch(d.token_endpoint, {
            method: "POST",
            headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
            body: new URLSearchParams({
                grant_type: "refresh_token",
                refresh_token: p.refreshToken,
                client_id: p.clientId,
                client_secret: p.clientSecret,
                ...(p.scope ? { scope: p.scope } : {}),
            }).toString(),
            signal: AbortSignal.timeout(10_000),
        });
    } catch (e: any) {
        return { kind: "transient", error: e?.name === "TimeoutError" ? "timeout" : "network", code: null };
    }
    const json: any = await res.json().catch(() => null);
    if (!res.ok) return classifyRefreshFailure(res.status, json);
    if (!json || typeof json !== "object") return { kind: "transient", error: "bad_response", code: null };
    return {
        kind: "ok",
        idToken: typeof json.id_token === "string" ? json.id_token : undefined,
        refreshToken: typeof json.refresh_token === "string" && json.refresh_token ? json.refresh_token : undefined,
        expiresIn: secs(json.expires_in),
        extExpiresIn: secs(json.ext_expires_in),
    };
}

export type Claims = {
    sub: string;
    email: string | null;
    emailVerified: boolean | null;
    name: string | null;
    givenName: string | null;
    familyName: string | null;
    /** The provider's session id (the sid claim), when it sends one. */
    sid: string | null;
    /** When the token expires, and when the person actually signed in at the provider, in seconds since 1970. */
    exp: number | null;
    authTime: number | null;
};

const ALGORITHMS: jwt.Algorithm[] = ["RS256", "RS384", "RS512", "PS256", "ES256"];

/** Checks a token's signature against the provider's published keys, and who it is from and meant for. */
async function verifyJwt(d: Discovery, token: string, opts: { audience: string; maxAge?: string }): Promise<any> {
    const decoded = jwt.decode(token, { complete: true });
    const kid = (decoded as any)?.header?.kid as string | undefined;
    if (!decoded || typeof decoded === "string") throw new OidcError("The ID token could not be read.");
    const jwks = await getJson(d.jwks_uri, "The provider's key list");
    const keys: any[] = Array.isArray(jwks?.keys) ? jwks.keys : [];
    const candidates = keys.filter((k) => (kid ? k.kid === kid : true) && (k.use === undefined || k.use === "sig"));
    if (candidates.length === 0) throw new OidcError("The ID token was signed with a key the provider does not publish.");

    let payload: any = null;
    let lastError = "";
    for (const jwk of candidates) {
        try {
            payload = jwt.verify(token, createPublicKey({ key: jwk, format: "jwk" }), {
                algorithms: ALGORITHMS,
                issuer: d.issuer,
                audience: opts.audience,
                clockTolerance: 60,
                ...(opts.maxAge ? { maxAge: opts.maxAge } : {}),
            });
            break;
        } catch (e: any) {
            lastError = String(e?.message ?? e);
        }
    }
    if (!payload) throw new OidcError(`The ID token is not valid: ${lastError}`);
    return payload;
}

/**
 * Checks the signature against the provider's published keys, and who the token is from, for and meant for.
 * The nonce is checked when one is given: a token that comes back from a refresh has none.
 */
export async function verifyIdToken(d: Discovery, idToken: string, p: { clientId: string; nonce?: string }): Promise<Claims> {
    const payload = await verifyJwt(d, idToken, { audience: p.clientId });
    if (p.nonce !== undefined && payload.nonce !== p.nonce) throw new OidcError("The ID token was not issued for this sign-in.");
    if (typeof payload.sub !== "string" || !payload.sub) throw new OidcError("The ID token has no subject.");

    // Microsoft puts the sign-in name in preferred_username and may leave email out.
    const candidate = String(payload.email ?? payload.preferred_username ?? payload.upn ?? "").trim().toLowerCase();
    const num = (v: unknown) => (typeof v === "number" && Number.isFinite(v) ? v : null);
    return {
        sub: payload.sub,
        email: /^[^\s@]+@[^\s@]+$/.test(candidate) ? candidate : null,
        emailVerified: typeof payload.email_verified === "boolean" ? payload.email_verified : payload.email_verified === "true" ? true : payload.email_verified === "false" ? false : null,
        name: typeof payload.name === "string" ? payload.name : null,
        givenName: typeof payload.given_name === "string" ? payload.given_name : null,
        familyName: typeof payload.family_name === "string" ? payload.family_name : null,
        sid: typeof payload.sid === "string" && payload.sid ? payload.sid.slice(0, 300) : null,
        exp: num(payload.exp),
        authTime: num(payload.auth_time),
    };
}

export const BACKCHANNEL_EVENT = "http://schemas.openid.net/event/backchannel-logout";

/** A back-channel logout token (OpenID Connect Back-Channel Logout 1.0, section 2.6). Returns who and which session to end. */
export async function verifyLogoutToken(d: Discovery, token: string, p: { clientId: string }): Promise<{ jti: string; sub: string | null; sid: string | null; exp: number | null }> {
    const payload = await verifyJwt(d, token, { audience: p.clientId, maxAge: "10m" });
    const events = payload.events;
    if (!events || typeof events !== "object" || !(BACKCHANNEL_EVENT in events)) throw new OidcError("That is not a logout token.", "logout_bad_token");
    if ("nonce" in payload) throw new OidcError("A logout token must not carry a nonce.", "logout_bad_token");
    if (typeof payload.jti !== "string" || !payload.jti) throw new OidcError("The logout token has no id.", "logout_bad_token");
    if (typeof payload.iat !== "number") throw new OidcError("The logout token has no issue time.", "logout_bad_token");
    const sub = typeof payload.sub === "string" && payload.sub ? payload.sub : null;
    const sid = typeof payload.sid === "string" && payload.sid ? payload.sid : null;
    if (!sub && !sid) throw new OidcError("The logout token names neither a person nor a session.", "logout_bad_token");
    return { jti: payload.jti.slice(0, 300), sub, sid, exp: typeof payload.exp === "number" ? payload.exp : null };
}

/** The domain part of an address is on the allowed list, or the list is empty. */
export function domainAllowed(email: string, allowed: string): boolean {
    const list = allowed.split(/[,\s]+/).map((s) => s.trim().toLowerCase().replace(/^@/, "")).filter(Boolean);
    if (list.length === 0) return true;
    return list.includes(email.split("@")[1]?.toLowerCase() ?? "");
}

/** Where to send the browser after sign-in: a path on one of the sites allowed to call this server. */
export function safeReturn(raw: unknown, allowedOrigins: string[]): { origin: string; path: string } | null {
    try {
        const u = new URL(String(raw ?? ""));
        const local = ["localhost", "127.0.0.1"].includes(u.hostname);
        const allowed = allowedOrigins.length > 0 ? allowedOrigins.some((o) => o.replace(/\/+$/, "") === u.origin) : local;
        if (!allowed) return null;
        const path = u.pathname + u.search;
        if (!path.startsWith("/") || path.startsWith("//") || /^\/(login|auth\/login)/.test(path)) return { origin: u.origin, path: "/" };
        return { origin: u.origin, path };
    } catch {
        return null;
    }
}
