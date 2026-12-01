// What the agent reports about itself in its heartbeat (session state, lateness, failures) and how the server keeps it.
// Plain Node, no database: node test/agent-health.cjs (after npx tsc -p tsconfig.json)
const path = require("node:path");
const { cleanAgentHealth, cleanJsonValue } = require(path.join(__dirname, "..", "dist", "agents", "agent-health.js"));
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
const rec = cleanAgentHealth({ lastErrorKind: "tls", outageSec: 126000, outageFailures: 420, degraded: true, localUtc: "2026-11-30T09:00:00Z" }, now);
check("the error kind, outage, degraded flag and the agent clock are kept", rec.lastErrorKind === "tls" && rec.outageSec === 126000 && rec.outageFailures === 420 && rec.degraded === true && rec.localUtc === "2026-11-30T09:00:00.000Z");
check("the server works out the clock skew (agent 3 hours behind is +10800)", rec.clockSkewSec === 10800, rec.clockSkewSec);
const bad2 = cleanAgentHealth({ lastErrorKind: "<script>", outageSec: "x", localUtc: "nope", degraded: "yes" }, now);
check("a made-up error kind, a non-number outage and a bad clock are dropped", bad2.lastErrorKind === null && bad2.outageSec === null && bad2.localUtc === null && bad2.clockSkewSec === null && bad2.degraded === false);
const none = cleanAgentHealth({}, now);
check("an older agent's report has none of the new fields", none.lastErrorKind === null && none.outageSec === null && none.clockSkewSec === null && none.degraded === false);

const cj = cleanJsonValue({ a: "x\u0000y", b: ["\ud800", "ok", 1, null, NaN, true], "k\u0000": { deep: "\udc00z" }, big: "q".repeat(9000) });
check("NUL and lone surrogates are removed from facts", cj.a === "xy" && cj.b[0] === "" && cj.b[1] === "ok" && cj.k.deep === "z" && "k" in cj);
check("non-finite numbers become null, text is cut", cj.b[4] === null && cj.big.length === 4000);
check("an emoji (a valid surrogate pair) survives", cleanJsonValue("a😀b") === "a😀b");
let deep = "end"; for (let i = 0; i < 40; i++) deep = { d: deep };
check("a value nested far too deep is cut, not thrown on", JSON.stringify(cleanJsonValue(deep)).length < 400);
check("a huge array is limited", cleanJsonValue(Array.from({ length: 5000 }, (_, i) => i)).length === 500);
check("the cleaned value has no NUL escape left", !JSON.stringify(cleanJsonValue({ a: "\u0000" })).includes("\\u0000"));
console.log(failed ? `${failed} FAILED` : "ALL PASSED");
process.exit(failed ? 1 : 0);
