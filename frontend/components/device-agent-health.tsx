"use client";

// What the agent says about itself in each heartbeat: which sessions exist and whether they are locked or disconnected, how late the
// agent's loop ran, and the last failure. It is there so "the device showed offline while the screen was locked" can be diagnosed from the page.

type Health = {
    sessions?: Array<{ id: number; state: string; user: string | null; locked: boolean | null }>;
    unattended?: boolean;
    lateSec?: number;
    consecutiveFailures?: number;
    lastError?: string | null;
    lastErrorAt?: string | null;
    probeTimedOut?: boolean;
    factsTimedOut?: boolean;
    reportedAt?: string;
    lastErrorKind?: string | null;
    outageSec?: number | null;
    outageFailures?: number | null;
    degraded?: boolean;
    clockSkewSec?: number | null;
};

const KIND_WORDS: Record<string, string> = {
    dns: "could not look up the server's name",
    connect: "could not connect to the server",
    timeout: "the server did not answer in time",
    tls: "the secure connection failed (check the date and time on the device)",
    unauthorized: "the server did not accept the agent's token",
    forbidden: "the server refused the agent (agent network list?)",
    ratelimited: "the server asked the agent to slow down",
    rejected: "the server did not accept the report",
    servererror: "the server failed on the report",
};

function span(sec: number): string {
    if (sec < 90) return `${Math.round(sec)} s`;
    if (sec < 5400) return `${Math.round(sec / 60)} min`;
    if (sec < 172800) return `${Math.round(sec / 3600)} h`;
    return `${Math.round(sec / 86400)} days`;
}

export function describeSessions(h: Health): string {
    const s = (h.sessions ?? []).filter((x) => x.user);
    if (!s.length) return "Nobody signed in";
    return s.map((x) => `${x.user} (${x.state === "Disconnected" ? "disconnected" : x.locked ? "locked" : x.state === "Active" ? "active" : x.state.toLowerCase()})`).join(", ");
}

export function DeviceAgentHealth({ facts }: { facts: Record<string, any> | null | undefined }) {
    const h = (facts?.agent_health ?? null) as Health | null;
    if (!h) return null;
    const problems: string[] = [];
    if ((h.consecutiveFailures ?? 0) > 0) problems.push(`${h.consecutiveFailures} heartbeat failure(s) in a row${h.lastError ? `: ${h.lastError}` : ""}`);
    if ((h.lateSec ?? 0) > 90) problems.push(`the last heartbeat ran ${Math.round((h.lateSec ?? 0) / 60)} min late (the agent was suspended or blocked)`);
    if ((h.outageSec ?? 0) > 0 && (h.outageFailures ?? 0) > 0) problems.push(`it was out of contact for ${span(h.outageSec ?? 0)} (${h.outageFailures} failed tries${h.lastErrorKind && KIND_WORDS[h.lastErrorKind] ? `, ${KIND_WORDS[h.lastErrorKind]}` : ""}) and came back`);
    else if ((h.consecutiveFailures ?? 0) > 0 && h.lastErrorKind && KIND_WORDS[h.lastErrorKind]) problems.push(KIND_WORDS[h.lastErrorKind]);
    if (h.degraded) problems.push("sent a reduced report (without device facts) because the full one kept failing");
    if (Math.abs(h.clockSkewSec ?? 0) > 300) problems.push(`the device's clock is ${span(Math.abs(h.clockSkewSec ?? 0))} ${(h.clockSkewSec ?? 0) > 0 ? "behind" : "ahead"} (this breaks secure connections)`);
    if (h.probeTimedOut) problems.push("the signed-in user lookup timed out");
    if (h.factsTimedOut) problems.push("collecting device facts timed out");
    return (
        <div className="flex min-w-0 flex-wrap justify-between gap-x-4 gap-y-1" data-testid="agent-health-row">
            <span>Agent sessions</span>
            <span className="min-w-0 break-words text-right text-foreground" title={h.reportedAt ? `Reported ${h.reportedAt}` : undefined}>
                {describeSessions(h)}
                {h.unattended && (h.sessions ?? []).some((x) => x.user) ? " · screen locked or disconnected" : ""}
                {problems.length > 0 && <span className="block text-xs text-amber-600 dark:text-amber-400">{problems.join("; ")}</span>}
            </span>
        </div>
    );
}
