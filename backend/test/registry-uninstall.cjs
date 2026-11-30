// Removing a program by its own registry entry: request checking, what the inventory may store, the audit entry, the demo, and presence.
// Plain Node, no database: node test/registry-uninstall.cjs (after npx tsc -p tsconfig.json)
const path = require("node:path");
const fs = require("node:fs");
const dist = path.join(__dirname, "..", "dist");
const core = require(path.join(dist, "software-library/registry-uninstall.core.js"));
const { judge } = require(path.join(dist, "demo-mode/demo-mode.rules.js"));
const { shouldTouchPresence, AgentTokenGuard } = require(path.join(dist, "common/agent-token.util.js"));
let failed = 0;
const check = (name, ok, extra) => { console.log(`${ok ? "ok  " : "FAIL"} ${name}${!ok && extra !== undefined ? `: ${JSON.stringify(extra)}` : ""}`); if (!ok) failed++; };
const throws = (fn) => { try { fn(); return null; } catch (e) { return e; } };

const ID = "0123456789abcdef0123";
const info = (o = {}) => ({ silent: "quiet", hasUninstallString: true, msi: false, refused: null, security: false, ...o });
const item = (o = {}) => ({ name: "7-Zip", regId: ID, scope: "machine", user: null, info: info(), ...o });

// ids
check("a valid id passes", core.cleanRegId(ID) === ID && core.cleanRegId(ID.toUpperCase()) === ID);
for (const bad of ["", "abc", "../../x", `${ID}; calc`, ID + "0", 5, null, undefined, { a: 1 }]) check(`bad id ${JSON.stringify(bad)} is refused`, core.cleanRegId(bad) === null);

// payload
const p = core.buildRegistryPayload({ regId: ID }, item());
check("a plain request becomes a registry uninstall payload with no command in it", p.action === "uninstall" && p.method === "registry" && p.regId === ID && p.mode === "auto" && !("command" in p) && !JSON.stringify(p).toLowerCase().includes("uninstallstring"), p);
check("a weird program name is only a label", core.buildRegistryPayload({ regId: ID }, item({ name: 'Evil" & calc | x; y' })).name === 'Evil" & calc | x; y');
check("a per-user item records the user for the history", core.buildRegistryPayload({ regId: ID }, item({ scope: "user", user: "PC\\alice" })).runAs.user === "PC\\alice");
check("a per-user item with no known owner is refused", throws(() => core.buildRegistryPayload({ regId: ID }, item({ scope: "user", user: null })))?.status === 409);
check("a refused item (agent, system component) is refused with its reason", throws(() => core.buildRegistryPayload({ regId: ID }, item({ info: info({ refused: "This is the ADG RMM agent itself.", silent: "refused" }) })))?.message.includes("agent itself"));
check("security software needs the confirm flag", throws(() => core.buildRegistryPayload({ regId: ID }, item({ info: info({ security: true }) })))?.message.includes("security software"));
check("security software with the flag passes and carries it", core.buildRegistryPayload({ regId: ID, confirmSecurity: true }, item({ info: info({ security: true }) })).confirmSecurity === true);
check("the confirm flag must be a real true", throws(() => core.buildRegistryPayload({ regId: ID, confirmSecurity: "yes" }, item({ info: info({ security: true }) }))) !== null);
check("an item with no registry id is refused", throws(() => core.buildRegistryPayload({}, item({ regId: null })))?.status === 409);
check("custom mode needs switches", throws(() => core.buildRegistryPayload({ mode: "custom" }, item()))?.status === 400);
check("switches without custom mode are refused", throws(() => core.buildRegistryPayload({ mode: "auto", customArgs: "/S" }, item()))?.status === 400);
check("custom switches pass and travel", core.buildRegistryPayload({ mode: "custom", customArgs: "/quiet /norestart" }, item()).customArgs === "/quiet /norestart");
for (const w of ["/S & calc", "/S | x", "/S; x", "/S > f", "%COMSPEC%", "$(x)", "/S`x", "a\nb", "x".repeat(201), "/x !y", 5]) check(`custom switches ${JSON.stringify(String(w).slice(0, 20))} are refused`, throws(() => core.buildRegistryPayload({ mode: "custom", customArgs: w }, item()))?.status === 400);
check("an unknown mode is refused", throws(() => core.buildRegistryPayload({ mode: "force" }, item()))?.status === 400);
check("interactive mode is allowed", core.buildRegistryPayload({ mode: "interactive" }, item({ info: info({ hasUninstallString: true, silent: "none" }) })).mode === "interactive");
check("auto with no uninstall command is refused", throws(() => core.buildRegistryPayload({}, item({ info: info({ hasUninstallString: false, silent: "none" }) })))?.status === 409);
check("a bad timeout is refused, a good one carried", throws(() => core.buildRegistryPayload({ timeoutMinutes: 999 }, item()))?.status === 400 && core.buildRegistryPayload({ timeoutMinutes: 5 }, item()).timeoutMinutes === 5);

// what the inventory may store
check("stored info keeps only known keys and types", JSON.stringify(core.cleanUninstallInfo({ silent: "quiet", hasUninstallString: true, msi: true, evil: "x", security: 1 })) === JSON.stringify({ silent: "quiet", hasUninstallString: true, msi: true, refused: null, security: false }));
check("a refusal reason makes the item refused and is cleaned and cut", (() => { const r = core.cleanUninstallInfo({ silent: "msi", refused: "a\u0000b".padEnd(500, "x") }); return r.silent === "refused" && r.refused.length === 300 && !r.refused.includes("\u0000"); })());
check("non-objects are dropped", core.cleanUninstallInfo("x") === null && core.cleanUninstallInfo([1]) === null && core.cleanUninstallInfo(null) === null);
check("an unknown silent value falls back to none", core.cleanUninstallInfo({ silent: "run-anything" }).silent === "none");

// demo and audit
check("the demo refuses the uninstall (button visible, inert)", judge("POST", "/api/devices/aaaaaaaa-aaaa-aaaa-aaaa-aaaaaaaaaaaa/software/uninstall") === "refuse" && judge("POST", "/api/devices/abc/software/uninstall") === "refuse");
check("the demo still lets the list be read", judge("GET", "/api/devices/abc/software") === "pass");
const audit = fs.readFileSync(path.join(__dirname, "..", "src", "audit", "audit-routes.ts"), "utf8");
check("the route is audited with its fields", audit.includes('"POST /api/devices/:deviceId/software/uninstall"') && /software\.uninstall\.registry/.test(audit));
const ctl = fs.readFileSync(path.join(__dirname, "..", "src", "software-library", "software-library.controller.ts"), "utf8");
check("the route needs the software permission", /@Post\(":deviceId\/software\/uninstall"\)\s*@HttpCode\(HttpStatus\.ACCEPTED\)\s*@RequirePerm\("software\.install"\)/.test(ctl));

// presence
const m = new Map();
check("presence is touched the first time, then not for 30 seconds", shouldTouchPresence("a", 1_000_000, m) && !shouldTouchPresence("a", 1_010_000, m) && shouldTouchPresence("a", 1_031_000, m) && shouldTouchPresence("b", 1_000_001, m));

(async () => {
    let updated = 0;
    const ctx = (url) => ({ switchToHttp: () => ({ getRequest: () => ({ headers: { authorization: "Bearer tok" }, originalUrl: url }) }) });
    const guard = new AgentTokenGuard({ agents: { findFirst: async () => ({ id: "agent-1", device_id: "dev-1" }), updateMany: async () => { updated++; return { count: 1 }; } } });
    await guard.canActivate(ctx("/api/agent/tasks/next"));
    check("any authenticated agent call proves it is alive (task polling bumps last check-in)", updated === 1);
    await guard.canActivate(ctx("/api/agent/tasks/next"));
    check("and not more than once per interval", updated === 1);
    const g2 = new AgentTokenGuard({ agents: { findFirst: async () => ({ id: "agent-2", device_id: "d" }), updateMany: async () => { updated++; return { count: 1 }; } } });
    await g2.canActivate(ctx("/api/agent/ping"));
    check("the ping route does its own check-in, the guard does not double-write", updated === 1);
    const g3 = new AgentTokenGuard({ agents: { findFirst: async () => ({ id: "agent-3", device_id: "d" }) } });
    let ok3 = false;
    try { ok3 = (await g3.canActivate(ctx("/api/agent/check-runs"))) === true; } catch { ok3 = false; }
    check("a store that cannot update never blocks the agent", ok3);
    console.log(failed ? `${failed} FAILED` : "ALL PASSED");
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
