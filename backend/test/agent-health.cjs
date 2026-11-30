// What the agent reports about itself in its heartbeat (session state, lateness, failures) and how the server keeps it.
// Plain Node, no database: node test/agent-health.cjs (after npx tsc -p tsconfig.json)
const path = require("node:path");
const { cleanAgentHealth } = require(path.join(__dirname, "..", "dist", "agents", "agent-health.js"));
let failed = 0;
const check = (name, ok, extra) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && extra !== undefined ? `: ${JSON.stringify(extra)}` : ""}`); if (!ok) failed++; };

const now = new Date("2026-11-30T12:00:00Z");
const good = cleanAgentHealth({
    sessions: [{ id: 1, state: "Active", user: "PC\\alice", locked: true }, { id: 2, state: "Disconnected", user: null, locked: null }],
    consoleSessionId: 1, unattended: true, probeMs: 120, probeTimedOut: false, factsTimedOut: false, consecutiveFailures: 2, lateSec: 3600,
    lastOkAt: "2026-11-30T11:00:00Z", lastErrorAt: "2026-11-30T11:30:00Z", lastError: "connection refused", serviceUptimeSec: 99, beats: 40,
}, now);
check("a locked console session is kept with its flag", good.sessions[0].locked === true && good.sessions[0].state === "Active" && good.unattended === true);
check("numbers, timestamps and the error text are kept", good.lateSec === 3600 && good.consecutiveFailures === 2 && good.lastOkAt === "2026-11-30T11:00:00.000Z" && good.lastError === "connection refused");
check("the server stamps when it heard", good.reportedAt === now.toISOString());

check("nonsense is dropped", cleanAgentHealth("x") === null && cleanAgentHealth(null) === null && cleanAgentHealth([1]) === null);
const evil = cleanAgentHealth({ sessions: Array.from({ length: 100 }, (_, i) => ({ id: i, state: "Active" })), lateSec: -5, beats: 1e99, lastError: "a\u0000b".padEnd(1000, "x"), lastOkAt: "not a date", extra: { big: "x".repeat(10000) }, probeTimedOut: "yes" }, now);
check("sessions are capped", evil.sessions.length === 20);
check("negative and huge numbers are clamped", evil.lateSec === 0 && evil.beats === 2_000_000_000);
check("text is cut and control characters removed", evil.lastError.length === 200 && !evil.lastError.includes("\u0000"));
check("a bad date is dropped and flags must be real booleans", evil.lastOkAt === null && evil.probeTimedOut === false);
check("unknown keys are not stored", !("extra" in evil));
check("a session with no state is dropped", cleanAgentHealth({ sessions: [{ id: 1 }, { id: 2, state: "Idle" }] }, now).sessions.length === 1);
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
