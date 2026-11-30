// backend/src/agent-network/agent-network.policy.ts
// The rules of the agent network list as plain functions (no database, no framework), so they can be tested one by one.
import { BlockList, isIP } from "node:net";
import { normalizeIp, parseAllowlist, type AllowEntry } from "../auth/security-policy";
import { PROXY_MODES, parseTrustedList, type ProxyConfig, type ProxyMode } from "../common/client-ip";

export type AgentNetworkMode = "off" | "log" | "enforce";
export const NETWORK_MODES: readonly AgentNetworkMode[] = ["off", "log", "enforce"];

export type AgentNetworkPolicy = {
    mode: AgentNetworkMode;
    allowlist: string;
    proxyMode: ProxyMode;
    trustedProxies: string;
    cloudflareHeader: boolean;
};

export const DEFAULT_NETWORK_POLICY: AgentNetworkPolicy = { mode: "off", allowlist: "", proxyMode: "legacy", trustedProxies: "", cloudflareHeader: false };

export const proxyConfigOf = (p: AgentNetworkPolicy): ProxyConfig => ({ mode: p.proxyMode, trusted: parseTrustedList(p.trustedProxies), cloudflareHeader: p.cloudflareHeader });

export function fromRow(r: any | null | undefined): AgentNetworkPolicy {
    if (!r) return { ...DEFAULT_NETWORK_POLICY };
    return {
        mode: NETWORK_MODES.includes(r.mode) ? r.mode : "off",
        allowlist: r.allowlist ?? "",
        proxyMode: PROXY_MODES.includes(r.proxy_mode) ? r.proxy_mode : "legacy",
        trustedProxies: r.trusted_proxies ?? "",
        cloudflareHeader: !!r.cloudflare_header,
    };
}

// ---- Which requests are agent traffic ------------------------------------------------------------------------

export type AgentFamily = "enroll" | "check-in" | "update" | "tray" | "websocket";

/** The path the router will see: decoded, lower case (Express routes ignore case), repeated slashes collapsed. */
export function routePath(rawUrl: string): string {
    const raw = String(rawUrl ?? "").split("?")[0].split("#")[0];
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
 * peer says it is an agent (see remote-console.gateway.ts); /ws/shell is agent traffic only for role=agent (the browser side signs in).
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

// ---- The list -------------------------------------------------------------------------------------------------

export type ParsedList = { ok: true; entries: AllowEntry[] } | { ok: false; error: string };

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

export function compileList(entries: AllowEntry[]): BlockList {
    const list = new BlockList();
    for (const e of entries) list.addSubnet(e.address, e.prefix, e.family);
    return list;
}

/** Whether an address is inside the list. An unreadable address is outside; an empty list contains nothing. */
export function addressInList(entries: AllowEntry[], ip: unknown): boolean {
    const addr = normalizeIp(typeof ip === "string" ? ip.replace(/%.*$/, "") : ip);
    if (!addr || entries.length === 0) return false;
    const family = isIP(addr) === 4 ? "ipv4" : "ipv6";
    return compileList(entries.filter((e) => e.family === family)).check(addr, family);
}

export type Verdict = { allowed: boolean; enforced: boolean; reason: string | null };

/**
 * What the policy says about one address. `allowed` is what happens to the request; `reason` is set whenever the address is outside the list
 * (also in log-only mode, where the request still goes through).
 */
export function judgeAddress(policy: AgentNetworkPolicy, address: string | null, opts: { envIgnored?: boolean } = {}): Verdict {
    if (policy.mode === "off" || opts.envIgnored) return { allowed: true, enforced: false, reason: null };
    const parsed = parseNetworkList(policy.allowlist);
    // A damaged or empty list is ignored rather than locking every agent out.
    if (!parsed.ok || parsed.entries.length === 0) return { allowed: true, enforced: false, reason: null };
    if (address && addressInList(parsed.entries, address)) return { allowed: true, enforced: policy.mode === "enforce", reason: null };
    const reason = address ? "address_not_in_list" : "address_unknown";
    return { allowed: policy.mode !== "enforce", enforced: policy.mode === "enforce", reason };
}

// ---- Lockout check --------------------------------------------------------------------------------------------

export type SeenAgent = { deviceId: string | null; name: string; address: string | null; lastSeenAt: Date | null };

export type LockoutReport = {
    /** Seen recently from an address the new list does not cover. */
    blocked: Array<{ deviceId: string | null; name: string; address: string }>;
    /** Seen recently, but this server has no address for them yet (they would be judged when they next connect). */
    unknown: Array<{ deviceId: string | null; name: string }>;
    covered: number;
};

/** Which recently connected agents a list would shut out. Pure so it can be tested against made-up fleets. */
export function lockoutRisk(entries: AllowEntry[], fleet: SeenAgent[]): LockoutReport {
    const out: LockoutReport = { blocked: [], unknown: [], covered: 0 };
    for (const a of fleet) {
        if (!a.address) out.unknown.push({ deviceId: a.deviceId, name: a.name });
        else if (addressInList(entries, a.address)) out.covered++;
        else out.blocked.push({ deviceId: a.deviceId, name: a.name, address: a.address });
    }
    return out;
}
