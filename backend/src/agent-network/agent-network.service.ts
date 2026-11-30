// backend/src/agent-network/agent-network.service.ts
import { BadRequestException, ConflictException, Injectable, Logger, OnModuleInit } from "@nestjs/common";
import { PrismaService } from "../storage/prisma.service";
import { OrganizationContextService } from "../storage/organization-context.service";
import { AuditService } from "../audit/audit.service";
import { isDemoMode } from "../demo-mode/demo-mode.rules";
import { bearerToken, hashAgentToken } from "../common/agent-token.util";
import {
    clientAddress, envPinsProxyConfig, getProxyConfig, parseTrustedList, peerAddress, setProxyConfig, PROXY_MODES,
} from "../common/client-ip";
import { normalizeIp } from "../auth/security-policy";
import {
    AgentFamily, AgentNetworkPolicy, DEFAULT_NETWORK_POLICY, NETWORK_MODES, addressInList, fromRow, judgeAddress, lockoutRisk, parseNetworkList,
    proxyConfigOf, type LockoutReport, type SeenAgent,
} from "./agent-network.policy";

/** Switch that lets a server administrator undo the list without being able to reach the console. */
export const envIgnoresAgentAllowlist = (): boolean =>
    ["1", "true", "yes", "on"].includes(String(process.env.ADG_IGNORE_AGENT_IP_ALLOWLIST ?? "").trim().toLowerCase());

const POLICY_CACHE_MS = 5_000;
const TOKEN_CACHE_MS = 60_000;
const TOKEN_CACHE_MAX = 5_000;
const SEEN_WRITE_MS = 10 * 60_000;
const REFUSAL_REPEAT_MS = 60_000;
const KEEP_REFUSALS = 500;
const FLEET_WINDOW_DAYS = 7;

type Actor = { id: string; email?: string | null };
type Known = { at: number; agentId: string | null; deviceId: string | null; name: string | null };

export type AgentNetworkInput = {
    mode?: unknown; allowlist?: unknown; proxyMode?: unknown; trustedProxies?: unknown; cloudflareHeader?: unknown; confirmLockout?: unknown;
};

@Injectable()
export class AgentNetworkService implements OnModuleInit {
    private readonly log = new Logger(AgentNetworkService.name);
    private cached: { at: number; orgId: string; policy: AgentNetworkPolicy } | null = null;
    private readonly tokens = new Map<string, Known>();
    private readonly seenWritten = new Map<string, { at: number; address: string }>();
    private readonly recentRefusal = new Map<string, { id: Promise<string>; at: number }>();
    private inserts = 0;

    constructor(
        private readonly prisma: PrismaService,
        private readonly orgs: OrganizationContextService,
        private readonly audit: AuditService,
    ) { }

    async onModuleInit() {
        try { await this.policy(); } catch { /* the first request reads it again */ }
    }

    // ---- Reading the policy (cached) -------------------------------------------------------------------------

    /** The policy of the install's organization. A failed read keeps the last good copy, and starts from "off". */
    async policy(): Promise<AgentNetworkPolicy> {
        const hit = this.cached;
        if (hit && Date.now() - hit.at < POLICY_CACHE_MS) return hit.policy;
        try {
            const orgId = await this.orgs.getDefaultOrganizationId();
            const row = await this.prisma.agent_network_policy.findUnique({ where: { organization_id: orgId } });
            const policy = fromRow(row);
            this.cached = { at: Date.now(), orgId, policy };
            setProxyConfig(proxyConfigOf(policy));
            return policy;
        } catch (e: any) {
            this.log.warn(`Agent network policy could not be read: ${e?.message ?? e}`);
            return hit?.policy ?? { ...DEFAULT_NETWORK_POLICY };
        }
    }

    forget() { this.cached = null; }

    // ---- The check every agent request goes through ----------------------------------------------------------

    /**
     * Decides whether one agent request may go on. Never throws: a failure here must not take agents offline.
     * `req` is the Express request or the WebSocket upgrade request.
     */
    async check(req: any, family: AgentFamily, via: { method?: string; path?: string } = {}): Promise<{ block: boolean }> {
        try {
            if (isDemoMode()) return { block: false };
            const policy = await this.policy();
            const address = clientAddress(req);
            const known = await this.identify(req);
            if (known?.agentId && address) this.noteSeen(known, address);
            const verdict = judgeAddress(policy, address, { envIgnored: envIgnoresAgentAllowlist() });
            if (verdict.reason) {
                void this.recordRefusal(address ?? "unknown", family, verdict.reason, !verdict.allowed, known, via).catch(() => undefined);
            }
            return { block: !verdict.allowed };
        } catch (e: any) {
            this.log.warn(`Agent network check failed open: ${e?.message ?? e}`);
            return { block: false };
        }
    }

    private async identify(req: any): Promise<Known | null> {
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

    private async recordRefusal(address: string, family: AgentFamily, reason: string, enforced: boolean, known: Known | null, via: { method?: string; path?: string }) {
        const orgId = this.cached?.orgId ?? (await this.orgs.getDefaultOrganizationId());
        const key = `${address}|${family}|${enforced}`;
        const prev = this.recentRefusal.get(key);
        const now = Date.now();
        if (prev && now - prev.at < REFUSAL_REPEAT_MS) {
            const id = await prev.id;
            await this.prisma.$executeRaw`UPDATE agent_network_refusals SET count = count + 1, last_at = now() WHERE id = ${id}::uuid`;
            return;
        }
        const path = (via.path ?? "").split("?")[0].slice(0, 200) || null; // never the query string: it can carry tokens
        if (this.recentRefusal.size > 5_000) this.recentRefusal.clear();
        // Registered before the insert finishes, so a burst of refusals from one address becomes one row with a count.
        const created = this.prisma.agent_network_refusals.create({
            data: {
                organization_id: orgId, address: address.slice(0, 80), family, method: via.method?.slice(0, 10) ?? null, path, reason, enforced,
                device_id: known?.deviceId ?? null, device_name: known?.name ?? null,
            },
            select: { id: true },
        }).then((r) => r.id);
        this.recentRefusal.set(key, { id: created, at: now });
        created.catch(() => this.recentRefusal.delete(key));
        await created;
        if (++this.inserts % 50 === 0) {
            await this.prisma.$executeRaw`
                DELETE FROM agent_network_refusals WHERE organization_id = ${orgId}::uuid AND id IN (
                    SELECT id FROM agent_network_refusals WHERE organization_id = ${orgId}::uuid ORDER BY last_at DESC OFFSET ${KEEP_REFUSALS})`;
        }
    }

    // ---- Administration > Security ---------------------------------------------------------------------------

    async view(orgId: string, req: any) {
        this.cached = null;
        const policy = await this.loadFor(orgId);
        const since = new Date(Date.now() - 24 * 3_600_000);
        const [recent, enforced, wouldBlock] = await Promise.all([
            this.prisma.agent_network_refusals.findMany({ where: { organization_id: orgId }, orderBy: { last_at: "desc" }, take: 50 }),
            this.prisma.agent_network_refusals.aggregate({ _sum: { count: true }, where: { organization_id: orgId, enforced: true, last_at: { gte: since } } }),
            this.prisma.agent_network_refusals.aggregate({ _sum: { count: true }, where: { organization_id: orgId, enforced: false, last_at: { gte: since } } }),
        ]);
        const header = (n: string) => { const v = req?.headers?.[n]; return typeof v === "string" ? v.slice(0, 300) : null; };
        return {
            ...policy,
            env: { ignored: envIgnoresAgentAllowlist(), proxyPinned: envPinsProxyConfig() },
            effectiveProxy: getProxyConfig(),
            yourIp: clientAddress(req),
            connection: { peer: peerAddress(req), forwardedFor: header("x-forwarded-for"), cfConnectingIp: header("cf-connecting-ip") },
            counts: { refusedLast24h: enforced._sum.count ?? 0, wouldRefuseLast24h: wouldBlock._sum.count ?? 0 },
            refusals: recent.map((r) => ({
                id: r.id, address: r.address, family: r.family, method: r.method, path: r.path, deviceId: r.device_id, deviceName: r.device_name,
                reason: r.reason, enforced: r.enforced, count: r.count, firstAt: r.first_at, lastAt: r.last_at,
            })),
        };
    }

    private async loadFor(orgId: string): Promise<AgentNetworkPolicy> {
        const row = await this.prisma.agent_network_policy.findUnique({ where: { organization_id: orgId } });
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

    async preview(list: string): Promise<{ parsed: number; report: LockoutReport }> {
        const parsed = parseNetworkList(String(list ?? ""));
        if (!parsed.ok) throw new BadRequestException(parsed.error);
        return { parsed: parsed.entries.length, report: lockoutRisk(parsed.entries, await this.fleet()) };
    }

    async save(orgId: string, actor: Actor, input: AgentNetworkInput, req: any) {
        const cur = await this.loadFor(orgId);
        const next: AgentNetworkPolicy = { ...cur };

        if (input.mode !== undefined) {
            if (!NETWORK_MODES.includes(input.mode as any)) throw new BadRequestException("The mode must be off, log or enforce.");
            next.mode = input.mode as any;
        }
        if (input.proxyMode !== undefined) {
            if (!PROXY_MODES.includes(input.proxyMode as any)) throw new BadRequestException("The proxy setting must be legacy, none, private or list.");
            next.proxyMode = input.proxyMode as any;
        }
        if (input.cloudflareHeader !== undefined) {
            if (typeof input.cloudflareHeader !== "boolean") throw new BadRequestException("cloudflareHeader must be true or false.");
            next.cloudflareHeader = input.cloudflareHeader;
        }
        if (input.allowlist !== undefined) {
            const text = String(input.allowlist ?? "");
            if (text.length > 50_000) throw new BadRequestException("The address list is too long.");
            const parsed = parseNetworkList(text);
            if (!parsed.ok) throw new BadRequestException(parsed.error);
            next.allowlist = parsed.entries.map((e) => e.raw).join("\n");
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

        const entries = parseNetworkList(next.allowlist);
        const count = entries.ok ? entries.entries.length : 0;
        if (next.mode !== "off" && count === 0) {
            throw new BadRequestException("Add at least one address or range before turning the list on; an empty list would refuse every agent.");
        }
        if (next.mode === "enforce" && next.proxyMode === "legacy" && !envPinsProxyConfig()) {
            throw new BadRequestException(
                "Enforcing needs to know which proxies to trust. Choose \"No proxy\", \"Private-network proxy\" or \"Listed proxies\" first: with the old setting, " +
                "anybody who can reach the server directly could write an allowed address in a header.",
            );
        }
        if (next.proxyMode === "list" && parseTrustedList(next.trustedProxies).length === 0) {
            throw new BadRequestException("Add the address of your reverse proxy to the trusted proxy list, or choose another proxy setting.");
        }

        // Enforcing: refuse to quietly cut off agents that were just seen from outside the list.
        let report: LockoutReport | null = null;
        const changed = JSON.stringify(cur) !== JSON.stringify(next);
        if (next.mode === "enforce" && changed && entries.ok) {
            report = lockoutRisk(entries.entries, await this.fleet());
            if ((report.blocked.length || report.unknown.length) && input.confirmLockout !== true) {
                throw new ConflictException({
                    statusCode: 409,
                    code: "lockout_risk",
                    message: `${report.blocked.length} agent(s) seen recently are outside this list and would be refused` +
                        (report.unknown.length ? `, and ${report.unknown.length} more have no recorded address yet` : "") +
                        ". Check the list, or confirm to enforce anyway.",
                    blocked: report.blocked, unknown: report.unknown, covered: report.covered,
                });
            }
        }

        const data = {
            mode: next.mode, allowlist: next.allowlist, proxy_mode: next.proxyMode, trusted_proxies: next.trustedProxies,
            cloudflare_header: next.cloudflareHeader, updated_at: new Date(), updated_by: actor.id,
        };
        await this.prisma.agent_network_policy.upsert({ where: { organization_id: orgId }, create: { organization_id: orgId, ...data }, update: data });
        this.forget();
        setProxyConfig(proxyConfigOf(next));

        const changes: Record<string, { from: unknown; to: unknown }> = {};
        for (const k of Object.keys(next) as (keyof AgentNetworkPolicy)[]) {
            if (JSON.stringify(cur[k]) !== JSON.stringify(next[k])) changes[k] = { from: cur[k], to: next[k] };
        }
        await this.audit.record({
            action: "agent_network.update", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email,
            targetType: "organization", targetId: orgId, req,
            details: {
                changes: Object.keys(changes).length ? JSON.stringify(changes) : "no change",
                ...(report && (report.blocked.length || report.unknown.length) ? { lockoutConfirmed: true, wouldBlock: report.blocked.length, noAddress: report.unknown.length } : {}),
            },
        });
        return this.view(orgId, req);
    }

    /** "Is this address allowed?" Says what the saved list does with an address, without changing anything. */
    async test(orgId: string, address: unknown) {
        const policy = await this.loadFor(orgId);
        const ip = normalizeIp(typeof address === "string" ? address.trim().replace(/%.*$/, "") : address);
        if (!ip) throw new BadRequestException("That is not an IP address.");
        const parsed = parseNetworkList(policy.allowlist);
        const entries = parsed.ok ? parsed.entries : [];
        const inList = addressInList(entries, ip);
        const verdict = judgeAddress(policy, ip, { envIgnored: envIgnoresAgentAllowlist() });
        return { address: ip, inList, mode: policy.mode, wouldBeRefused: !verdict.allowed, wouldBeLogged: !!verdict.reason, matching: entries.filter((e) => addressInList([e], ip)).map((e) => e.raw) };
    }

    /** One-click "add this address to the list" from a refusal. */
    async addAddress(orgId: string, actor: Actor, address: unknown, req: any) {
        const ip = normalizeIp(typeof address === "string" ? address.trim() : address);
        if (!ip) throw new BadRequestException("That is not an IP address.");
        const cur = await this.loadFor(orgId);
        const parsed = parseNetworkList(cur.allowlist);
        const entries = parsed.ok ? parsed.entries : [];
        if (!addressInList(entries, ip)) {
            const text = [...entries.map((e) => e.raw), ip].join("\n");
            const data = { allowlist: text, updated_at: new Date(), updated_by: actor.id };
            await this.prisma.agent_network_policy.upsert({
                where: { organization_id: orgId },
                create: { organization_id: orgId, mode: cur.mode, proxy_mode: cur.proxyMode, trusted_proxies: cur.trustedProxies, cloudflare_header: cur.cloudflareHeader, ...data },
                update: data,
            });
            this.forget();
            await this.audit.record({
                action: "agent_network.address_added", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email,
                targetType: "organization", targetId: orgId, req, details: { address: ip },
            });
        }
        return this.view(orgId, req);
    }
}
