// backend/src/updates/update-files.ts
//
// The files the server shares with the root helper (adgrmm-updater, see install/updater/):
//   <dir>/inbox/request.json   written by this server (the only thing it writes), read and deleted by the helper
//   <dir>/status.json          written by the helper, read here
//   <dir>/upgrade.log          written by the helper, tail read here
//   <dir>/helper.json          written by the installer when the helper is installed
// The helper accepts exactly the request shape built here and nothing else, and it never runs anything from the file.
import * as crypto from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { STABLE_VERSION_RE } from "./version";

export const REQUEST_MAX_AGE_MS = 10 * 60_000;
const REQUESTER_RE = /^[A-Za-z0-9._-]{1,64}$/;
const NONCE_RE = /^[a-f0-9]{32}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

export type UpgradeRequest = { version: string; requestedBy: string; requestedAt: string; nonce: string };

export function newNonce(): string { return crypto.randomBytes(16).toString("hex"); }

/** The text of a request file: one line, fixed key order, nothing but the four fields. Throws on anything the helper would refuse. */
export function buildRequestText(input: { version: string; requestedBy: string; now?: Date; nonce?: string }): { text: string; request: UpgradeRequest } {
    const request: UpgradeRequest = {
        version: input.version,
        requestedBy: input.requestedBy,
        requestedAt: (input.now ?? new Date()).toISOString(),
        nonce: input.nonce ?? newNonce(),
    };
    const problem = requestProblem(request, input.now ?? new Date());
    if (problem) throw new Error(problem);
    // JSON.stringify keeps this order, which is the order the helper's pattern expects.
    return { text: JSON.stringify(request) + "\n", request };
}

/** What is wrong with a request, or null. The helper applies the same rules independently. */
export function requestProblem(r: Partial<UpgradeRequest>, now = new Date()): string | null {
    if (typeof r.version !== "string" || !(r.version === "latest" || STABLE_VERSION_RE.test(r.version))) return "version must be x.y.z or latest";
    if (typeof r.requestedBy !== "string" || !REQUESTER_RE.test(r.requestedBy)) return "requestedBy has unexpected characters";
    if (typeof r.requestedAt !== "string" || !ISO_RE.test(r.requestedAt) || Number.isNaN(Date.parse(r.requestedAt))) return "requestedAt must be a UTC timestamp";
    if (Math.abs(now.getTime() - Date.parse(r.requestedAt)) > REQUEST_MAX_AGE_MS) return "requestedAt is too old";
    if (typeof r.nonce !== "string" || !NONCE_RE.test(r.nonce)) return "nonce must be 32 hex characters";
    return null;
}

export function inboxFile(dir: string) { return path.join(dir, "inbox", "request.json"); }

/** Creates the request file only if none exists (O_EXCL), so two requests can never both be accepted. Returns false when one is there. */
export function writeRequestExclusive(dir: string, text: string): boolean {
    const file = inboxFile(dir);
    try {
        const fd = fs.openSync(file, fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_EXCL, 0o640);
        try { fs.writeSync(fd, text); } finally { fs.closeSync(fd); }
        return true;
    } catch (e: any) {
        if (e?.code === "EEXIST") return false;
        throw e;
    }
}

export function requestFileAgeMs(dir: string, now = Date.now()): number | null {
    try { return now - fs.lstatSync(inboxFile(dir)).mtimeMs; } catch { return null; }
}

export function removeRequestFile(dir: string): void {
    try { fs.rmSync(inboxFile(dir), { force: true }); } catch { /* the helper removes it too */ }
}

/* --------------------------------- status --------------------------------- */

export type HelperState = "idle" | "running" | "succeeded" | "failed" | "refused";
export type HelperStatus = {
    state: HelperState;
    phase: string | null;
    targetVersion: string | null;
    fromVersion: string | null;
    requestedBy: string | null;
    nonce: string | null;
    startedAt: string | null;
    updatedAt: string | null;
    finishedAt: string | null;
    exitCode: number | null;
    rolledBack: boolean | null;
    message: string | null;
};

const STATES = new Set<HelperState>(["idle", "running", "succeeded", "failed", "refused"]);
const str = (v: unknown, n: number) => (typeof v === "string" && v ? v.replace(/[\u0000-\u001f\u007f]/g, " ").slice(0, n) : null);
const iso = (v: unknown) => (typeof v === "string" && ISO_RE.test(v) ? v : null);

export function parseStatus(text: string): HelperStatus | null {
    let j: any;
    try { j = JSON.parse(text); } catch { return null; }
    if (!j || typeof j !== "object" || Array.isArray(j) || !STATES.has(j.state)) return null;
    const ver = (v: unknown) => (typeof v === "string" && (STABLE_VERSION_RE.test(v) || v === "latest") ? v : null);
    const nonce = typeof j.nonce === "string" && NONCE_RE.test(j.nonce) ? j.nonce : null;
    return {
        state: j.state,
        phase: str(j.phase, 40),
        targetVersion: ver(j.targetVersion),
        fromVersion: typeof j.fromVersion === "string" && /^[0-9A-Za-z.+-]{1,64}$/.test(j.fromVersion) ? j.fromVersion : null,
        requestedBy: typeof j.requestedBy === "string" && REQUESTER_RE.test(j.requestedBy) ? j.requestedBy : null,
        nonce,
        startedAt: iso(j.startedAt), updatedAt: iso(j.updatedAt), finishedAt: iso(j.finishedAt),
        exitCode: Number.isInteger(j.exitCode) ? j.exitCode : null,
        rolledBack: typeof j.rolledBack === "boolean" ? j.rolledBack : null,
        message: str(j.message, 500),
    };
}

/** Reads status.json (a regular file only, bounded), or null when there is none or it is not valid. */
export function readStatusFile(dir: string): HelperStatus | null {
    const file = path.join(dir, "status.json");
    try {
        const st = fs.lstatSync(file);
        if (!st.isFile() || st.size > 8192) return null;
        return parseStatus(fs.readFileSync(file, "utf8"));
    } catch { return null; }
}

export type HelperInfo = { version: number; installedAt: string | null; mode: string | null };

/** helper.json says the installer put the helper and its units on this server. */
export function readHelperInfo(dir: string): HelperInfo | null {
    try {
        const file = path.join(dir, "helper.json");
        const st = fs.lstatSync(file);
        if (!st.isFile() || st.size > 4096) return null;
        const j = JSON.parse(fs.readFileSync(file, "utf8"));
        if (!j || typeof j !== "object" || !Number.isInteger(j.helperVersion) || j.helperVersion < 1) return null;
        return { version: j.helperVersion, installedAt: iso(j.installedAt), mode: j.mode === "docker" || j.mode === "native" ? j.mode : null };
    } catch { return null; }
}

/** The last lines of the helper's log: bounded in bytes and lines, control characters removed. */
export function readLogTail(dir: string, maxLines = 120, maxBytes = 64 * 1024): string[] {
    try {
        const file = path.join(dir, "upgrade.log");
        const st = fs.lstatSync(file);
        if (!st.isFile()) return [];
        const fd = fs.openSync(file, "r");
        try {
            const len = Math.min(st.size, maxBytes);
            const buf = Buffer.alloc(len);
            fs.readSync(fd, buf, 0, len, st.size - len);
            const lines = buf.toString("utf8").split(/\r?\n/).map((l) => l.replace(/\u001b\[[0-9;]*[A-Za-z]/g, "").replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, "").slice(0, 400));
            if (st.size > len) lines.shift(); // the first line may be cut
            while (lines.length && lines[lines.length - 1] === "") lines.pop();
            return lines.slice(-maxLines);
        } finally { fs.closeSync(fd); }
    } catch { return []; }
}

/* --------------------------- automatic upgrade window --------------------------- */

export type WindowSettings = { startHour: number; endHour: number; days: number[] };

/** Whether `now` (the server's local time) falls inside the maintenance window. Start after end means it runs past midnight; equal means all day. */
export function inWindow(now: Date, w: WindowSettings): boolean {
    const hour = now.getHours();
    let day = now.getDay();
    if (w.startHour === w.endHour) return w.days.includes(day);
    if (w.startHour < w.endHour) return hour >= w.startHour && hour < w.endHour && w.days.includes(day);
    // over midnight: from startHour today until endHour tomorrow; the window belongs to the day it started
    if (hour >= w.startHour) return w.days.includes(day);
    if (hour < w.endHour) { day = (day + 6) % 7; return w.days.includes(day); }
    return false;
}

export function parseDays(text: unknown): number[] {
    const out = new Set<number>();
    for (const p of String(text ?? "").split(",")) { const n = Number(p.trim()); if (Number.isInteger(n) && n >= 0 && n <= 6 && p.trim() !== "") out.add(n); }
    return [...out].sort();
}

/* ------------------------------ check schedule ------------------------------ */

export const CHECK_MIN_MS = 12 * 3600_000;
export const CHECK_SPREAD_MS = 12 * 3600_000;
/** The next check is 12 to 24 hours away (the jitter keeps many installs from asking at the same moment). */
export function nextCheckAfter(from: Date, random: () => number = Math.random): Date {
    return new Date(from.getTime() + CHECK_MIN_MS + Math.floor(random() * CHECK_SPREAD_MS));
}

/** Whether a check is due: never done, or its time has come. A check that is switched off is never due. */
export function checkDue(state: { checkedAt: Date | null; nextCheckAt: Date | null }, enabled: boolean, now: Date, startup = false): boolean {
    if (!enabled) return false;
    if (!state.checkedAt) return true;
    // at startup a fairly fresh answer (under six hours old) is kept, so a restart loop does not hammer the release source
    if (startup) return now.getTime() - state.checkedAt.getTime() > 6 * 3600_000 || (state.nextCheckAt !== null && state.nextCheckAt <= now);
    return state.nextCheckAt === null || state.nextCheckAt <= now;
}
