// Talking to a BookStack server's REST API (https://www.bookstackapp.com/docs/admin/hacking-bookstack/ and the API docs at /api/docs
// on any BookStack). Reading only: shelves, books, chapters and pages. No database here.
//
// Every request goes through the guarded HTTP client (common/ssrf-guard.ts): it never follows a redirect (so the token is only ever
// sent to the address that was entered), and it only connects to addresses that passed the private-network check.
import { safeGet } from "../common/ssrf-guard";

export class BookstackError extends Error {
    constructor(message: string, readonly status?: number, readonly fatal = false) {
        super(message);
    }
}

/**
 * "https://wiki.example.com", "wiki.example.com/", "https://wiki.example.com/api" and "https://wiki.example.com/bookstack/"
 * all become the address BookStack is installed at, without a trailing slash or "/api".
 */
export function normalizeBaseUrl(input: unknown): string {
    let s = String(input ?? "").trim();
    if (!s) throw new BookstackError("Enter the address of your BookStack, like https://wiki.example.com.");
    if (!/^[a-z][a-z0-9+.-]*:\/\//i.test(s)) s = `https://${s}`;
    let u: URL;
    try {
        u = new URL(s);
    } catch {
        throw new BookstackError("That is not a valid web address.");
    }
    if (u.protocol !== "https:" && u.protocol !== "http:") throw new BookstackError("Only http and https addresses can be used.");
    if (u.username || u.password) throw new BookstackError("Leave the user name and password out of the address: BookStack is reached with an API token.");
    if (!u.hostname) throw new BookstackError("That is not a valid web address.");
    const path = u.pathname.replace(/\/+$/g, "").replace(/\/api(\/.*)?$/i, "");
    return `${u.protocol}//${u.host}${path}`;
}

type Sleep = (ms: number) => Promise<void>;
const realSleep: Sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export type HttpResult = { status: number; headers: { get(name: string): string | null }; text(): Promise<string>; bytes(): Promise<Buffer> };
export type HttpGet = (url: string, init: { headers: Record<string, string>; timeoutMs: number; maxResponseBytes: number; allowLan: boolean; allowPrivate: boolean }) => Promise<HttpResult>;

const defaultHttp: HttpGet = (url, init) => safeGet(url, init) as unknown as Promise<HttpResult>;

export type ClientOptions = {
    /** Ordinary local-network addresses (10.x, 192.168.x, ...) may be called: BookStack runs on this network. */
    allowLan?: boolean;
    /** Every private address may be called, loopback included (the deployment-wide opt-in other integrations use). */
    allowPrivate?: boolean;
    sleep?: Sleep;
    minDelayMs?: number;
    http?: HttpGet;
    /** Waiting longer than this for a rate limit gives up. */
    maxWaitMs?: number;
};

export type PageRef = { id: number; book_id: number; chapter_id: number; name: string; slug: string; updated_at: string; draft?: boolean; template?: boolean };

export class BookstackClient {
    readonly origin: string;
    private readonly auth: string;

    constructor(readonly baseUrl: string, tokenId: string, tokenSecret: string, private readonly opts: ClientOptions = {}) {
        this.origin = new URL(baseUrl).origin;
        this.auth = `Token ${tokenId}:${tokenSecret}`;
    }

    private get sleep(): Sleep {
        return this.opts.sleep ?? realSleep;
    }

    private async request(url: string, headers: Record<string, string>, maxBytes: number, timeoutMs = 30_000): Promise<HttpResult> {
        const http = this.opts.http ?? defaultHttp;
        let lastError = "";
        for (let attempt = 0; attempt < 6; attempt++) {
            if (this.opts.minDelayMs) await this.sleep(this.opts.minDelayMs);
            let res: HttpResult;
            try {
                res = await http(url, { headers, timeoutMs, maxResponseBytes: maxBytes, allowLan: this.opts.allowLan === true, allowPrivate: this.opts.allowPrivate === true });
            } catch (e: any) {
                const m = String(e?.message ?? e);
                if (/private network|EPRIVATEADDRESS/i.test(m + String(e?.code ?? ""))) {
                    throw new BookstackError("That address is on a private network, which this server does not call. If BookStack runs on your own network (10.x, 172.16-31.x, 192.168.x), tick \"BookStack is on my private network\". Loopback and link-local addresses are never allowed.", undefined, true);
                }
                if (e?.code === "ENOTFOUND") throw new BookstackError("That address could not be found. Check the spelling, and that this server can resolve it.", undefined, true);
                lastError = m;
                await this.sleep(1000 * 2 ** Math.min(attempt, 3));
                continue;
            }
            if (res.status === 429) {
                const wait = Math.min(Math.max(Number(res.headers.get("retry-after")) || 15, 1), 120) * 1000;
                if (wait > (this.opts.maxWaitMs ?? 120_000)) throw new BookstackError("BookStack is limiting requests.", 429);
                lastError = "BookStack is limiting requests";
                await this.sleep(wait);
                continue;
            }
            if (res.status >= 500) {
                lastError = `BookStack returned HTTP ${res.status}`;
                await this.sleep(1000 * 2 ** Math.min(attempt, 3));
                continue;
            }
            return res;
        }
        throw new BookstackError(`${lastError || "BookStack could not be reached"}.`);
    }

    private fail(status: number): never {
        if (status === 401) throw new BookstackError("BookStack refused the token. Check the token ID and secret, and that the token has not been deleted or expired.", 401, true);
        if (status === 403) throw new BookstackError("That token is not allowed to read this. The user who owns the token needs the role permission \"Access System API\" and to be able to view the content.", 403);
        if (status === 404) throw new BookstackError("Not found.", 404);
        if (status >= 300 && status < 400) throw new BookstackError("BookStack answered with a redirect, which is not followed (the token must only go to the address entered). Enter the address it redirects to, usually the https one.", status, true);
        throw new BookstackError(`BookStack returned HTTP ${status}.`, status);
    }

    /** One API call: JSON in, parsed JSON out. */
    async get<T = any>(path: string, params: Record<string, string | number> = {}): Promise<T> {
        const url = new URL(`${this.baseUrl}${path}`);
        for (const [k, v] of Object.entries(params)) url.searchParams.set(k, String(v));
        const res = await this.request(url.toString(), { authorization: this.auth, accept: "application/json" }, 25 * 1024 * 1024);
        if (res.status < 200 || res.status >= 300) this.fail(res.status);
        try {
            return JSON.parse(await res.text()) as T;
        } catch {
            throw new BookstackError("BookStack did not answer with API data. Check the address: it should be the one you open BookStack at, without /api.", undefined, true);
        }
    }

    /** A list, a page at a time (count and offset), until the total is reached. */
    async *list<T = any>(path: string, params: Record<string, string | number> = {}, pageSize = 100, maxItems = 100_000): AsyncGenerator<T[]> {
        let offset = 0;
        for (;;) {
            const r = await this.get<{ data?: T[]; total?: number }>(path, { ...params, count: pageSize, offset });
            const data = Array.isArray(r?.data) ? r.data : [];
            if (!data.length) return;
            yield data;
            offset += data.length;
            if (offset >= maxItems) return;
            if (typeof r.total === "number" ? offset >= r.total : data.length < pageSize) return;
        }
    }

    async all<T = any>(path: string, params: Record<string, string | number> = {}): Promise<T[]> {
        const out: T[] = [];
        for await (const page of this.list<T>(path, params)) out.push(...page);
        return out;
    }

    /**
     * An image from BookStack's own uploads. Only addresses on the same server as the API are fetched (and only they get the token,
     * which BookStack ignores for images but may use). Returns null when it is not ours, not found, or too big.
     */
    async image(src: string, maxBytes: number): Promise<{ bytes: Buffer; contentType: string } | null> {
        let u: URL;
        try {
            u = new URL(src, `${this.baseUrl}/`);
        } catch {
            return null;
        }
        if (u.origin !== this.origin || !/\/uploads\/images\//i.test(u.pathname)) return null;
        try {
            const res = await this.request(u.toString(), { authorization: this.auth, accept: "image/*" }, maxBytes + 1, 30_000);
            if (res.status < 200 || res.status >= 300) return null;
            const bytes = await res.bytes();
            if (bytes.length > maxBytes || !bytes.length) return null;
            return { bytes, contentType: String(res.headers.get("content-type") ?? "").split(";")[0].trim().toLowerCase() };
        } catch {
            return null;
        }
    }
}
