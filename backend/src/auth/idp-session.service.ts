// Keeps a console session in step with the identity provider it was signed in through.
//
// Signing in through single sign-on marks the session as provider-backed and remembers what the provider told us about it (its session id,
// issuer, subject, when the ID token runs out and, when the setting is on and the provider issues one, a refresh token, sealed at rest).
// Then, once the setting "Keep sessions in step with the identity provider" is on:
//   - every N minutes a session is checked, on the next request after the interval and by a background sweep for idle ones;
//   - with a refresh token the check redeems it at the provider's token endpoint. A grant that was revoked, expired or blocked ends the
//     session at once; a provider that cannot be reached is tolerated for a configurable time, then the session ends;
//   - without a refresh token a server cannot ask the provider anything silently, so the session is capped at the ID token's lifetime
//     (and at the administrator's maximum age) and the person signs in again after that;
//   - a back-channel or front-channel logout from the provider ends the matching sessions immediately.
// Ending a session is the ordinary revoke (sessions.revoked_at), plus an audit entry and closing the sockets opened with it.
import { Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../storage/prisma.service";
import { AuditService } from "../audit/audit.service";
import { decryptSecret, encryptSecret } from "../common/secret-box";
import {
    Claims,
    Discovery,
    TokenSet,
    discover,
    redeemRefreshToken,
    verifyIdToken,
    verifyLogoutToken,
} from "./oidc";
import { announceSessionsEnded } from "./session-events";

export const IDP_ENDED = "idp_session_ended";
export const IDP_FAILED = "idp_check_failed";
export type IdpEndReason = typeof IDP_ENDED | typeof IDP_FAILED;

/** What the person is told at their next click. */
export const IDP_MESSAGE = "Your organisation's sign-in session ended. Please sign in again.";

export const END_LABEL: Record<IdpEndReason, string> = { [IDP_ENDED]: "IdP session ended", [IDP_FAILED]: "IdP check failed" };

export const SYNC_LIMITS = {
    checkMins: [5, 240],
    /** 0 means no cap beyond the provider's own lifetime. */
    maxAgeMins: [0, 10080],
    /** 0 ends sessions at the first failed check. */
    outageMins: [0, 1440],
} as const;

export type SyncSettings = {
    enabled: boolean;
    checkMins: number;
    maxAgeMins: number;
    outageMins: number;
    endSessionRedirect: boolean;
};

const clamp = (n: unknown, [lo, hi]: readonly [number, number], fallback: number) => {
    const v = Number(n);
    return Number.isFinite(v) ? Math.min(hi, Math.max(lo, Math.trunc(v))) : fallback;
};

export function syncFromRow(r: any | null | undefined): SyncSettings {
    return {
        enabled: !!r?.session_sync_enabled,
        checkMins: clamp(r?.session_check_mins, SYNC_LIMITS.checkMins, 15),
        maxAgeMins: clamp(r?.session_max_age_mins, SYNC_LIMITS.maxAgeMins, 0),
        outageMins: clamp(r?.session_outage_mins, SYNC_LIMITS.outageMins, 60),
        endSessionRedirect: !!r?.end_session_redirect,
    };
}

/**
 * When a provider-backed session must end whatever the provider says: the administrator's maximum age, and, when there is no refresh
 * token to ask with, the ID token's own lifetime (the longest the provider vouched for this sign-in).
 */
export function hardEndOf(p: { createdAt: Date; maxAgeMins: number; hasRefresh: boolean; idTokenExp: Date | null }): { at: Date; why: "max_age" | "lifetime" } | null {
    let best: { at: Date; why: "max_age" | "lifetime" } | null = null;
    if (p.maxAgeMins > 0) best = { at: new Date(p.createdAt.getTime() + p.maxAgeMins * 60_000), why: "max_age" };
    if (!p.hasRefresh && p.idTokenExp && (!best || p.idTokenExp.getTime() < best.at.getTime())) best = { at: p.idTokenExp, why: "lifetime" };
    return best;
}

/** Google issues refresh tokens for access_type=offline, not for the offline_access scope. */
export const isGoogle = (issuer: string): boolean => {
    try { return new URL(issuer).hostname === "accounts.google.com"; } catch { return false; }
};

/** The scopes and extra parameters a sign-in asks for. A refresh token is only asked for when the setting is on. */
export function loginRequest(issuer: string, scopes: string, syncEnabled: boolean): { scopes: string; extra: Record<string, string> } {
    if (!syncEnabled) return { scopes, extra: {} };
    if (isGoogle(issuer)) return { scopes, extra: { access_type: "offline", prompt: "consent" } };
    const list = scopes.split(/\s+/).filter(Boolean);
    if (!list.includes("offline_access")) list.push("offline_access");
    return { scopes: list.join(" "), extra: {} };
}

export type IdpLogin = {
    orgId: string;
    issuer: string;
    claims: Pick<Claims, "sub" | "sid" | "exp" | "authTime">;
    tokens: Pick<TokenSet, "idToken" | "refreshToken" | "expiresIn" | "extExpiresIn">;
};

type Row = {
    session_id: string;
    org: string;
    user_id: string;
    session_created_at: Date;
    revoked_at: Date | null;
    issuer: string;
    subject: string;
    sid: string | null;
    id_token_exp: Date | null;
    refresh_token: string | null;
    next_check_at: Date | null;
    failures: number;
    first_failure_at: Date | null;
    session_sync_enabled: boolean | null;
    session_check_mins: number | null;
    session_max_age_mins: number | null;
    session_outage_mins: number | null;
    end_session_redirect: boolean | null;
    client_id: string | null;
    client_secret: string | null;
    scopes: string | null;
    cfg_issuer: string | null;
};

const CACHE_MS = 30_000;
const CLAIM_MS = 60_000;
const RETRY_MINS = 2;
const DISCOVERY_MS = 10 * 60_000;
const JTI_KEEP_MS = 60 * 60_000;

@Injectable()
export class IdpSessionService {
    private readonly log = new Logger(IdpSessionService.name);
    /** Replaceable in tests. */
    oidc = { discover, redeemRefreshToken, verifyIdToken, verifyLogoutToken };
    /** When a session is next due, so a busy session costs no database read on most requests. */
    private readonly dueAt = new Map<string, number>();
    private readonly discovered = new Map<string, { at: number; d: Discovery }>();

    constructor(
        private readonly prisma: PrismaService,
        private readonly audit: AuditService
    ) { }

    // ---- Remembering the provider side at sign-in -------------------------------------------------------------------

    private async settingsOf(orgId: string): Promise<SyncSettings> {
        return syncFromRow(await this.prisma.sso_config.findUnique({ where: { organization_id: orgId } }));
    }

    /** Called right after the console session is created. Never throws: a sign-in must not fail because this could not be saved. */
    async recordLogin(userId: string, sessionId: string, login: IdpLogin): Promise<void> {
        try {
            const settings = await this.settingsOf(login.orgId);
            const now = new Date();
            const idTokenExp = login.claims.exp ? new Date(login.claims.exp * 1000) : null;
            // The refresh token is only kept when the setting is on: that is also the only time it was asked for.
            const refresh = settings.enabled && login.tokens.refreshToken ? encryptSecret(login.tokens.refreshToken) : null;
            const hint = settings.enabled && settings.endSessionRedirect ? encryptSecret(login.tokens.idToken) : null;
            const end = hardEndOf({ createdAt: now, maxAgeMins: settings.maxAgeMins, hasRefresh: !!refresh, idTokenExp });
            const first = new Date(now.getTime() + settings.checkMins * 60_000);
            const data = {
                organization_id: login.orgId,
                issuer: login.issuer,
                subject: login.claims.sub,
                sid: login.claims.sid,
                id_token_exp: idTokenExp,
                auth_time: login.claims.authTime ? new Date(login.claims.authTime * 1000) : null,
                refresh_token: refresh,
                id_token_hint: hint,
                token_expires_at: login.tokens.expiresIn !== undefined ? new Date(now.getTime() + login.tokens.expiresIn * 1000) : null,
                token_ext_expires_at: login.tokens.extExpiresIn !== undefined ? new Date(now.getTime() + login.tokens.extExpiresIn * 1000) : null,
                max_age_at: end?.at ?? null,
                last_checked_at: now,
                next_check_at: end && end.at < first ? end.at : first,
                last_result: "signed_in",
                failures: 0,
                first_failure_at: null,
            };
            await this.prisma.$transaction([
                this.prisma.sessions.update({ where: { id: sessionId }, data: { idp_backed: true } }),
                this.prisma.sso_sessions.upsert({ where: { session_id: sessionId }, create: { session_id: sessionId, ...data }, update: data }),
            ]);
            this.dueAt.delete(sessionId);
        } catch (e: any) {
            // Only the error name: a driver message can quote what was being written.
            this.log.warn(`Could not record the provider side of a sign-in for user ${userId}: ${e?.code ?? e?.name ?? "error"}`);
        }
    }

    // ---- The check -------------------------------------------------------------------------------------------------

    private async load(sessionId: string): Promise<Row | null> {
        const rows = await this.prisma.$queryRaw<Row[]>`
          SELECT ss.session_id::text AS session_id, ss.organization_id::text AS org, s.user_id::text AS user_id, s.created_at AS session_created_at,
                 s.revoked_at, ss.issuer, ss.subject, ss.sid, ss.id_token_exp, ss.refresh_token, ss.next_check_at, ss.failures, ss.first_failure_at,
                 c.session_sync_enabled, c.session_check_mins, c.session_max_age_mins, c.session_outage_mins, c.end_session_redirect,
                 c.client_id, c.client_secret, c.scopes, c.issuer AS cfg_issuer
            FROM sso_sessions ss
            JOIN sessions s ON s.id = ss.session_id
            LEFT JOIN sso_config c ON c.organization_id = ss.organization_id
           WHERE ss.session_id = ${sessionId}::uuid`;
        return rows[0] ?? null;
    }

    /**
     * Called on authenticated requests of a provider-backed session. Returns "ended" when this call ended it; the caller answers 401.
     * Costs nothing until the interval has passed.
     */
    async guard(sessionId: string): Promise<"ok" | "ended"> {
        const hit = this.dueAt.get(sessionId);
        if (hit !== undefined && Date.now() < hit) return "ok";
        try {
            const row = await this.load(sessionId);
            if (!row || row.revoked_at) return "ok";
            const settings = syncFromRow(row);
            const result = settings.enabled ? await this.checkRow(row, settings, "request") : "ok";
            if (result === "ok") this.rememberDue(sessionId, Date.now() + CACHE_MS);
            return result;
        } catch (e: any) {
            // A problem of our own (the database) is not the provider ending anything: the request goes on, and the next one tries again.
            this.log.warn(`Provider session check could not run: ${e?.code ?? e?.name ?? "error"}`);
            return "ok";
        }
    }

    private rememberDue(sessionId: string, at: number): void {
        if (this.dueAt.size > 20_000) this.dueAt.clear();
        this.dueAt.set(sessionId, at);
    }

    /** Checks one session now if it is due (or if forced), whoever asked. */
    private async checkRow(row: Row, s: SyncSettings, trigger: string, force = false): Promise<"ok" | "ended"> {
        const now = Date.now();
        const hard = hardEndOf({ createdAt: row.session_created_at, maxAgeMins: s.maxAgeMins, hasRefresh: !!row.refresh_token, idTokenExp: row.id_token_exp });
        if (hard && hard.at.getTime() <= now) {
            await this.end(row.session_id, IDP_ENDED, { trigger, cause: hard.why });
            return "ended";
        }
        if (!force && row.next_check_at && row.next_check_at.getTime() > now) return "ok";

        // Taken in one step, so a request and the sweep (or two servers) never redeem the same refresh token twice.
        // The claim is a JavaScript date, so the next read of it compares equal (the database keeps more digits than a Date does).
        const claimed = await this.prisma.$executeRaw`
          UPDATE sso_sessions SET next_check_at = ${new Date(now + CLAIM_MS)}
           WHERE session_id = ${row.session_id}::uuid AND next_check_at IS NOT DISTINCT FROM ${row.next_check_at}`;
        if (claimed === 0) return "ok";

        // The provider that signed this person in is no longer the one configured: it can no longer vouch for the session.
        if (!row.cfg_issuer || row.cfg_issuer.replace(/\/+$/, "") !== row.issuer.replace(/\/+$/, "")) {
            await this.end(row.session_id, IDP_ENDED, { trigger, cause: "provider_changed" });
            return "ended";
        }

        const sooner = (mins: number) => {
            const at = new Date(Date.now() + mins * 60_000);
            return hard && hard.at < at ? hard.at : at;
        };

        if (!row.refresh_token) {
            // Nothing to ask with. The cap above is the whole check.
            await this.prisma.sso_sessions.update({
                where: { session_id: row.session_id },
                data: { last_checked_at: new Date(), next_check_at: sooner(s.checkMins), last_result: "capped", max_age_at: hard?.at ?? null },
            });
            return "ok";
        }

        let outcome: Awaited<ReturnType<IdpSessionService["redeem"]>>;
        try {
            outcome = await this.redeem(row);
        } catch (e: any) {
            // Only the name: a message can carry a token.
            outcome = { kind: "transient", error: String(e?.name ?? "error").slice(0, 60), code: null };
        }

        if (outcome.kind === "ended") {
            await this.end(row.session_id, IDP_ENDED, { trigger, error: outcome.error, aadsts: outcome.code });
            return "ended";
        }

        if (outcome.kind === "transient") {
            const firstFailure = row.first_failure_at ?? new Date();
            const outageMs = Date.now() - firstFailure.getTime();
            if (outageMs >= s.outageMins * 60_000) {
                await this.end(row.session_id, IDP_FAILED, { trigger, error: outcome.error, aadsts: outcome.code, failures: row.failures + 1, outageMins: Math.round(outageMs / 60_000) });
                return "ended";
            }
            await this.prisma.sso_sessions.update({
                where: { session_id: row.session_id },
                data: { failures: { increment: 1 }, first_failure_at: firstFailure, last_result: "error", next_check_at: sooner(Math.min(s.checkMins, RETRY_MINS)) },
            });
            return "ok";
        }

        // The provider still stands behind the sign-in. Keep the rotated refresh token before anything else can fail.
        const now2 = new Date();
        await this.prisma.sso_sessions.update({
            where: { session_id: row.session_id },
            data: {
                ...(outcome.refreshToken ? { refresh_token: encryptSecret(outcome.refreshToken) } : {}),
                ...(outcome.expiresIn !== undefined ? { token_expires_at: new Date(now2.getTime() + outcome.expiresIn * 1000) } : {}),
                ...(outcome.extExpiresIn !== undefined ? { token_ext_expires_at: new Date(now2.getTime() + outcome.extExpiresIn * 1000) } : {}),
                last_checked_at: now2,
                next_check_at: sooner(s.checkMins),
                last_result: "ok",
                failures: 0,
                first_failure_at: null,
                max_age_at: hard?.at ?? null,
            },
        });
        if (outcome.idToken) {
            const mismatch = await this.noteIdToken(row, outcome.idToken);
            if (mismatch) {
                await this.end(row.session_id, IDP_ENDED, { trigger, cause: "subject_changed" });
                return "ended";
            }
        }
        return "ok";
    }

    /** Reads the ID token that came with a refresh. Returns true when it belongs to a different person than the session. */
    private async noteIdToken(row: Row, idToken: string): Promise<boolean> {
        try {
            const d = await this.discovery(row.issuer);
            const c = await this.oidc.verifyIdToken(d, idToken, { clientId: row.client_id! });
            if (c.sub !== row.subject) return true;
            await this.prisma.sso_sessions.update({
                where: { session_id: row.session_id },
                data: { ...(c.exp ? { id_token_exp: new Date(c.exp * 1000) } : {}), ...(c.sid && !row.sid ? { sid: c.sid } : {}) },
            });
        } catch {
            // The refresh itself worked; a token that cannot be read now (key list unreachable) does not end anything.
        }
        return false;
    }

    private async discovery(issuer: string): Promise<Discovery> {
        const hit = this.discovered.get(issuer);
        if (hit && Date.now() - hit.at < DISCOVERY_MS) return hit.d;
        const d = await this.oidc.discover(issuer);
        this.discovered.set(issuer, { at: Date.now(), d });
        return d;
    }

    private async redeem(row: Row) {
        if (!row.client_id || !row.client_secret || !row.refresh_token) return { kind: "transient" as const, error: "not_configured", code: null };
        let d: Discovery;
        try {
            d = await this.discovery(row.issuer);
        } catch {
            return { kind: "transient" as const, error: "discovery", code: null };
        }
        return this.oidc.redeemRefreshToken(d, {
            clientId: row.client_id,
            clientSecret: decryptSecret(row.client_secret),
            refreshToken: decryptSecret(row.refresh_token),
            scope: loginRequest(row.issuer, row.scopes ?? "openid email profile", true).scopes,
        });
    }

    // ---- Ending a session ------------------------------------------------------------------------------------------

    /** The ordinary revoke, plus the reason, the sockets, and the audit entry. Returns false when it had already ended. */
    async end(sessionId: string, reason: IdpEndReason, details: Record<string, unknown> = {}): Promise<boolean> {
        const rows = await this.prisma.$queryRaw<{ user_id: string; email: string | null }[]>`
          UPDATE sessions s SET revoked_at = now(), end_reason = ${reason}
            FROM users u
           WHERE s.id = ${sessionId}::uuid AND s.revoked_at IS NULL AND u.id = s.user_id
          RETURNING s.user_id::text AS user_id, u.email::text AS email`;
        this.dueAt.delete(sessionId);
        if (!rows[0]) return false;
        // The tokens are of no use to anyone once the session is over.
        await this.prisma.sso_sessions
            .updateMany({ where: { session_id: sessionId }, data: { refresh_token: null, id_token_hint: null, last_result: reason === IDP_FAILED ? "failed" : "ended", next_check_at: null } })
            .catch(() => { });
        announceSessionsEnded([sessionId]);
        await this.audit.record({
            action: "auth.sso.session_ended",
            category: "auth",
            outcome: "success",
            actorUserId: rows[0].user_id,
            actorEmail: rows[0].email,
            targetType: "session",
            targetId: sessionId,
            details: { reason: END_LABEL[reason], ...details },
        });
        return true;
    }

    // ---- The background sweep, so idle sessions end too ------------------------------------------------------------

    async sweep(limit = 50): Promise<{ checked: number; ended: number }> {
        const due = await this.prisma.$queryRaw<{ id: string }[]>`
          SELECT ss.session_id::text AS id
            FROM sso_sessions ss
            JOIN sessions s ON s.id = ss.session_id AND s.revoked_at IS NULL
            JOIN sso_config c ON c.organization_id = ss.organization_id AND c.session_sync_enabled
           WHERE ss.next_check_at <= ${new Date()}
           ORDER BY ss.next_check_at
           LIMIT ${limit}`;
        let ended = 0;
        for (let i = 0; i < due.length; i += 5) {
            const results = await Promise.allSettled(due.slice(i, i + 5).map(async ({ id }) => {
                const row = await this.load(id);
                if (!row || row.revoked_at) return "ok";
                return this.checkRow(row, syncFromRow(row), "sweep");
            }));
            for (const r of results) if (r.status === "fulfilled" && r.value === "ended") ended++;
        }
        await this.prisma.sso_logout_jtis.deleteMany({ where: { expires_at: { lt: new Date() } } }).catch(() => { });
        return { checked: due.length, ended };
    }

    // ---- Logout from the provider ----------------------------------------------------------------------------------

    private async syncConfig(): Promise<{ orgId: string; issuer: string; clientId: string } | null> {
        const r = await this.prisma.sso_config.findFirst({ where: { enabled: true, session_sync_enabled: true }, orderBy: { created_at: "asc" } });
        if (!r?.issuer || !r.client_id) return null;
        return { orgId: r.organization_id, issuer: r.issuer, clientId: r.client_id };
    }

    private async sessionsOf(orgId: string, issuer: string, by: { sid?: string | null; sub?: string | null }): Promise<string[]> {
        if (by.sid) {
            const rows = await this.prisma.$queryRaw<{ id: string }[]>`
              SELECT ss.session_id::text AS id FROM sso_sessions ss JOIN sessions s ON s.id = ss.session_id
               WHERE ss.organization_id = ${orgId}::uuid AND ss.issuer = ${issuer} AND ss.sid = ${by.sid} AND s.revoked_at IS NULL`;
            return rows.map((r) => r.id);
        }
        if (by.sub) {
            const rows = await this.prisma.$queryRaw<{ id: string }[]>`
              SELECT ss.session_id::text AS id FROM sso_sessions ss JOIN sessions s ON s.id = ss.session_id
               WHERE ss.organization_id = ${orgId}::uuid AND ss.issuer = ${issuer} AND ss.subject = ${by.sub} AND s.revoked_at IS NULL`;
            return rows.map((r) => r.id);
        }
        return [];
    }

    /**
     * OpenID Connect Back-Channel Logout. The provider POSTs a signed logout token. Returns true when it was accepted (even if no session
     * matched: the person may already be signed out), false for anything wrong with it. The caller never says why.
     */
    async backChannelLogout(logoutToken: unknown): Promise<boolean> {
        if (typeof logoutToken !== "string" || logoutToken.length < 20 || logoutToken.length > 8192) return false;
        const cfg = await this.syncConfig();
        if (!cfg) return false;
        let t: Awaited<ReturnType<IdpSessionService["oidc"]["verifyLogoutToken"]>>;
        try {
            t = await this.oidc.verifyLogoutToken(await this.discovery(cfg.issuer), logoutToken, { clientId: cfg.clientId });
        } catch {
            return false;
        }
        // A token is used once. The row stays a while after the token itself would no longer be accepted.
        const fresh = await this.prisma.$executeRaw`
          INSERT INTO sso_logout_jtis (issuer, jti, expires_at) VALUES (${cfg.issuer}, ${t.jti}, ${new Date(Date.now() + JTI_KEEP_MS)})
          ON CONFLICT DO NOTHING`;
        if (fresh === 0) return false;
        const ids = await this.sessionsOf(cfg.orgId, cfg.issuer, t);
        for (const id of ids) await this.end(id, IDP_ENDED, { trigger: "backchannel_logout" });
        return true;
    }

    /**
     * OpenID Connect Front-Channel Logout: the provider loads our page in the browser with iss and sid. Unauthenticated by design, so it
     * only ends a session whose provider session id it names (an unguessable value only the provider and that session know), or, when
     * the provider sends none, the session the browser's own cookie belongs to. Returns how many sessions ended.
     */
    async frontChannelLogout(q: { iss?: unknown; sid?: unknown }, cookieSessionId: string | null): Promise<number> {
        const cfg = await this.syncConfig();
        if (!cfg) return 0;
        const iss = typeof q.iss === "string" ? q.iss.replace(/\/+$/, "") : "";
        if (iss && iss !== cfg.issuer.replace(/\/+$/, "")) return 0;
        const sid = typeof q.sid === "string" && q.sid.length > 0 && q.sid.length <= 300 ? q.sid : null;
        let ids: string[] = [];
        if (sid) ids = await this.sessionsOf(cfg.orgId, cfg.issuer, { sid });
        else if (cookieSessionId) {
            const own = await this.prisma.sso_sessions.findUnique({ where: { session_id: cookieSessionId }, select: { issuer: true } });
            if (own && own.issuer.replace(/\/+$/, "") === cfg.issuer.replace(/\/+$/, "")) ids = [cookieSessionId];
        }
        let n = 0;
        for (const id of ids) if (await this.end(id, IDP_ENDED, { trigger: "frontchannel_logout" })) n++;
        return n;
    }

    /** Where to send the browser after signing out of ADG, when the setting asks to sign out at the provider too. */
    async logoutRedirect(sessionId: string | null, backTo: string | null): Promise<string | null> {
        if (!sessionId) return null;
        try {
            const row = await this.load(sessionId);
            if (!row || !row.session_sync_enabled || !row.end_session_redirect || !row.client_id) return null;
            const d = await this.discovery(row.issuer);
            if (!d.end_session_endpoint) return null;
            const u = new URL(d.end_session_endpoint);
            u.searchParams.set("client_id", row.client_id);
            if (backTo) u.searchParams.set("post_logout_redirect_uri", backTo);
            const hint = await this.prisma.sso_sessions.findUnique({ where: { session_id: sessionId }, select: { id_token_hint: true } });
            if (hint?.id_token_hint) u.searchParams.set("id_token_hint", decryptSecret(hint.id_token_hint));
            return u.toString();
        } catch {
            return null;
        }
    }

    // ---- What the administrator sees -------------------------------------------------------------------------------

    async stats(orgId: string) {
        const r = (
            await this.prisma.$queryRaw<Record<string, number | Date | null>[]>`
              SELECT count(*) FILTER (WHERE s.revoked_at IS NULL)::int AS active,
                     count(*) FILTER (WHERE s.revoked_at IS NULL AND ss.refresh_token IS NOT NULL)::int AS with_refresh,
                     count(*) FILTER (WHERE s.revoked_at IS NULL AND ss.last_result = 'ok')::int AS last_ok,
                     count(*) FILTER (WHERE s.revoked_at IS NULL AND ss.last_result = 'error')::int AS last_error,
                     count(*) FILTER (WHERE s.end_reason = ${IDP_ENDED} AND s.revoked_at > now() - interval '24 hours')::int AS ended_24h,
                     count(*) FILTER (WHERE s.end_reason = ${IDP_FAILED} AND s.revoked_at > now() - interval '24 hours')::int AS failed_24h,
                     max(ss.last_checked_at) AS last_checked_at
                FROM sso_sessions ss JOIN sessions s ON s.id = ss.session_id
               WHERE ss.organization_id = ${orgId}::uuid`
        )[0] ?? {};
        return {
            activeSessions: Number(r.active ?? 0),
            withRefreshToken: Number(r.with_refresh ?? 0),
            lastCheckOk: Number(r.last_ok ?? 0),
            lastCheckFailed: Number(r.last_error ?? 0),
            endedByProvider24h: Number(r.ended_24h ?? 0),
            endedByFailedCheck24h: Number(r.failed_24h ?? 0),
            lastCheckedAt: (r.last_checked_at as Date | null) ?? null,
        };
    }
}
