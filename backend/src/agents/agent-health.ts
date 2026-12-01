// What the agent says about itself in each heartbeat: session state (locked, disconnected), how late the loop ran, failures in a row.
// Stored under facts.agent_health and shown on the device page, so an "offline" report can be diagnosed without guessing.
// Only the known keys are kept, with the right types and sizes: the agent is trusted to report, not to fill the database.

export type AgentHealth = {
    sessions: Array<{ id: number; state: string; user: string | null; locked: boolean | null }>;
    consoleSessionId: number | null;
    unattended: boolean;
    probeMs: number;
    probeTimedOut: boolean;
    factsTimedOut: boolean;
    consecutiveFailures: number;
    lateSec: number;
    lastOkAt: string | null;
    lastErrorAt: string | null;
    lastError: string | null;
    serviceUptimeSec: number;
    beats: number;
    /** What kind of failure the last one was: dns, connect, timeout, tls, unauthorized, forbidden, ratelimited, rejected, servererror, other. */
    lastErrorKind: string | null;
    /** On the first beat that got through after failures: how long the outage lasted and how many beats failed. */
    outageSec: number | null;
    outageFailures: number | null;
    /** This report was sent without the device facts (or with less) because the full one kept failing. */
    degraded: boolean;
    /** The agent's own clock when it sent this, and how far it is from ours (positive: the agent is behind). A big number breaks certificate checks. */
    localUtc: string | null;
    clockSkewSec: number | null;
    /** When the server received it. */
    reportedAt: string;
};

const int = (v: unknown, max = 2_000_000_000): number => (typeof v === "number" && Number.isFinite(v) ? Math.max(0, Math.min(max, Math.floor(v))) : 0);
const text = (v: unknown, max: number): string | null => (typeof v === "string" && v.trim() ? v.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, max) : null);
const iso = (v: unknown): string | null => {
    if (typeof v !== "string") return null;
    const d = new Date(v);
    return Number.isNaN(d.getTime()) ? null : d.toISOString();
};

export function cleanAgentHealth(raw: unknown, now: Date = new Date()): AgentHealth | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const sessions = (Array.isArray(r.sessions) ? r.sessions : []).slice(0, 20).flatMap((s) => {
        if (!s || typeof s !== "object") return [];
        const o = s as Record<string, unknown>;
        const state = text(o.state, 20);
        if (!state) return [];
        return [{ id: int(o.id, 1_000_000), state, user: text(o.user, 200), locked: typeof o.locked === "boolean" ? o.locked : null }];
    });
    return {
        sessions,
        consoleSessionId: typeof r.consoleSessionId === "number" ? int(r.consoleSessionId, 1_000_000) : null,
        unattended: r.unattended === true,
        probeMs: int(r.probeMs, 3_600_000),
        probeTimedOut: r.probeTimedOut === true,
        factsTimedOut: r.factsTimedOut === true,
        consecutiveFailures: int(r.consecutiveFailures, 1_000_000),
        lateSec: int(r.lateSec, 10_000_000),
        lastOkAt: iso(r.lastOkAt),
        lastErrorAt: iso(r.lastErrorAt),
        lastError: text(r.lastError, 200),
        serviceUptimeSec: int(r.serviceUptimeSec, 1_000_000_000),
        beats: int(r.beats, 2_000_000_000),
        lastErrorKind: (() => { const k = text(r.lastErrorKind, 20); return k && /^[a-z]+$/.test(k) ? k : null; })(),
        outageSec: typeof r.outageSec === "number" ? int(r.outageSec, 10_000_000_000) : null,
        outageFailures: typeof r.outageFailures === "number" ? int(r.outageFailures, 1_000_000_000) : null,
        degraded: r.degraded === true,
        localUtc: iso(r.localUtc),
        clockSkewSec: (() => { const t = iso(r.localUtc); return t ? Math.max(-10_000_000_000, Math.min(10_000_000_000, Math.round((now.getTime() - new Date(t).getTime()) / 1000))) : null; })(),
        reportedAt: now.toISOString(),
    };
}

/**
 * Makes a device-facts value safe for a jsonb column: no NUL (Postgres refuses it in jsonb text, and the whole report would fail, which is how a
 * device can stop checking in while everything else about it works), no lone surrogates, text cut to 4000 characters, at most 12 levels deep,
 * at most 500 keys or items per level. Anything it cannot keep is dropped, never thrown.
 */
export function cleanJsonValue(value: unknown, depth = 0): unknown {
    if (value === null || value === undefined) return null;
    if (typeof value === "string") {
        return value
            .replace(/\u0000/g, "")
            .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g, "")
            .slice(0, 4000);
    }
    if (typeof value === "number") return Number.isFinite(value) ? value : null;
    if (typeof value === "boolean") return value;
    if (depth >= 12) return null;
    if (Array.isArray(value)) return value.slice(0, 500).map((v) => cleanJsonValue(v, depth + 1));
    if (typeof value === "object") {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>).slice(0, 500)) {
            const key = String(k).replace(/\u0000/g, "").replace(/[\uD800-\uDFFF]/g, "").slice(0, 200);
            if (key) out[key] = cleanJsonValue(v, depth + 1);
        }
        return out;
    }
    return null;
}
