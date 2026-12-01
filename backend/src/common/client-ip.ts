// backend/src/common/client-ip.ts
// One place that decides which network address a request really came from.
//
// A reverse proxy (Nginx Proxy Manager, Cloudflare, a load balancer) hides the client behind its own address and says who the client
// was in X-Forwarded-For or CF-Connecting-IP. Those headers are only believable when the proxy wrote them: anybody who can reach
// the backend directly can send them too. So the headers are honoured only when the TCP peer is a proxy the administrator trusts.
//
// "legacy" keeps what older versions did (believe the headers whoever sent them) so an upgrade changes nothing by itself.
// It is fine for sign-in rate limiting and audit entries, and it is NOT accepted for enforcing the agent network list.
import { BlockList, isIP } from "node:net";
import { normalizeIp } from "../auth/security-policy";

export type ProxyMode = "legacy" | "none" | "private" | "list";
export const PROXY_MODES: readonly ProxyMode[] = ["legacy", "none", "private", "list"];

export type ProxyConfig = {
    mode: ProxyMode;
    /** Extra proxy addresses or ranges that may speak for a client (mode "private" and "list"). */
    trusted: string[];
    /** Honour CF-Connecting-IP when the peer is a trusted proxy (the server sits behind Cloudflare). */
    cloudflareHeader: boolean;
};

export const DEFAULT_PROXY_CONFIG: ProxyConfig = { mode: "legacy", trusted: [], cloudflareHeader: false };

type ReqLike = { headers?: Record<string, unknown>; socket?: { remoteAddress?: string } };

const headerText = (req: ReqLike, name: string): string => {
    const v = req.headers?.[name];
    if (typeof v === "string") return v;
    if (Array.isArray(v)) return v.join(",");
    return "";
};

/** Addresses of a machine on the same host or private network: where a proxy of your own normally sits. */
const PRIVATE_RANGES: Array<[string, number, "ipv4" | "ipv6"]> = [
    ["127.0.0.0", 8, "ipv4"], ["10.0.0.0", 8, "ipv4"], ["172.16.0.0", 12, "ipv4"], ["192.168.0.0", 16, "ipv4"],
    ["169.254.0.0", 16, "ipv4"], ["100.64.0.0", 10, "ipv4"],
    ["::1", 128, "ipv6"], ["fc00::", 7, "ipv6"], ["fe80::", 10, "ipv6"],
];
const privateList = new BlockList();
for (const [a, p, f] of PRIVATE_RANGES) privateList.addSubnet(a, p, f);

const fam = (ip: string): "ipv4" | "ipv6" => (isIP(ip) === 4 ? "ipv4" : "ipv6");

export function isPrivateAddress(ip: string | null): boolean {
    if (!ip) return false;
    return privateList.check(ip, fam(ip));
}

/** Compiles a list of addresses/ranges; anything unparsable is dropped (the settings screen validates before saving). */
const compiledNetworks = new Map<string, BlockList>();

export function compileNetworks(items: string[]): BlockList {
    if (items.length === 0) return new BlockList();
    const memo = items.join("\n");
    const hit = compiledNetworks.get(memo);
    if (hit) return hit;
    const list = buildNetworks(items);
    if (compiledNetworks.size >= 16) compiledNetworks.clear();
    compiledNetworks.set(memo, list);
    return list;
}

function buildNetworks(items: string[]): BlockList {
    const list = new BlockList();
    for (const raw of items) {
        const [addr, pfx, ...extra] = String(raw).replace(/#.*$/, "").trim().split("/");
        const ip = normalizeIp(addr);
        if (!ip || extra.length) continue;
        const f = fam(ip);
        const max = f === "ipv4" ? 32 : 128;
        let prefix = max;
        if (pfx !== undefined) {
            if (!/^\d{1,3}$/.test(pfx) || Number(pfx) > max) continue;
            prefix = Number(pfx);
        }
        list.addSubnet(ip, prefix, f);
    }
    return list;
}

export function parseTrustedList(text: unknown): string[] {
    return String(text ?? "").split("\n").map((l) => l.replace(/#.*$/, "")).join(" ").split(/[\s,;]+/).map((s) => s.trim()).filter(Boolean);
}

/** The address of the machine that opened the connection, in plain form. */
export function peerAddress(req: ReqLike): string | null {
    return normalizeIp(req.socket?.remoteAddress ?? "");
}

export function resolveClientIp(req: ReqLike, cfg: ProxyConfig = currentProxyConfig): string | null {
    const peer = peerAddress(req);

    if (cfg.mode === "legacy") {
        const cf = headerText(req, "cf-connecting-ip").trim();
        const xff = (headerText(req, "x-forwarded-for").split(",")[0] ?? "").trim();
        return [cf, xff, req.socket?.remoteAddress ?? ""].map((c) => normalizeIp(c)).find((c) => !!c) ?? null;
    }
    if (cfg.mode === "none" || !peer) return peer;

    const extra = compileNetworks(cfg.trusted);
    const isTrusted = (ip: string): boolean =>
        (cfg.mode === "private" && isPrivateAddress(ip)) || extra.check(ip, fam(ip));
    if (!isTrusted(peer)) return peer; // a direct caller: its headers are just text

    if (cfg.cloudflareHeader) {
        const cf = normalizeIp(headerText(req, "cf-connecting-ip"));
        if (cf) return cf;
    }
    const hops = headerText(req, "x-forwarded-for").split(",").map((s) => s.trim()).filter(Boolean);
    // Walk from the proxy end: addresses added by our own proxies are skipped; the first one nobody of ours vouches for is the client.
    // Whatever a client wrote at the start of the header is therefore never reached.
    for (let i = hops.length - 1; i >= 0; i--) {
        const ip = normalizeIp(hops[i]);
        if (!ip) return peer; // garbage in the chain: do not guess
        if (!isTrusted(ip)) return ip;
    }
    const first = hops.length ? normalizeIp(hops[0]) : null;
    return first ?? peer;
}

/**
 * What the resolver can say about one request, for the network access check.
 *  - `viaProxy`: the TCP peer is a proxy this install trusts (modes private and list only).
 *  - `internal`: such a trusted peer connected WITHOUT any forwarding header. Every real client request arrives through a proxy that writes
 *    X-Forwarded-For (the edge router, Caddy, Nginx Proxy Manager, the web app's own rewrite), so a trusted peer with no chain is one of this
 *    install's own components (the web app asking the API something server-side), not a person. In modes legacy and none nothing is "internal".
 */
export function describeRequest(req: ReqLike, cfg: ProxyConfig = currentProxyConfig): { address: string | null; peer: string | null; viaProxy: boolean; internal: boolean } {
    const peer = peerAddress(req);
    const address = resolveClientIp(req, cfg);
    let viaProxy = false;
    if ((cfg.mode === "private" || cfg.mode === "list") && peer) {
        const extra = compileNetworks(cfg.trusted);
        viaProxy = (cfg.mode === "private" && isPrivateAddress(peer)) || extra.check(peer, fam(peer));
    }
    const chained = !!headerText(req, "x-forwarded-for").trim() || (cfg.cloudflareHeader && !!headerText(req, "cf-connecting-ip").trim());
    return { address, peer, viaProxy, internal: viaProxy && !chained };
}

// ---- The process-wide setting -------------------------------------------------------------------------------

let currentProxyConfig: ProxyConfig = envProxyConfig() ?? { ...DEFAULT_PROXY_CONFIG };

/** ADG_TRUSTED_PROXIES: "none", "private", or a comma list of proxy addresses. Overrides the saved setting when set. */
function envProxyConfig(): ProxyConfig | null {
    const v = String(process.env.ADG_TRUSTED_PROXIES ?? "").trim();
    if (!v) return null;
    const cf = ["1", "true", "yes", "on"].includes(String(process.env.ADG_TRUST_CF_CONNECTING_IP ?? "").trim().toLowerCase());
    if (v.toLowerCase() === "none") return { mode: "none", trusted: [], cloudflareHeader: false };
    if (v.toLowerCase() === "private") return { mode: "private", trusted: [], cloudflareHeader: cf };
    return { mode: "list", trusted: parseTrustedList(v), cloudflareHeader: cf };
}

export const envPinsProxyConfig = (): boolean => !!String(process.env.ADG_TRUSTED_PROXIES ?? "").trim();

export function setProxyConfig(cfg: ProxyConfig): void {
    currentProxyConfig = envProxyConfig() ?? cfg;
}
export const getProxyConfig = (): ProxyConfig => currentProxyConfig;

/** The address of a request under the current setting, or null. */
export const clientAddress = (req: ReqLike): string | null => resolveClientIp(req, currentProxyConfig);
