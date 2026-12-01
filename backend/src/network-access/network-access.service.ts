// backend/src/network-access/network-access.service.ts
// The product-wide network access list: reads the setting (cached), judges every request the gates hand it, keeps the refusal log, and
// backs the Administration > Security > Network access screen. See docs/changes/netaccess.md.
import { BadRequestException, ConflictException, Injectable, Logger, OnModuleInit } from "@nestjs/common";
import * as jwt from "jsonwebtoken";
import { createHash } from "node:crypto";
import { PrismaService } from "../storage/prisma.service";
import { OrganizationContextService } from "../storage/organization-context.service";
import { AuditService } from "../audit/audit.service";
import { csvCell } from "../audit/audit.util";
import { isDemoMode } from "../demo-mode/demo-mode.rules";
import { bearerToken, hashAgentToken } from "../common/agent-token.util";
import { getJwtSecret } from "../auth/jwt-secret";
import { forgetPolicyCache, loadPolicy as loadStaffPolicy } from "../auth/security-policy";
import {
    describeRequest, envPinsProxyConfig, getProxyConfig, parseTrustedList, peerAddress, setProxyConfig, PROXY_MODES,
} from "../common/client-ip";
import { normalizeIp } from "../auth/security-policy";
import {
    AddressSet, AgentFamily, Compiled, LIMITS, NETWORK_MODES, NetEntry, NetworkPolicy, SCOPES, SCOPE_LABELS, Scope, SeenAgent, SeenStaff, compile, emergencyPath, freshPolicy,
    fromRow, hostAddresses, judge, lockoutRisk, parseNetworkList, proxyConfigOf, sanitizeEntries, selfWouldBeLockedOut, type LockoutReport, type Verdict,
} from "./network-access.policy";

const truthy = (v: unknown) => ["1", "true", "yes", "on"].includes(String(v ?? "").trim().toLowerCase());

/** Switch that lets a server administrator undo the list without being able to reach the console. Ignores the list for every scope. */
export const envIgnoresNetworkAllowlist = (): boolean => truthy(process.env.ADG_IGNORE_NETWORK_ALLOWLIST);
/** The switch the agent-only list had before it became this one: it keeps working, for the Agents scope. */
export const envIgnoresAgentAllowlist = (): boolean => truthy(process.env.ADG_IGNORE_AGENT_IP_ALLOWLIST);
const envIgnoredFor = (scope: Scope): boolean => envIgnoresNetworkAllowlist() || (scope === "agents" && envIgnoresAgentAllowlist());

const POLICY_CACHE_MS = 5_000;
/** A policy that could not be refreshed is used for this long, then the list is treated as off (fail open) until the database answers. */
const POLICY_STALE_MS = 60_000;
const TOKEN_CACHE_MS = 60_000;
const TOKEN_CACHE_MAX = 5_000;
const SEEN_WRITE_MS = 10 * 60_000;
const REFUSAL_REPEAT_MS = 60_000;
const COUNT_FLUSH_MS = 2_000;
/** At most this many new refusal rows a minute, so a flood from many addresses cannot fill the table or the database. */
const NEW_ROWS_PER_MINUTE = 120;
const KEEP_REFUSALS = 500;
const FLEET_WINDOW_DAYS = 7;

type Actor = { id: string; email?: string | null };
type Known = { at: number; agentId: string | null; deviceId: string | null; name: string | null };
type Who = { userId: string | null; email: string | null; deviceId: string | null; deviceName: string | null };
type Via = { method?: string; path?: string; family?: AgentFamily | null; health?: boolean; /** Judge only: record nothing and remember nothing. */ dry?: boolean };

export type NetworkAccessInput = {
    mode?: unknown; scopes?: unknown; entries?: unknown; emergencyList?: unknown; monitoringList?: unknown;
    proxyMode?: unknown; trustedProxies?: unknown; cloudflareHeader?: unknown; confirmLockout?: unknown; confirmSelfLockout?: unknown;
};

const cookieValue = (header: unknown, name: string): string | null => {
    if (typeof header !== "string") return null;
    for (const part of header.split(";")) {
        const i = part.indexOf("=");
        if (i > 0 && part.slice(0, i).trim() === name) { try { return decodeURIComponent(part.slice(i + 1).trim()); } catch { return null; } }
    }
    return null;
};

@Injectable()
export class NetworkAccessService implements OnModuleInit {
    private readonly log = new Logger(NetworkAccessService.name);
    private cached: { at: number; orgId: string; compiled: Compiled } | null = null;
    private lastGoodAt = 0;
    private loading: Promise<Compiled> | null = null;
    private readonly tokens = new Map<string, Known>();
    private readonly staffTokens = new Map<string, { at: number; who: { id: string; email: string | null } | null }>();
    private readonly seenWritten = new Map<string, { at: number; address: string }>();
    private readonly recent = new Map<string, { id: Promise<string>; at: number; pending: number; timer: NodeJS.Timeout | null; path: string | null }>();
    private minute = { at: 0, n: 0 };
    private inserts = 0;
    /** Refusals not written because of the rate limit (shown on the screen, so a flood is visible). */
    private dropped = 0;

    constructor(
        private readonly prisma: PrismaService,
        private readonly orgs: OrganizationContextService,
        private readonly audit: AuditService,
    ) { }

    async onModuleInit() {
        try { await this.compiled(); } catch { /* the first request reads it again */ }
    }

    // ---- Reading the policy (cached) -------------------------------------------------------------------------

    /**
     * The compiled policy of the install's organization. Cached for a few seconds, so a change made on one server process shows up in the
     * others within that time; reads are shared (one query however many requests ask). When the database cannot be read the last good copy
     * is used for a minute and then the list is treated as off: an internal error never blocks anybody.
     */
    async compiled(): Promise<Compiled> {
        const hit = this.cached;
        if (hit && Date.now() - hit.at < POLICY_CACHE_MS) return hit.compiled;
        if (!this.loading) {
            this.loading = this.read().finally(() => { this.loading = null; });
        }
        return this.loading;
    }

    private async read(): Promise<Compiled> {
        const hit = this.cached;
        try {
            const orgId = await this.orgs.getDefaultOrganizationId();
            const row = await this.prisma.network_access_policy.findUnique({ where: { organization_id: orgId } });
            const compiled = compile(fromRow(row));
            if (compiled.problem) this.log.warn(`The network access list is damaged and is being ignored: ${compiled.problem}`);
            this.cached = { at: Date.now(), orgId, compiled };
            this.lastGoodAt = Date.now();
            setProxyConfig(proxyConfigOf(compiled.policy));
            return compiled;
        } catch (e: any) {
            this.log.warn(`Network access policy could not be read: ${e?.message ?? e}`);
            if (hit && Date.now() - this.lastGoodAt < POLICY_STALE_MS) { this.cached = { ...hit, at: Date.now() - POLICY_CACHE_MS + 1_000 }; return hit.compiled; }
            return compile(freshPolicy());
        }
    }

    async policy(): Promise<NetworkPolicy> {
        return (await this.compiled()).policy;
    }

    forget() { this.cached = null; this.loading = null; }

    // ---- The check every request goes through ----------------------------------------------------------------

    /**
     * Decides whether one request may go on. Never throws: a failure here must not take anybody offline.
     * `req` is the Express request or the WebSocket upgrade request.
     */
    async check(req: any, scope: Scope, via: Via = {}): Promise<{ block: boolean; verdict?: Verdict }> {
        try {
            if (isDemoMode()) return { block: false };
            const c = await this.compiled();
            const seen = describeRequest(req);
            // Agents are identified (and the address each one used remembered) even while the list is off, so enabling it can warn about them.
            const known = scope === "agents" ? await this.identifyAgent(req) : null;
            if (known?.agentId && seen.address && !via.dry) this.noteSeen(known, seen.address);
            const verdict = judge(c, { scope, address: seen.address, path: via.path, health: !!via.health, internal: seen.internal, envIgnored: envIgnoredFor(scope) });
            if (verdict.reason && !via.dry) {
                const who = this.whoIs(req, scope, known);
                void this.recordRefusal(seen.address ?? "unknown", scope, via.family ?? null, verdict.reason, !verdict.allowed, who, via).catch(() => undefined);
            }
            return { block: !verdict.allowed, verdict };
        } catch (e: any) {
            this.log.warn(`Network access check failed open: ${e?.message ?? e}`);
            return { block: false };
        }
    }

    private async identifyAgent(req: any): Promise<Known | null> {
        const header = req?.headers?.authorization;
        const token = typeof header === "string" ? bearerToken(header) : null;
        if (!token) return null;
        const key = hashAgentToken(token);
        const hit = this.tokens.get(key);
        if (hit && Date.now() - hit.at < TOKEN_CACHE_MS) return hit.agentId ? hit : null;
        const row = await this.prisma.agents.findFirst({
            where: { agent_token: key },
            select: { id: true, device_id: true, hostname: true, devices: { select: { hostname: true, alias: true } } },
        });
        if (this.tokens.size >= TOKEN_CACHE_MAX) this.tokens.clear();
        const known: Known = {
            at: Date.now(),
            agentId: row?.id ?? null,
            deviceId: row?.device_id ?? null,
            name: row ? (row.devices?.alias || row.devices?.hostname || row.hostname || null) : null,
        };
        this.tokens.set(key, known);
        return known.agentId ? known : null;
    }

    /** The signed-in staff member behind a request, read from the sign-in cookie (signature checked, nothing looked up). Only used to label a refusal. */
    private whoIs(req: any, scope: Scope, known: Known | null): Who {
        const who: Who = { userId: null, email: null, deviceId: known?.deviceId ?? null, deviceName: known?.name ?? null };
        if (scope === "agents") return who;
        try {
            const name = process.env.AUTH_COOKIE_NAME?.trim() || process.env.NEXT_PUBLIC_AUTH_COOKIE_NAME?.trim() || "auth_token";
            const token = cookieValue(req?.headers?.cookie, name);
            if (!token) return who;
            const key = createHash("sha256").update(token).digest("hex");
            let hit = this.staffTokens.get(key);
            if (!hit || Date.now() - hit.at > TOKEN_CACHE_MS) {
                let claims: any = null;
                try { claims = jwt.verify(token, getJwtSecret()); } catch { /* not valid: nobody */ }
                if (this.staffTokens.size >= TOKEN_CACHE_MAX) this.staffTokens.clear();
                hit = { at: Date.now(), who: claims && typeof claims === "object" && typeof claims.sub === "string" ? { id: claims.sub, email: typeof claims.email === "string" ? claims.email : null } : null };
                this.staffTokens.set(key, hit);
            }
            if (hit.who) { who.userId = hit.who.id; who.email = hit.who.email; }
        } catch { /* labels are optional */ }
        return who;
    }

    private noteSeen(known: Known, address: string) {
        const prev = this.seenWritten.get(known.agentId!);
        if (prev && prev.address === address && Date.now() - prev.at < SEEN_WRITE_MS) return;
        this.seenWritten.set(known.agentId!, { at: Date.now(), address });
        if (this.seenWritten.size > 20_000) this.seenWritten.clear();
        void Promise.resolve(this.prisma.$executeRaw`
            INSERT INTO agent_network_seen (agent_id, device_id, address, last_seen_at)
            VALUES (${known.agentId}::uuid, ${known.deviceId}::uuid, ${address}, now())
            ON CONFLICT (agent_id) DO UPDATE SET device_id = EXCLUDED.device_id, address = EXCLUDED.address, last_seen_at = now()`)
            .catch(() => undefined);
    }

    private async recordRefusal(address: string, scope: Scope, family: AgentFamily | null, reason: string, enforced: boolean, who: Who, via: Via) {
        const orgId = this.cached?.orgId ?? (await this.orgs.getDefaultOrganizationId());
        const key = `${address}|${scope}|${family ?? ""}|${enforced}`;
        const prev = this.recent.get(key);
        const now = Date.now();
        const path = (via.path ?? "").split("?")[0].slice(0, 200) || null; // never the query string: it can carry tokens
        if (prev && now - prev.at < REFUSAL_REPEAT_MS) {
            // Repeats from one address are counted in one row; the count is written at most every couple of seconds.
            prev.pending++;
            prev.path = path ?? prev.path;
            if (!prev.timer) {
                prev.timer = setTimeout(() => { void this.flush(prev); }, COUNT_FLUSH_MS);
                prev.timer.unref?.();
            }
            return;
        }
        if (now - this.minute.at > 60_000) this.minute = { at: now, n: 0 };
        if (++this.minute.n > NEW_ROWS_PER_MINUTE) { this.dropped++; return; }
        if (this.recent.size > 5_000) this.recent.clear();
        // Registered before the insert finishes, so a burst of refusals from one address becomes one row with a count.
        const created = this.prisma.agent_network_refusals.create({
            data: {
                organization_id: orgId, address: address.slice(0, 80), family: family ?? scope, scope, method: via.method?.slice(0, 10) ?? null, path, reason, enforced,
                device_id: who.deviceId, device_name: who.deviceName, user_id: who.userId, user_email: who.email?.slice(0, 320) ?? null,
            },
            select: { id: true },
        }).then((r) => r.id);
        this.recent.set(key, { id: created, at: now, pending: 0, timer: null, path });
        created.catch(() => this.recent.delete(key));
        await created;
        if (++this.inserts % 50 === 0) {
            await this.prisma.$executeRaw`
                DELETE FROM agent_network_refusals WHERE organization_id = ${orgId}::uuid AND id IN (
                    SELECT id FROM agent_network_refusals WHERE organization_id = ${orgId}::uuid ORDER BY last_at DESC OFFSET ${KEEP_REFUSALS})`;
        }
    }

    private async flush(entry: { id: Promise<string>; pending: number; timer: NodeJS.Timeout | null; path: string | null }) {
        entry.timer = null;
        const n = entry.pending;
        if (!n) return;
        entry.pending = 0;
        try {
            const id = await entry.id;
            await this.prisma.$executeRaw`UPDATE agent_network_refusals SET count = count + ${n}, last_at = now(), path = COALESCE(${entry.path}, path) WHERE id = ${id}::uuid`;
        } catch { /* a lost counter increment is not worth an error */ }
    }

    // ---- The web app's own check ---------------------------------------------------------------------------

    /** Used by the web app's proxy (see frontend/proxy.ts) to ask whether one page request may be served. Same judge, same resolver. */
    async checkPage(req: any, scope: unknown, path: unknown, method: unknown): Promise<{ active: boolean; block: boolean; pathDependent: boolean }> {
        try {
            const s = SCOPES.includes(scope as Scope) ? (scope as Scope) : "web";
            const p = typeof path === "string" ? path.slice(0, 300) : "/";
            const c = await this.compiled();
            const active = c.policy.mode !== "off" && c.usable && !envIgnoredFor(s) && !isDemoMode();
            if (!active || !c.policy.scopes[s]) return { active, block: false, pathDependent: false };
            const { block } = await this.check(req, s, { method: typeof method === "string" ? method : "GET", path: p });
            // An emergency address is allowed some paths and not others, so the web app must not reuse its answer for another path.
            const address = describeRequest(req).address;
            return { active, block, pathDependent: !!address && c.emergency.has(address) };
        } catch {
            return { active: false, block: false, pathDependent: false }; // never block on an internal error
        }
    }

    // ---- Administration > Security ---------------------------------------------------------------------------

    async view(orgId: string, req: any) {
        this.forget();
        const policy = await this.loadFor(orgId);
        const since = new Date(Date.now() - 24 * 3_600_000);
        const where = { organization_id: orgId, last_at: { gte: since } };
        const [recent, byScope, top] = await Promise.all([
            this.prisma.agent_network_refusals.findMany({ where: { organization_id: orgId }, orderBy: { last_at: "desc" }, take: 100 }),
            this.prisma.agent_network_refusals.groupBy({ by: ["scope", "enforced"], _sum: { count: true }, where }),
            this.prisma.agent_network_refusals.groupBy({ by: ["address"], _sum: { count: true }, where, orderBy: { _sum: { count: "desc" } }, take: 8 }),
        ]);
        const header = (n: string) => { const v = req?.headers?.[n]; return typeof v === "string" ? v.slice(0, 300) : null; };
        const seen = describeRequest(req);
        const stats: Record<string, { refused: number; wouldRefuse: number }> = {};
        for (const s of SCOPES) stats[s] = { refused: 0, wouldRefuse: 0 };
        for (const g of byScope) {
            const k = (SCOPES as readonly string[]).includes(g.scope) ? g.scope : "agents";
            stats[k][g.enforced ? "refused" : "wouldRefuse"] += g._sum.count ?? 0;
        }
        forgetPolicyCache(orgId);
        const staff = await loadStaffPolicy(this.prisma, orgId);
        return {
            ...policy,
            emergencyList: policy.emergency,
            monitoringList: policy.monitoring,
            scopeLabels: SCOPE_LABELS,
            env: { ignored: envIgnoresNetworkAllowlist(), agentIgnored: envIgnoresAgentAllowlist(), proxyPinned: envPinsProxyConfig() },
            effectiveProxy: getProxyConfig(),
            yourIp: seen.address,
            connection: { peer: peerAddress(req), forwardedFor: header("x-forwarded-for"), cfConnectingIp: header("cf-connecting-ip") },
            hostAddresses: [...hostAddresses()].sort(),
            legacyStaffList: { entries: parseNetworkList(staff.ipAllowlist).ok ? (parseNetworkList(staff.ipAllowlist) as any).entries.length : 0 },
            stats, topAddresses: top.map((t) => ({ address: t.address, count: t._sum.count ?? 0 })), droppedRefusals: this.dropped,
            counts: {
                refusedLast24h: Object.values(stats).reduce((n, s) => n + s.refused, 0),
                wouldRefuseLast24h: Object.values(stats).reduce((n, s) => n + s.wouldRefuse, 0),
            },
            refusals: recent.map((r) => ({
                id: r.id, address: r.address, scope: r.scope, family: r.family, method: r.method, path: r.path, deviceId: r.device_id, deviceName: r.device_name,
                userEmail: r.user_email, reason: r.reason, enforced: r.enforced, count: r.count, firstAt: r.first_at, lastAt: r.last_at,
            })),
        };
    }

    private async loadFor(orgId: string): Promise<NetworkPolicy> {
        const row = await this.prisma.network_access_policy.findUnique({ where: { organization_id: orgId } });
        return fromRow(row);
    }

    /** Agents seen in the last week, with the address this server last saw them on. */
    async fleet(): Promise<SeenAgent[]> {
        const rows = await this.prisma.$queryRaw<Array<{ device_id: string | null; name: string | null; address: string | null; seen: Date | null }>>`
            SELECT a.device_id, COALESCE(d.alias, d.hostname, a.hostname) AS name, s.address, COALESCE(a.last_check_in_at, d.last_seen_at) AS seen
            FROM agents a
            LEFT JOIN devices d ON d.id = a.device_id
            LEFT JOIN agent_network_seen s ON s.agent_id = a.id
            WHERE COALESCE(a.last_check_in_at, d.last_seen_at) > now() - (${FLEET_WINDOW_DAYS} * interval '1 day')
            ORDER BY name`;
        return rows.map((r) => ({ deviceId: r.device_id, name: r.name ?? "(unnamed)", address: r.address, lastSeenAt: r.seen }));
    }

    /** Addresses staff recently signed in from (their sessions of the last week). */
    async staffSeen(): Promise<SeenStaff[]> {
        const rows = await this.prisma.$queryRaw<Array<{ address: string; users: string[] | null; sessions: number }>>`
            SELECT host(s.ip_address) AS address, array_agg(DISTINCT u.email) AS users, count(*)::int AS sessions
            FROM sessions s JOIN users u ON u.id = s.user_id
            WHERE s.revoked_at IS NULL AND s.ip_address IS NOT NULL AND s.last_seen_at > now() - (${FLEET_WINDOW_DAYS} * interval '1 day')
            GROUP BY host(s.ip_address) ORDER BY count(*) DESC LIMIT 200`;
        return rows.map((r) => ({ address: r.address, users: (r.users ?? []).slice(0, 10), sessions: r.sessions }));
    }

    /** Applies the editable fields of an input onto a policy; throws a sentence for anything wrong. */
    private apply(cur: NetworkPolicy, input: NetworkAccessInput): NetworkPolicy {
        const next: NetworkPolicy = { ...cur, scopes: { ...cur.scopes }, entries: cur.entries.map((e) => ({ ...e })) };
        if (input.mode !== undefined) {
            if (!NETWORK_MODES.includes(input.mode as any)) throw new BadRequestException("The mode must be off, log or enforce.");
            next.mode = input.mode as any;
        }
        if (input.scopes !== undefined) {
            if (!input.scopes || typeof input.scopes !== "object" || Array.isArray(input.scopes)) throw new BadRequestException("The scopes must be an object of true/false values.");
            for (const [k, v] of Object.entries(input.scopes as Record<string, unknown>)) {
                if (!(SCOPES as readonly string[]).includes(k)) throw new BadRequestException(`"${k.slice(0, 40)}" is not a scope.`);
                if (typeof v !== "boolean") throw new BadRequestException(`The scope ${k} must be true or false.`);
                next.scopes[k as Scope] = v;
            }
        }
        if (input.proxyMode !== undefined) {
            if (!PROXY_MODES.includes(input.proxyMode as any)) throw new BadRequestException("The proxy setting must be legacy, none, private or list.");
            next.proxyMode = input.proxyMode as any;
        }
        if (input.cloudflareHeader !== undefined) {
            if (typeof input.cloudflareHeader !== "boolean") throw new BadRequestException("cloudflareHeader must be true or false.");
            next.cloudflareHeader = input.cloudflareHeader;
        }
        if (input.entries !== undefined) {
            const r = sanitizeEntries(input.entries);
            if (!r.ok) throw new BadRequestException(r.error);
            next.entries = r.entries;
        }
        for (const [key, field, label] of [["emergencyList", "emergency", "Emergency addresses"], ["monitoringList", "monitoring", "Monitoring addresses"]] as const) {
            if (input[key] !== undefined) {
                const text = String(input[key] ?? "");
                if (text.length > LIMITS.text) throw new BadRequestException(`The ${label.toLowerCase()} list is too long.`);
                const parsed = parseNetworkList(text);
                if (!parsed.ok) throw new BadRequestException(`${label}: ${parsed.error}`);
                next[field] = parsed.entries.map((e) => e.raw).join("\n");
            }
        }
        if (input.trustedProxies !== undefined) {
            const items = parseTrustedList(input.trustedProxies);
            if (items.length > 200) throw new BadRequestException("Too many trusted proxy entries.");
            for (const it of items) {
                const bad = !normalizeIp(it.split("/")[0]) || it.split("/").length > 2;
                if (bad) throw new BadRequestException(`"${it.slice(0, 60)}" is not an IP address or a range such as 10.0.0.0/8.`);
            }
            next.trustedProxies = items.join("\n");
        }
        return next;
    }

    /** What a policy would do to the agents and staff seen recently, and to the administrator asking. */
    private async risk(next: NetworkPolicy, req: any): Promise<LockoutReport> {
        const c = compile(next);
        const needsAgents = next.scopes.agents;
        const needsStaff = next.scopes.web || next.scopes.public;
        const [agents, staff] = await Promise.all([needsAgents ? this.fleet() : [], needsStaff ? this.staffSeen() : []]);
        return lockoutRisk(c, { agents, staff, selfAddress: describeRequest(req).address });
    }

    async preview(orgId: string, input: NetworkAccessInput, req: any): Promise<{ entries: number; report: LockoutReport; scopes: NetworkPolicy["scopes"] }> {
        const next = this.apply(await this.loadFor(orgId), input);
        return { entries: next.entries.length, scopes: next.scopes, report: await this.risk(next, req) };
    }

    async save(orgId: string, actor: Actor, input: NetworkAccessInput, req: any) {
        const cur = await this.loadFor(orgId);
        const next = this.apply(cur, input);
        const c = compile(next);

        if (next.mode !== "off" && next.entries.length === 0) {
            throw new BadRequestException("Add at least one address or range before turning the list on; an empty list would refuse everyone.");
        }
        if (next.mode !== "off" && !SCOPES.some((s) => next.scopes[s])) {
            throw new BadRequestException("Tick at least one scope, or leave the mode on Off.");
        }
        if (c.problem) throw new BadRequestException(c.problem);
        if (next.mode === "enforce" && next.proxyMode === "legacy" && !envPinsProxyConfig()) {
            throw new BadRequestException(
                "Enforcing needs to know which proxies to trust. Choose \"No proxy\", \"Private-network proxy\" or \"Listed proxies\" first: with the old setting, " +
                "anybody who can reach the server directly could write an allowed address in a header.",
            );
        }
        if (next.proxyMode === "list" && parseTrustedList(next.trustedProxies).length === 0) {
            throw new BadRequestException("Add the address of your reverse proxy to the trusted proxy list, or choose another proxy setting.");
        }

        // Enforcing: refuse to quietly cut off the administrator, the agents and the staff that were just seen outside the list.
        let report: LockoutReport | null = null;
        const sameList = JSON.stringify(cur.entries.map((e) => e.cidr)) === JSON.stringify(next.entries.map((e) => e.cidr));
        const relevant = cur.mode !== "enforce" || !sameList || JSON.stringify(cur.scopes) !== JSON.stringify(next.scopes) || cur.emergency !== next.emergency || cur.proxyMode !== next.proxyMode;
        if (next.mode === "enforce" && relevant) {
            report = await this.risk(next, req);
            const selfRisk = (next.scopes.web || next.scopes.public) && (selfWouldBeLockedOut(report) || report.self.suspicious);
            const anyone = (next.scopes.agents && (report.blocked.length || report.unknown.length)) || ((next.scopes.web || next.scopes.public) && report.staffBlocked.length);
            const needSelf = selfRisk && input.confirmSelfLockout !== true;
            const needOthers = !!anyone && input.confirmLockout !== true;
            if (needSelf || needOthers) {
                const parts: string[] = [];
                if (needSelf) {
                    parts.push(report.self.suspicious
                        ? `Your own request appears to come from ${report.self.exempt === "loopback" ? "this server itself" : "an address of this server"} (${report.self.address}), so the proxy setting hides your real address and this list could not protect anything`
                        : `Your own address${report.self.address ? ` (${report.self.address})` : ""} is not on the list, so you would lose access from it`);
                }
                if (needOthers) {
                    const bits: string[] = [];
                    if (next.scopes.agents && report.blocked.length) bits.push(`${report.blocked.length} agent(s) seen recently from outside the list`);
                    if (next.scopes.agents && report.unknown.length) bits.push(`${report.unknown.length} agent(s) with no recorded address yet`);
                    if ((next.scopes.web || next.scopes.public) && report.staffBlocked.length) bits.push(`${report.staffBlocked.length} staff address(es) signed in from recently`);
                    parts.push(`This would refuse ${bits.join(", ")}`);
                }
                throw new ConflictException({
                    statusCode: 409, code: "lockout_risk",
                    message: `${parts.join(". ")}. Check the list, or confirm to enforce anyway.`,
                    needsSelfConfirm: needSelf, needsConfirm: needOthers,
                    blocked: report.blocked, unknown: report.unknown, covered: report.covered,
                    staffBlocked: report.staffBlocked, staffCovered: report.staffCovered, self: report.self,
                });
            }
        }

        const data = {
            mode: next.mode, scopes: next.scopes as any, entries: next.entries as any, emergency_list: next.emergency, monitoring_list: next.monitoring,
            proxy_mode: next.proxyMode, trusted_proxies: next.trustedProxies, cloudflare_header: next.cloudflareHeader, updated_at: new Date(), updated_by: actor.id,
        };
        await this.prisma.network_access_policy.upsert({ where: { organization_id: orgId }, create: { organization_id: orgId, ...data }, update: data });
        this.forget();
        setProxyConfig(proxyConfigOf(next));

        await this.audit.record({
            action: "network_access.update", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email,
            targetType: "organization", targetId: orgId, req,
            details: {
                changes: JSON.stringify(this.diff(cur, next)),
                ...(report && (input.confirmLockout === true || input.confirmSelfLockout === true) ? {
                    lockoutConfirmed: input.confirmLockout === true, selfLockoutConfirmed: input.confirmSelfLockout === true,
                    wouldBlockAgents: report.blocked.length, agentsWithoutAddress: report.unknown.length, wouldBlockStaffAddresses: report.staffBlocked.length,
                } : {}),
            },
        });
        return this.view(orgId, req);
    }

    private diff(cur: NetworkPolicy, next: NetworkPolicy) {
        const changes: Record<string, unknown> = {};
        for (const k of ["mode", "proxyMode", "cloudflareHeader", "trustedProxies", "emergency", "monitoring"] as const) {
            if (cur[k] !== next[k]) changes[k] = { from: cur[k], to: next[k] };
        }
        if (JSON.stringify(cur.scopes) !== JSON.stringify(next.scopes)) changes.scopes = { from: cur.scopes, to: next.scopes };
        const was = new Set(cur.entries.map((e) => e.cidr));
        const is = new Set(next.entries.map((e) => e.cidr));
        const added = [...is].filter((x) => !was.has(x));
        const removed = [...was].filter((x) => !is.has(x));
        if (added.length || removed.length || cur.entries.length !== next.entries.length) {
            changes.entries = { added: added.slice(0, 30), removed: removed.slice(0, 30), addedCount: added.length, removedCount: removed.length, total: next.entries.length };
        } else if (JSON.stringify(cur.entries) !== JSON.stringify(next.entries)) {
            changes.entries = { relabelled: true, total: next.entries.length };
        }
        return Object.keys(changes).length ? changes : "no change";
    }

    /** "Is this address allowed?" Says what the saved policy does with an address in each scope, without changing anything. */
    async test(orgId: string, address: unknown, path?: unknown) {
        const policy = await this.loadFor(orgId);
        const c = compile(policy);
        const ip = normalizeIp(typeof address === "string" ? address.trim().replace(/%.*$/, "") : address);
        if (!ip) throw new BadRequestException("That is not an IP address.");
        const reps: Record<Scope, string> = { agents: "/api/agent/ping", web: "/api/devices", portal: "/api/portal/dashboard", public: "/login", websockets: "/ws" };
        const own = hostAddresses();
        const rows = SCOPES.map((s) => {
            const v = judge(c, { scope: s, address: ip, path: typeof path === "string" && path ? path : reps[s], envIgnored: envIgnoredFor(s), own });
            return { scope: s, label: SCOPE_LABELS[s], enabled: policy.mode !== "off" && policy.scopes[s], allowed: v.allowed, wouldBeLogged: !!v.reason, exempt: v.exempt };
        });
        const health = judge(c, { scope: "public", address: ip, path: "/healthz", health: true, envIgnored: envIgnoresNetworkAllowlist(), own });
        const admin = judge(c, { scope: "web", address: ip, path: "/administration", envIgnored: envIgnoresNetworkAllowlist(), own });
        const inList = c.main.has(ip);
        return {
            address: ip, inList, mode: policy.mode, inEmergencyList: c.emergency.has(ip), inMonitoringList: c.monitoring.has(ip),
            matching: policy.entries.filter((e) => { const one = parseNetworkList(e.cidr); return one.ok && new AddressSet(one.entries).has(ip); }).map((e) => `${e.cidr}${e.label ? ` (${e.label})` : ""}`),
            scopes: rows,
            health: { allowed: health.allowed, exempt: health.exempt },
            administration: { allowed: admin.allowed, exempt: admin.exempt, emergencyPath: emergencyPath("/administration") },
            wouldBeRefused: rows.some((r) => r.enabled && !r.allowed),
        };
    }

    /** One-click "add this address" from a refusal, to the main list (default), the emergency list or the monitoring list. */
    async addAddress(orgId: string, actor: Actor, address: unknown, req: any, opts: { to?: unknown; label?: unknown; group?: unknown } = {}) {
        const ip = normalizeIp(typeof address === "string" ? address.trim() : address);
        if (!ip) throw new BadRequestException("That is not an IP address.");
        const to = opts.to === "emergency" || opts.to === "monitoring" ? opts.to : "main";
        const cur = await this.loadFor(orgId);
        const next: NetworkPolicy = { ...cur, entries: cur.entries.map((e) => ({ ...e })) };
        const c = compile(cur);
        if (to === "main") {
            if (!c.main.has(ip)) next.entries.push({ cidr: ip, label: String(opts.label ?? "").trim().slice(0, LIMITS.label) || "Added from the refusal log", group: String(opts.group ?? "").trim().slice(0, LIMITS.group), note: "" });
        } else {
            const lines = (to === "emergency" ? cur.emergency : cur.monitoring).split(/\r?\n/).filter(Boolean);
            if (!(to === "emergency" ? c.emergency : c.monitoring).has(ip)) lines.push(ip);
            next[to] = lines.join("\n");
        }
        if (JSON.stringify(next) !== JSON.stringify(cur)) {
            const data = { mode: cur.mode, scopes: cur.scopes as any, entries: next.entries as any, emergency_list: next.emergency, monitoring_list: next.monitoring, proxy_mode: cur.proxyMode, trusted_proxies: cur.trustedProxies, cloudflare_header: cur.cloudflareHeader, updated_at: new Date(), updated_by: actor.id };
            await this.prisma.network_access_policy.upsert({ where: { organization_id: orgId }, create: { organization_id: orgId, ...data }, update: data });
            this.forget();
            await this.audit.record({
                action: "network_access.address_added", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email,
                targetType: "organization", targetId: orgId, req, details: { address: ip, list: to },
            });
        }
        return this.view(orgId, req);
    }

    /** Pasted text (one address or range per line, a trailing # comment becomes the label) as rows to add. Changes nothing. */
    parse(text: unknown, group: unknown) {
        const s = String(text ?? "");
        if (s.length > LIMITS.text) throw new BadRequestException("That is too much text to import at once.");
        const g = String(group ?? "").trim().slice(0, LIMITS.group);
        const entries: NetEntry[] = [];
        const errors: Array<{ line: number; text: string; error: string }> = [];
        s.split(/\r?\n/).forEach((line, i) => {
            const m = /^([^#]*)(?:#\s*(.*))?$/.exec(line) ?? [];
            const label = String(m[2] ?? "").trim().slice(0, LIMITS.label);
            for (const tok of String(m[1] ?? "").split(/[\s,;]+/).map((t) => t.trim()).filter(Boolean)) {
                const one = parseNetworkList(tok);
                if (!one.ok) errors.push({ line: i + 1, text: tok.slice(0, 60), error: one.error.replace(/^Line 1 /, "") });
                else if (entries.length < LIMITS.entries) entries.push({ cidr: one.entries[0].raw, label, group: g, note: "" });
            }
        });
        return { entries, errors };
    }

    /** Copies the entries of the older staff sign-in list into the network access list (as a group), changing nothing else. */
    async importStaffList(orgId: string, actor: Actor, req: any) {
        forgetPolicyCache(orgId);
        const staff = await loadStaffPolicy(this.prisma, orgId);
        const parsed = this.parse(staff.ipAllowlist, "Imported staff sign-in list");
        if (parsed.errors.length) throw new BadRequestException("The staff sign-in list has a line that is not an address; fix it in Security Policies first.");
        const cur = await this.loadFor(orgId);
        const have = new Set(cur.entries.map((e) => e.cidr));
        const add = parsed.entries.filter((e) => !have.has(e.cidr)).map((e) => ({ ...e, label: e.label || "Staff sign-in list" }));
        if (add.length) {
            const entries = [...cur.entries, ...add];
            const data = { mode: cur.mode, scopes: cur.scopes as any, entries: entries as any, emergency_list: cur.emergency, monitoring_list: cur.monitoring, proxy_mode: cur.proxyMode, trusted_proxies: cur.trustedProxies, cloudflare_header: cur.cloudflareHeader, updated_at: new Date(), updated_by: actor.id };
            await this.prisma.network_access_policy.upsert({ where: { organization_id: orgId }, create: { organization_id: orgId, ...data }, update: data });
            this.forget();
        }
        await this.audit.record({
            action: "network_access.staff_list_imported", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email,
            targetType: "organization", targetId: orgId, req, details: { added: add.length },
        });
        return this.view(orgId, req);
    }

    /** The refusal log as CSV (spreadsheet formulas neutralised). */
    async refusalsCsv(orgId: string): Promise<string> {
        const rows = await this.prisma.agent_network_refusals.findMany({ where: { organization_id: orgId }, orderBy: { last_at: "desc" }, take: 1000 });
        const head = ["first seen", "last seen", "address", "scope", "kind", "outcome", "reason", "method", "path", "user", "device", "count"];
        const lines = [head.map(csvCell).join(",")];
        for (const r of rows) {
            lines.push([r.first_at, r.last_at, r.address, r.scope, r.family, r.enforced ? "refused" : "log only", r.reason, r.method, r.path, r.user_email, r.device_name, r.count].map(csvCell).join(","));
        }
        return lines.join("\r\n") + "\r\n";
    }
}
