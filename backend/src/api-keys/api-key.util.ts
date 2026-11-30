// backend/src/api-keys/api-key.util.ts
//
// The shape of an API key, and the small pure helpers around it (so the rules can be tested without a database).
//
//   adg_k_<keyId>_<secret>
//     keyId   12 characters [a-z0-9], public: it is shown in the console and finds the row in constant time
//     secret  43 characters of base64url = 256 random bits; only its SHA-256 is stored
//
// A fast hash is right for the secret: it is 256 bits of randomness, not a password a person chose, so there is nothing to brute-force.
import { createHash, randomBytes, randomInt, timingSafeEqual } from "node:crypto";
import { BlockList, isIP } from "node:net";

export const KEY_PREFIX = "adg_k_";
const KEY_ID_ALPHABET = "abcdefghijklmnopqrstuvwxyz0123456789";
const TOKEN_RE = /^adg_k_([a-z0-9]{12})_([A-Za-z0-9_-]{43})$/;

/** What each scope lets a key do, and the right its owner must hold for that scope to work. */
export const API_SCOPES = {
    "scripts:run": { permission: "automation.run", label: "Run saved scripts on devices" },
    "scripts:read": { permission: "automation.read", label: "List saved scripts (never their text)" },
    "devices:read": { permission: "devices.read", label: "List devices" },
    "runs:read": { permission: "automation.read", label: "Read the status and output of runs" },
} as const;
export type ApiScope = keyof typeof API_SCOPES;
export const ALL_SCOPES = Object.keys(API_SCOPES) as ApiScope[];
export const isScope = (value: unknown): value is ApiScope => typeof value === "string" && Object.prototype.hasOwnProperty.call(API_SCOPES, value);

export const sha256Hex = (text: string) => createHash("sha256").update(text).digest("hex");

export function newKeyId(): string {
    let out = "";
    for (let i = 0; i < 12; i++) out += KEY_ID_ALPHABET[randomInt(KEY_ID_ALPHABET.length)];
    return out;
}

export function newSecret(): string {
    return randomBytes(32).toString("base64url");
}

export function makeToken(keyId: string, secret: string): string {
    return `${KEY_PREFIX}${keyId}_${secret}`;
}

export function parseToken(token: unknown): { keyId: string; secret: string } | null {
    if (typeof token !== "string" || token.length > 128) return null;
    const m = TOKEN_RE.exec(token.trim());
    return m ? { keyId: m[1], secret: m[2] } : null;
}

/** Constant-time comparison of a presented secret against the stored hash. */
export function secretMatches(secret: string, storedHash: string): boolean {
    const a = Buffer.from(sha256Hex(secret), "hex");
    const b = Buffer.from(String(storedHash), "hex");
    return a.length === b.length && timingSafeEqual(a, b);
}

/** The key as it may be shown: its public id, never the secret. */
export const displayId = (keyId: string) => `${KEY_PREFIX}${keyId}`;

/* ----------------------------- IP allow-list ----------------------------- */

/** "203.0.113.7", "203.0.113.0/24", "2001:db8::/32". Returns the cleaned entry, or null when it is not one. */
export function cleanIpEntry(raw: unknown): string | null {
    const text = String(raw ?? "").trim();
    if (!text || text.length > 64) return null;
    const [addr, bits, extra] = text.split("/");
    if (extra !== undefined) return null;
    const kind = isIP(addr);
    if (!kind) return null;
    if (bits === undefined) return addr;
    if (!/^\d{1,3}$/.test(bits)) return null;
    const n = Number(bits);
    if (n < 0 || n > (kind === 4 ? 32 : 128)) return null;
    return `${addr}/${n}`;
}

const stripMappedV4 = (ip: string) => ip.replace(/^::ffff:(?=\d+\.)/i, "");

/** True when the address is on the list. An empty or missing list admits every address. */
export function ipAllowed(list: string[] | null | undefined, ip: string | null | undefined): boolean {
    if (!list || list.length === 0) return true;
    const addr = stripMappedV4(String(ip ?? ""));
    const kind = isIP(addr);
    if (!kind) return false;
    const block = new BlockList();
    for (const entry of list) {
        const [a, bits] = entry.split("/");
        const k = isIP(a);
        if (!k) continue;
        if (bits === undefined) block.addAddress(a, k === 4 ? "ipv4" : "ipv6");
        else block.addSubnet(a, Number(bits), k === 4 ? "ipv4" : "ipv6");
    }
    return block.check(addr, kind === 4 ? "ipv4" : "ipv6");
}

/* ------------------------------ rate limit ------------------------------- */

/** A sliding one-minute window per key, in memory (each server process counts for itself). */
export class SlidingWindow {
    private readonly hits = new Map<string, number[]>();
    constructor(private readonly windowMs = 60_000, private readonly maxKeys = 20_000) { }

    /** How many calls the key has in the current window, without counting one. */
    peekCount(key: string, now = Date.now()): number {
        const from = now - this.windowMs;
        return (this.hits.get(key) ?? []).filter((t) => t > from).length;
    }

    /** Counts one call. `allowed` is false once the key has used its calls for the window. */
    take(key: string, limit: number, now = Date.now()): { allowed: boolean; remaining: number; resetSeconds: number } {
        const from = now - this.windowMs;
        const list = (this.hits.get(key) ?? []).filter((t) => t > from);
        const allowed = list.length < limit;
        if (allowed) list.push(now);
        if (this.hits.size >= this.maxKeys && !this.hits.has(key)) this.hits.clear();
        this.hits.set(key, list);
        const oldest = list[0] ?? now;
        return { allowed, remaining: Math.max(0, limit - list.length), resetSeconds: Math.max(1, Math.ceil((oldest + this.windowMs - now) / 1000)) };
    }
}
