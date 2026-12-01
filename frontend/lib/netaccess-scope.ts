// Which kind of traffic a page request of the web app is, for the network access list (Administration > Security > Network access).
//
// The API keeps the same table for its own routes (backend/src/network-access/network-access.policy.ts, classifyPage). backend/test/netaccess-proxy-parity.cjs
// runs both over the same paths, so they cannot drift apart. Keep this file free of imports: the test loads it on its own.

export type NetScope = "agents" | "web" | "portal" | "public" | "websockets";

/** The path as the router will see it: decoded (twice at most), lower case, repeated slashes collapsed. */
export function routePath(raw: string): string {
    let p = String(raw ?? "").split("?")[0].split("#")[0];
    for (let i = 0; i < 2; i++) {
        try { const d = decodeURIComponent(p); if (d === p) break; p = d; } catch { break; }
    }
    return p.toLowerCase().split(String.fromCharCode(92)).join("/").replace(/\/{2,}/g, "/").replace(/\/+$/, "") || "/";
}

/** Static files, the sign-in page and the pages customers open from an emailed link are "public"; portal pages "portal"; everything else "web". */
export function pageScope(pathname: string, opts: { portalHost?: boolean } = {}): NetScope {
    const p = routePath(pathname);
    if (/^\/(_next|static|images|fonts)(\/|$)/.test(p) || /^\/(login|pay|survey)(\/|$)/.test(p) || p === "/auth/login" || /^\/[^/]+\.(ico|png|svg|txt|xml|webmanifest|jpg|jpeg|webp|css|js|map|woff2?)$/.test(p)) return "public";
    if (opts.portalHost || p === "/portal" || p.startsWith("/portal/")) return "portal";
    return "web";
}
