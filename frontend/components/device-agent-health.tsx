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
};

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
