// backend/src/updates/release-source.ts
//
// Where the newest stable release is looked up: the GitHub Releases of the configured repository (the same one the installer upgrades
// from), or the configured release base (a plain web server that serves version.txt, as the installer also supports).
// One plain GET, a generic User-Agent, no cookies and no token, so nothing identifies the install. The request is strict:
// https only for GitHub, a timeout, a size limit, and a redirect is followed only to a host that is expected.
import * as dns from "node:dns";
import * as http from "node:http";
import * as https from "node:https";
import { isIP } from "node:net";
import { guardedLookup } from "../common/ssrf-guard";
import { highestStable, isStable, parseSemver } from "./version";

export type ReleaseSource =
    | { kind: "github"; repo: string }
    | { kind: "base"; base: string };

export type ReleaseInfo = {
    version: string;
    name: string;
    publishedAt: string | null;
    /** Release notes as plain text (Markdown source), cut to NOTES_MAX. The console renders a small safe subset. */
    notes: string;
    url: string | null;
};

export type CheckResult =
    | { ok: true; source: string; latest: ReleaseInfo | null }
    | { ok: false; source: string; error: string; kind: FetchErrorKind | "parse" | "none" };

export type FetchErrorKind = "timeout" | "too_large" | "http" | "redirect" | "network" | "scheme" | "blocked" | "rate_limit";

export class FetchError extends Error {
    constructor(public readonly kind: FetchErrorKind, message: string, public readonly status?: number) { super(message); }
}

export type FetchPolicy = {
    allowHttp: boolean;
    /** Loopback and local-network addresses may be reached (an operator-configured release base inside a network). */
    allowLocal: boolean;
    /** Hosts a redirect may lead to (besides none). */
    redirectHosts: string[];
    maxRedirects: number;
    maxBytes: number;
    timeoutMs: number;
    headers?: Record<string, string>;
};

export type FetchResult = { status: number; text: string; headers: Record<string, string> };
export type Fetcher = (url: string, policy: FetchPolicy) => Promise<FetchResult>;

export const NOTES_MAX = 8000;
export const GITHUB_API = "https://api.github.com";
const GITHUB_HOSTS = ["api.github.com", "github.com"];
const REPO_RE = /^[A-Za-z0-9_.-]{1,100}\/[A-Za-z0-9_.-]{1,100}$/;
export const USER_AGENT = "adgrmm-update-check";

/** A lookup for an operator-configured server: any address except unspecified, link-local and cloud-metadata ones. */
function lenientLookup(hostname: string, options: any, callback?: any): void {
    const cb = typeof options === "function" ? options : callback;
    const opts = typeof options === "function" ? {} : options ?? {};
    dns.lookup(hostname, { ...opts, all: true }, (err, addrs: any) => {
        if (err) return cb(err);
        const list = (addrs as dns.LookupAddress[]).filter((a) => !/^(0\.|169\.254\.)/.test(a.address) && !/^(::|fe80:)/i.test(a.address));
        if (!list.length) return cb(new Error("That address is not reachable from here."));
        if (opts.all) return cb(null, list);
        cb(null, list[0].address, list[0].family);
    });
}

const hostOf = (u: URL) => u.hostname.replace(/^\[|\]$/g, "").toLowerCase();

/** One GET with the protections of the policy. Never follows a redirect the policy does not allow. */
export const fetchText: Fetcher = async (rawUrl, policy) => {
    let url = new URL(rawUrl);
    const startsHttps = url.protocol === "https:";
    for (let hops = 0; ; hops++) {
        if (url.protocol !== "https:" && !(policy.allowHttp && url.protocol === "http:")) throw new FetchError("scheme", "Only https addresses are used for this release source.");
        if (startsHttps && url.protocol !== "https:") throw new FetchError("scheme", "A redirect to plain http was refused.");
        if (!policy.allowLocal && isIP(hostOf(url)) !== 0) throw new FetchError("blocked", "An address given as a number is not allowed here.");
        const res = await once(url, policy);
        if ([301, 302, 303, 307, 308].includes(res.status)) {
            const loc = res.headers["location"];
            if (!loc) throw new FetchError("redirect", "The server redirected without saying where.", res.status);
            if (hops >= policy.maxRedirects) throw new FetchError("redirect", "Too many redirects.", res.status);
            let next: URL;
            try { next = new URL(loc, url); } catch { throw new FetchError("redirect", "The server redirected to an unreadable address.", res.status); }
            if (!policy.redirectHosts.includes(hostOf(next))) throw new FetchError("redirect", `A redirect to another host (${hostOf(next)}) was refused.`, res.status);
            url = next;
            continue;
        }
        return res;
    }
};

function once(url: URL, policy: FetchPolicy): Promise<FetchResult> {
    const mod = url.protocol === "https:" ? https : http;
    return new Promise<FetchResult>((resolve, reject) => {
        let settled = false;
        const fail = (e: FetchError) => { if (!settled) { settled = true; reject(e); } };
        const req = mod.request(url, {
            method: "GET",
            headers: { "User-Agent": USER_AGENT, Accept: "application/json, text/plain;q=0.9", "Accept-Encoding": "identity", ...(policy.headers ?? {}) },
            lookup: (policy.allowLocal ? lenientLookup : guardedLookup) as any,
            agent: false,
        }, (res) => {
            const declared = Number(res.headers["content-length"] ?? 0);
            if (declared > policy.maxBytes) { res.destroy(); return fail(new FetchError("too_large", "The answer is larger than allowed.")); }
            const chunks: Buffer[] = [];
            let size = 0;
            res.on("data", (c: Buffer) => {
                size += c.length;
                if (size > policy.maxBytes) { res.destroy(); req.destroy(); fail(new FetchError("too_large", "The answer is larger than allowed.")); return; }
                chunks.push(c);
            });
            res.on("error", () => fail(new FetchError("network", "The connection broke while reading.")));
            res.on("end", () => {
                if (settled) return;
                settled = true;
                const headers: Record<string, string> = {};
                for (const [k, v] of Object.entries(res.headers)) headers[k.toLowerCase()] = Array.isArray(v) ? v.join(", ") : String(v ?? "");
                resolve({ status: res.statusCode ?? 0, text: Buffer.concat(chunks).toString("utf8"), headers });
            });
        });
        req.setTimeout(policy.timeoutMs, () => { req.destroy(); fail(new FetchError("timeout", "The release source did not answer in time.")); });
        req.on("error", (e: any) => fail(new FetchError(/not allowed|private|not reachable/i.test(String(e?.message)) ? "blocked" : "network", `Could not connect (${String(e?.code ?? e?.message ?? "error").slice(0, 60)}).`)));
        req.end();
    });
}

/* ------------------------------ configuration ------------------------------ */

export function sourceFromEnv(env: NodeJS.ProcessEnv = process.env): ReleaseSource {
    const base = String(env.ADG_RELEASE_BASE ?? env.RELEASE_BASE ?? "").trim();
    if (base) return { kind: "base", base: base.replace(/\/+$/, "") };
    const repo = String(env.ADG_REPO ?? "").trim() || "adgsaas/adgrmm";
    return { kind: "github", repo: REPO_RE.test(repo) ? repo : "adgsaas/adgrmm" };
}

export const describeSource = (s: ReleaseSource) => (s.kind === "github" ? `GitHub (${s.repo})` : "your release server");

const githubPolicy = (): FetchPolicy => ({ allowHttp: false, allowLocal: false, redirectHosts: GITHUB_HOSTS, maxRedirects: 3, maxBytes: 1024 * 1024, timeoutMs: 10_000, headers: { "X-GitHub-Api-Version": "2022-11-28", Accept: "application/vnd.github+json" } });
const basePolicy = (u: URL): FetchPolicy => ({ allowHttp: true, allowLocal: true, redirectHosts: [hostOf(u)], maxRedirects: 2, maxBytes: 64 * 1024, timeoutMs: 10_000 });

/* ------------------------------ the check ------------------------------ */

const clip = (s: unknown, n: number) => String(s ?? "").replace(/\u0000/g, "").slice(0, n);

/** Turns the answer of the GitHub releases list into the newest stable release. Drafts and prereleases are ignored. */
export function newestFromGithub(body: unknown, repo: string): ReleaseInfo | null {
    if (!Array.isArray(body)) throw new Error("not a list");
    const usable = body.filter((r: any) => r && typeof r === "object" && r.draft !== true && r.prerelease !== true && typeof r.tag_name === "string" && isStable(parseSemver(r.tag_name)));
    const best = highestStable(usable.map((r: any) => String(r.tag_name)));
    if (!best) return null;
    const r: any = usable.find((x: any) => String(x.tag_name).trim().replace(/^v/, "") === best);
    const published = typeof r.published_at === "string" && !Number.isNaN(Date.parse(r.published_at)) ? new Date(r.published_at).toISOString() : null;
    const fallbackUrl = `https://github.com/${repo}/releases/tag/${encodeURIComponent(String(r.tag_name))}`;
    const url = typeof r.html_url === "string" && /^https:\/\/github\.com\//.test(r.html_url) ? r.html_url.slice(0, 300) : fallbackUrl;
    return { version: best, name: clip(r.name, 200) || `ADG RMM ${best}`, publishedAt: published, notes: clip(r.body, NOTES_MAX), url };
}

export async function checkLatest(source: ReleaseSource, fetcher: Fetcher = fetchText): Promise<CheckResult> {
    const label = describeSource(source);
    try {
        if (source.kind === "github") {
            const res = await fetcher(`${GITHUB_API}/repos/${source.repo}/releases?per_page=15`, githubPolicy());
            if (res.status === 403 || res.status === 429) {
                const limited = res.headers["x-ratelimit-remaining"] === "0" || res.status === 429;
                return { ok: false, source: label, kind: "rate_limit", error: limited ? "GitHub's rate limit for anonymous requests was reached; the check is tried again later." : "GitHub refused the request (HTTP 403)." };
            }
            if (res.status === 404) return { ok: false, source: label, kind: "http", error: "GitHub has no public releases for this repository (HTTP 404). If the repository is private, the update check cannot see it." };
            if (res.status < 200 || res.status >= 300) return { ok: false, source: label, kind: "http", error: `GitHub answered HTTP ${res.status}.` };
            let body: unknown;
            try { body = JSON.parse(res.text); } catch { return { ok: false, source: label, kind: "parse", error: "GitHub's answer could not be read." }; }
            let latest: ReleaseInfo | null;
            try { latest = newestFromGithub(body, source.repo); } catch { return { ok: false, source: label, kind: "parse", error: "GitHub's answer was not in the expected form." }; }
            return { ok: true, source: label, latest };
        }
        const u = new URL(`${source.base}/version.txt`);
        const res = await fetcher(u.toString(), basePolicy(u));
        if (res.status < 200 || res.status >= 300) return { ok: false, source: label, kind: "http", error: `The release server answered HTTP ${res.status} for version.txt.` };
        const text = res.text.trim();
        if (!/^[0-9A-Za-z._+-]{1,64}$/.test(text) || !parseSemver(text)) return { ok: false, source: label, kind: "parse", error: "The release server's version.txt does not hold a version number." };
        if (!isStable(parseSemver(text))) return { ok: true, source: label, latest: null };
        const v = text.replace(/^v/, "");
        return { ok: true, source: label, latest: { version: v, name: `ADG RMM ${v}`, publishedAt: null, notes: "", url: null } };
    } catch (e: any) {
        const kind: FetchErrorKind = e instanceof FetchError ? e.kind : "network";
        const reach = source.kind === "github" ? "GitHub" : "the release server";
        const msg = e instanceof FetchError
            ? (kind === "timeout" ? `Could not reach ${reach} (no answer in time).` : kind === "too_large" ? `${reach} sent an unexpectedly large answer, so it was ignored.` : kind === "redirect" ? `${e.message}` : `Could not reach ${reach}. ${e.message}`)
            : `Could not reach ${reach}.`;
        return { ok: false, source: label, kind, error: msg.slice(0, 300) };
    }
}
