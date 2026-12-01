// backend/src/network-access/network-access.policy.ts
// The rules of the product-wide network access list as plain functions (no database, no framework), so they can be tested one by one.
//
// One list of allowed networks, one mode (off / log only / enforce), and a set of scopes that say which kinds of traffic the list applies to.
import { BlockList, isIP } from "node:net";
import * as os from "node:os";
import { normalizeIp, parseAllowlist, type AllowEntry } from "../auth/security-policy";
import { PROXY_MODES, parseTrustedList, type ProxyConfig, type ProxyMode } from "../common/client-ip";

export type NetworkMode = "off" | "log" | "enforce";
export const NETWORK_MODES: readonly NetworkMode[] = ["off", "log", "enforce"];

/** The kinds of traffic the list can apply to. */
export const SCOPES = ["agents", "web", "portal", "public", "websockets"] as const;
export type Scope = (typeof SCOPES)[number];
export const SCOPE_LABELS: Record<Scope, string> = {
    agents: "Agents",
    web: "Web console and API",
    portal: "Customer portal",
    public: "Public pages (login, health, static files)",
    websockets: "WebSockets (live console, remote sessions)",
};
export type Scopes = Record<Scope, boolean>;
export const ALL_SCOPES_ON: Scopes = { agents: true, web: true, portal: true, public: true, websockets: true };
/** What the agent network list covered before it became this list: agents only. Used to carry an existing setting over unchanged. */
export const AGENTS_ONLY: Scopes = { agents: true, web: false, portal: false, public: false, websockets: false };

export const LIMITS = { entries: 2000, label: 80, group: 60, note: 200, text: 50_000 } as const;

export type NetEntry = { cidr: string; label: string; group: string; note: string };

export type NetworkPolicy = {
    mode: NetworkMode;
    scopes: Scopes;
    entries: NetEntry[];
    /** Text list (one address or range per line): always allowed for the Administration > Security area only. */
    emergency: string;
    /** Text list: allowed to reach the health endpoints only. */
    monitoring: string;
    proxyMode: ProxyMode;
    trustedProxies: string;
    cloudflareHeader: boolean;
};

export const DEFAULT_POLICY: NetworkPolicy = {
    mode: "off", scopes: { ...ALL_SCOPES_ON }, entries: [], emergency: "", monitoring: "", proxyMode: "legacy", trustedProxies: "", cloudflareHeader: false,
};

export const freshPolicy = (): NetworkPolicy => ({ ...DEFAULT_POLICY, scopes: { ...ALL_SCOPES_ON }, entries: [] });

export const proxyConfigOf = (p: NetworkPolicy): ProxyConfig => ({ mode: p.proxyMode, trusted: parseTrustedList(p.trustedProxies), cloudflareHeader: p.cloudflareHeader });

const asScopes = (v: unknown, fallback: Scopes): Scopes => {
    const out = { ...fallback };
    if (v && typeof v === "object") for (const s of SCOPES) if (typeof (v as any)[s] === "boolean") out[s] = (v as any)[s];
    return out;
};

const str = (v: unknown, max: number): string => (typeof v === "string" ? v.trim().slice(0, max) : "");

export function fromRow(r: any | null | undefined): NetworkPolicy {
    if (!r) return freshPolicy();
    const raw = Array.isArray(r.entries) ? r.entries : [];
    const entries: NetEntry[] = [];
    for (const e of raw) {
        if (e && typeof e === "object" && typeof e.cidr === "string") {
            entries.push({ cidr: e.cidr.trim(), label: str(e.label, LIMITS.label), group: str(e.group, LIMITS.group), note: str(e.note, LIMITS.note) });
        }
    }
    return {
        mode: NETWORK_MODES.includes(r.mode) ? r.mode : "off",
        scopes: asScopes(r.scopes, ALL_SCOPES_ON),
        entries,
        emergency: r.emergency_list ?? "",
        monitoring: r.monitoring_list ?? "",
        proxyMode: PROXY_MODES.includes(r.proxy_mode) ? r.proxy_mode : "legacy",
        trustedProxies: r.trusted_proxies ?? "",
        cloudflareHeader: !!r.cloudflare_header,
    };
}

// ---- Which requests are which kind of traffic ------------------------------------------------------------------

export type AgentFamily = "enroll" | "check-in" | "update" | "tray" | "websocket";

/** The path the router will see: decoded, lower case (Express routes ignore case), repeated slashes collapsed. */
export function routePath(rawUrl: string): string {
    let raw = String(rawUrl ?? "").split("?")[0].split("#")[0];
    // A request line in absolute form ("GET http://host/api/devices") is routed by its path, so it is judged by its path too.
    raw = raw.replace(/^[a-z][a-z0-9+.-]*:\/\/[^/]*/i, "");
    let p = raw;
    // Decode up to twice so %252f style tricks do not hide a prefix; an undecodable path is judged as written.
    for (let i = 0; i < 2; i++) {
        try { const d = decodeURIComponent(p); if (d === p) break; p = d; } catch { break; }
    }
    return p.toLowerCase().split(String.fromCharCode(92)).join("/").replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
}

/** Which kind of agent traffic this HTTP request is, or null when it is not agent traffic. */
export function agentFamilyOfHttp(rawUrl: string): AgentFamily | null {
    const p = routePath(rawUrl);
    if (p === "/api/agent/enroll") return "enroll";
    if (p === "/api/agent/tray" || p.startsWith("/api/agent/tray/")) return "tray";
    if (p === "/api/agent/updates" || p.startsWith("/api/agent/updates/") || p === "/api/provisioning/agent-packages" || p.startsWith("/api/provisioning/agent-packages/")) return "update";
    if (p === "/api/agent" || p.startsWith("/api/agent/")) return "check-in";
    return null;
}

/**
 * Which WebSocket upgrades are agent traffic. /ws/remote-console is shared with the browser (technician) side, so it is decided when the
 * peer says which side it is (see remote-console.gateway.ts); /ws/shell is agent traffic only for role=agent (the browser side signs in).
 */
export function agentFamilyOfUpgrade(rawUrl: string): AgentFamily | null {
    const p = routePath(rawUrl);
    if (p === "/ws/agent" || p === "/ws/desktop-tunnel") return "websocket";
    if (p === "/ws/shell") {
        const q = String(rawUrl).split("?")[1]?.split("#")[0] ?? "";
        const role = new URLSearchParams(q).get("role");
        return String(role ?? "").toLowerCase() === "agent" ? "websocket" : null;
    }
    return null;
}

export type Classified = { scope: Scope; family: AgentFamily | null; health: boolean; internal: boolean };

/** The path the web app asks the API about itself. Not under /api, so the web app's own rewrite never exposes it to the outside. */
export const WEB_CHECK_PATH = "/internal/netaccess/web-check";

const PUBLIC_API = [/^\/api\/auth(\/|$)/, /^\/api\/auth-legacy(\/|$)/, /^\/api\/branding(\/|$)/, /^\/api\/public(\/|$)/, /^\/api\/survey(\/|$)/, /^\/api\/portal\/survey(\/|$)/, /^\/api\/demo(\/|$)/,
    /^\/api\/provisioning\/installer-bundles\/[^/]+\/download$/];

/** Which scope an HTTP request belongs to. */
export function classifyHttp(rawUrl: string): Classified {
    const p = routePath(rawUrl);
    if (p === WEB_CHECK_PATH) return { scope: "public", family: null, health: false, internal: true };
    if (p === "/healthz" || p.startsWith("/healthz/")) return { scope: "public", family: null, health: true, internal: false };
    const family = agentFamilyOfHttp(rawUrl);
    if (family) return { scope: "agents", family, health: false, internal: false };
    const mk = (scope: Scope): Classified => ({ scope, family: null, health: false, internal: false });
    if (PUBLIC_API.some((re) => re.test(p))) return mk("public");
    if (p === "/api/portal" || p.startsWith("/api/portal/")) return mk("portal");
    if (p === "/api" || p.startsWith("/api/")) return mk("web");
    return mk("public"); // /static, /docs and anything else the API serves that is not an API call
}

export type ClassifiedUpgrade = { scope: Scope; family: AgentFamily | null; ambiguous: boolean };

export function classifyUpgrade(rawUrl: string): ClassifiedUpgrade {
    const family = agentFamilyOfUpgrade(rawUrl);
    if (family) return { scope: "agents", family, ambiguous: false };
    // The technician and the agent both connect here; the first message says which. The upgrade is only refused early when BOTH readings refuse it.
    if (routePath(rawUrl) === "/ws/remote-console") return { scope: "websockets", family: null, ambiguous: true };
    return { scope: "websockets", family: null, ambiguous: false };
}

/** Which scope a page of the web app belongs to (used by the web app's own proxy, which keeps a copy of this table). */
export function classifyPage(pathname: string, opts: { portalHost?: boolean } = {}): Scope {
    const p = routePath(pathname);
    if (/^\/(_next|static|images|fonts)(\/|$)/.test(p) || /^\/(login|pay|survey)(\/|$)/.test(p) || p === "/auth/login" || /^\/[^/]+\.(ico|png|svg|txt|xml|webmanifest|jpg|jpeg|webp|css|js|map|woff2?)$/.test(p)) return "public";
    if (opts.portalHost || p === "/portal" || p.startsWith("/portal/")) return "portal";
    return "web";
}

// ---- The lists ------------------------------------------------------------------------------------------------

export type ParsedList = { ok: true; entries: AllowEntry[] } | { ok: false; error: string };

/** Parses a text list (one address or range per line, '#' starts a comment). A /0 range is refused: it would allow everyone. */
export function parseNetworkList(text: string): ParsedList {
    try {
        const entries = parseAllowlist(text);
        for (const e of entries) {
            if (e.prefix === 0) return { ok: false, error: `"${e.raw}" would allow every address. Leave the mode on Off instead of listing everything.` };
        }
        return { ok: true, entries };
    } catch (e: any) {
        return { ok: false, error: String(e?.message ?? e) };
    }
}

export type EntriesResult = { ok: true; entries: NetEntry[]; parsed: AllowEntry[] } | { ok: false; error: string };

/** Validates the structured list the console sends. Names the first bad row. */
export function sanitizeEntries(input: unknown): EntriesResult {
    if (!Array.isArray(input)) return { ok: false, error: "The list of networks must be an array." };
    if (input.length > LIMITS.entries) return { ok: false, error: `At most ${LIMITS.entries} networks can be listed.` };
    const out: NetEntry[] = [];
    const parsed: AllowEntry[] = [];
    const seen = new Set<string>();
    for (let i = 0; i < input.length; i++) {
        const e = input[i];
        if (!e || typeof e !== "object" || typeof (e as any).cidr !== "string") return { ok: false, error: `Row ${i + 1} has no address.` };
        const cidr = (e as any).cidr.replace(/#.*$/, "").trim();
        const one = parseNetworkList(cidr);
        if (!one.ok) return { ok: false, error: `Row ${i + 1}: ${one.error.replace(/^Line 1 /, "")}` };
        if (one.entries.length !== 1) return { ok: false, error: `Row ${i + 1} ("${cidr.slice(0, 60)}") is not a single address or range.` };
        const label = str((e as any).label, LIMITS.label + 1);
        const group = str((e as any).group, LIMITS.group + 1);
        const note = str((e as any).note, LIMITS.note + 1);
        if (label.length > LIMITS.label) return { ok: false, error: `The label of row ${i + 1} is longer than ${LIMITS.label} characters.` };
        if (group.length > LIMITS.group) return { ok: false, error: `The group name of row ${i + 1} is longer than ${LIMITS.group} characters.` };
        if (note.length > LIMITS.note) return { ok: false, error: `The note of row ${i + 1} is longer than ${LIMITS.note} characters.` };
        const key = `${one.entries[0].address}/${one.entries[0].prefix}|${group}`;
        if (seen.has(key)) continue; // the same range twice in one group is one row
        seen.add(key);
        out.push({ cidr: one.entries[0].raw, label, group, note });
        parsed.push(one.entries[0]);
    }
    return { ok: true, entries: out, parsed };
}

/** A set of address ranges, compiled once. */
export class AddressSet {
    private readonly v4 = new BlockList();
    private readonly v6 = new BlockList();
    readonly size: number;
    constructor(entries: AllowEntry[]) {
        for (const e of entries) (e.family === "ipv4" ? this.v4 : this.v6).addSubnet(e.address, e.prefix, e.family);
        this.size = entries.length;
    }
    has(ip: unknown): boolean {
        const addr = normalizeIp(typeof ip === "string" ? ip.replace(/%.*$/, "") : ip);
        if (!addr || this.size === 0) return false;
        return isIP(addr) === 4 ? this.v4.check(addr, "ipv4") : this.v6.check(addr, "ipv6");
    }
}

/** Whether an address is inside a list of entries. An unreadable address is outside; an empty list contains nothing. */
export const addressInList = (entries: AllowEntry[], ip: unknown): boolean => new AddressSet(entries).has(ip);

/** A policy ready to judge many requests: the three lists parsed and compiled once. `usable` is false when the main list is empty or damaged. */
export type Compiled = {
    policy: NetworkPolicy;
    usable: boolean;
    main: AddressSet;
    emergency: AddressSet;
    monitoring: AddressSet;
    problem: string | null;
};

export function compile(policy: NetworkPolicy): Compiled {
    const rows = sanitizeEntries(policy.entries);
    const emergency = parseNetworkList(policy.emergency);
    const monitoring = parseNetworkList(policy.monitoring);
    const problem = !rows.ok ? rows.error : !emergency.ok ? emergency.error : !monitoring.ok ? monitoring.error : null;
    // A damaged list is ignored rather than locking everyone out.
    const main = rows.ok ? new AddressSet(rows.parsed) : new AddressSet([]);
    return {
        policy,
        usable: !problem && main.size > 0,
        main,
        emergency: new AddressSet(emergency.ok ? emergency.entries : []),
        monitoring: new AddressSet(monitoring.ok ? monitoring.entries : []),
        problem,
    };
}

// ---- Always allowed ---------------------------------------------------------------------------------------------

const LOOPBACK = new BlockList();
LOOPBACK.addSubnet("127.0.0.0", 8, "ipv4");
LOOPBACK.addAddress("::1", "ipv6");

export function isLoopback(ip: string | null): boolean {
    if (!ip) return false;
    return LOOPBACK.check(ip, isIP(ip) === 4 ? "ipv4" : "ipv6");
}

let ownCache: { at: number; set: Set<string> } | null = null;
/** The addresses of this machine's own network interfaces. A request from the machine itself (a monitor on the same host, the installer's own check) is never refused. */
export function hostAddresses(now = Date.now()): Set<string> {
    if (ownCache && now - ownCache.at < 30_000) return ownCache.set;
    const set = new Set<string>();
    try {
        for (const list of Object.values(os.networkInterfaces())) for (const i of list ?? []) { const a = normalizeIp(i.address.replace(/%.*$/, "")); if (a) set.add(a); }
    } catch { /* an unreadable interface list means only loopback is exempt */ }
    ownCache = { at: now, set };
    return set;
}

/** Pages and calls an Emergency address may reach: signing in, and the Administration > Security area. Nothing else. */
const EMERGENCY_PATHS: RegExp[] = [
    /^\/(login|administration)(\/|$)/,
    /^\/(_next|static|images|fonts)(\/|$)/,
    /^\/[^/]+\.(ico|png|svg|txt|webmanifest|css|js|map|woff2?)$/,
    /^\/api\/auth(\/|$)/,
    /^\/api\/branding$/,
    /^\/api\/users\/me(\/|$)/,
    /^\/api\/admin\/(network-access|security-policies)(\/|$)/,
];
export const emergencyPath = (p: string): boolean => EMERGENCY_PATHS.some((re) => re.test(routePath(p)));

// ---- Judging ------------------------------------------------------------------------------------------------

export type Verdict = {
    allowed: boolean;
    enforced: boolean;
    /** Set whenever the request is outside the list (also in log-only mode, where it still goes through). */
    reason: "address_not_in_list" | "address_unknown" | null;
    /** Why a request was let through without being on the list. */
    exempt: "loopback" | "own" | "monitoring" | "emergency" | "internal" | null;
};
const PASS: Verdict = { allowed: true, enforced: false, reason: null, exempt: null };

export type JudgeCtx = {
    scope: Scope;
    address: string | null;
    path?: string;
    health?: boolean;
    /** Set by the caller for a call the web app made to the API itself (see describeRequest). */
    internal?: boolean;
    envIgnored?: boolean;
    own?: Set<string>;
};

/** What the policy says about one request. Pure: the caller supplies the address and what it knows about the request. */
export function judge(c: Compiled, ctx: JudgeCtx): Verdict {
    const { policy } = c;
    if (policy.mode === "off" || ctx.envIgnored) return PASS;
    if (!policy.scopes[ctx.scope]) return PASS;
    if (!c.usable) return PASS;
    const enforced = policy.mode === "enforce";
    const exempt = (why: NonNullable<Verdict["exempt"]>): Verdict => ({ allowed: true, enforced, reason: null, exempt: why });
    // The web app's own calls are never agents or sockets, so those two scopes are always judged by the peer's address (as the agent list always was).
    if (ctx.internal && ctx.scope !== "agents" && ctx.scope !== "websockets") return exempt("internal");
    const a = ctx.address ? normalizeIp(ctx.address) : null;
    if (a) {
        if (isLoopback(a)) return exempt("loopback");
        if ((ctx.own ?? hostAddresses()).has(a)) return exempt("own");
        if (c.main.has(a)) return { allowed: true, enforced, reason: null, exempt: null };
        if (ctx.health && c.monitoring.has(a)) return exempt("monitoring");
        if (ctx.path !== undefined && !ctx.health && c.emergency.has(a) && emergencyPath(ctx.path)) return exempt("emergency");
    }
    const reason = a ? "address_not_in_list" : "address_unknown";
    return { allowed: !enforced, enforced, reason, exempt: null };
}

// ---- Lockout check --------------------------------------------------------------------------------------------

export type SeenAgent = { deviceId: string | null; name: string; address: string | null; lastSeenAt: Date | null };
export type SeenStaff = { address: string; users: string[]; sessions: number };

export type LockoutReport = {
    /** Agents seen recently from an address the new list does not cover. */
    blocked: Array<{ deviceId: string | null; name: string; address: string }>;
    /** Seen recently, but this server has no address for them yet (they would be judged when they next connect). */
    unknown: Array<{ deviceId: string | null; name: string }>;
    covered: number;
    /** Staff addresses (from recent sign-ins) the list does not cover. */
    staffBlocked: SeenStaff[];
    staffCovered: number;
    /** The administrator making the change. `suspicious`: the address is this server itself, which means the proxy setting hides the real client. */
    self: { address: string | null; covered: boolean; exempt: "loopback" | "own" | "emergency" | null; suspicious: boolean };
};

/** Which recently connected agents and signed-in staff a list would shut out. Pure so it can be tested against made-up fleets. */
export function lockoutRisk(c: Compiled, input: { agents?: SeenAgent[]; staff?: SeenStaff[]; selfAddress?: string | null; own?: Set<string> }): LockoutReport {
    const out: LockoutReport = { blocked: [], unknown: [], covered: 0, staffBlocked: [], staffCovered: 0, self: { address: input.selfAddress ?? null, covered: false, exempt: null, suspicious: false } };
    const own = input.own ?? hostAddresses();
    const exemptFor = (ip: string): boolean => isLoopback(ip) || own.has(ip);
    for (const a of input.agents ?? []) {
        if (!a.address) out.unknown.push({ deviceId: a.deviceId, name: a.name });
        else if (c.main.has(a.address) || exemptFor(a.address)) out.covered++;
        else out.blocked.push({ deviceId: a.deviceId, name: a.name, address: a.address });
    }
    for (const s of input.staff ?? []) {
        if (c.main.has(s.address) || exemptFor(s.address)) out.staffCovered++;
        else out.staffBlocked.push(s);
    }
    const me = input.selfAddress ? normalizeIp(input.selfAddress) : null;
    if (me) {
        if (isLoopback(me)) { out.self.exempt = "loopback"; out.self.suspicious = true; }
        else if (own.has(me)) { out.self.exempt = "own"; out.self.suspicious = true; }
        else if (c.main.has(me)) out.self.covered = true;
        else if (c.emergency.has(me)) out.self.exempt = "emergency";
    }
    return out;
}

/** Whether the administrator would lose access from their own address (it is not on the list and not exempt). */
export const selfWouldBeLockedOut = (r: LockoutReport): boolean => !r.self.covered && !r.self.exempt;
