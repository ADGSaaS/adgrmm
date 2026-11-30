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
        reportedAt: now.toISOString(),
    };
}
