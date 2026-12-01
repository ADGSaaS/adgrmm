// The agent network list and client-address detection, as plain functions. No database, no server: node test/agent-network-units.cjs
const path = require("node:path");
const assert = require("node:assert/strict");
const dist = (p) => require(path.join(__dirname, "..", "dist", p));
const { resolveClientIp, isPrivateAddress, parseTrustedList } = dist("common/client-ip.js");
const {
    agentFamilyOfHttp, agentFamilyOfUpgrade, routePath, parseNetworkList, addressInList, judgeAddress, lockoutRisk, fromRow,
} = dist("agent-network/agent-network.policy.js");
const { createAgentNetworkGate, installUpgradeGate, REFUSAL_BODY } = dist("agent-network/agent-network.gate.js");

let failed = 0;
let n = 0;
const check = (name, fn) => {
    n++;
    try { fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); }
};

const list = (text) => { const r = parseNetworkList(text); assert.ok(r.ok, r.error); return r.entries; };

// ---- list parsing ------------------------------------------------------------------------------------------------
check("parses single IPv4, CIDR, IPv6 and comments", () => {
    const e = list("203.0.113.7\n198.51.100.0/24  # office\n2001:db8::/32\n\n# nothing\n2001:db8:1::5");
    assert.equal(e.length, 4);
});
for (const bad of ["not-an-ip", "203.0.113.7/33", "2001:db8::/129", "203.0.113.7/", "203.0.113.7/a", "1.2.3.4/24/8", "300.1.1.1", "203.0.113.7-203.0.113.9"]) {
    check(`rejects "${bad}"`, () => assert.equal(parseNetworkList(bad).ok, false));
}
check("refuses a /0 that would allow everyone", () => {
    assert.equal(parseNetworkList("0.0.0.0/0").ok, false);
    assert.equal(parseNetworkList("::/0").ok, false);
});
check("the error names the bad line", () => assert.match(parseNetworkList("1.2.3.4\nbogus").error, /Line 2/));

// ---- membership and boundaries -----------------------------------------------------------------------------------
const L = list("203.0.113.0/24\n198.51.100.10\n2001:db8:abcd::/48\n10.0.0.0/31");
const inL = (ip) => addressInList(L, ip);
for (const ip of ["203.0.113.0", "203.0.113.255", "198.51.100.10", "2001:db8:abcd::1", "2001:db8:abcd:ffff:ffff:ffff:ffff:ffff", "10.0.0.0", "10.0.0.1"]) {
    check(`inside: ${ip}`, () => assert.equal(inL(ip), true));
}
for (const ip of ["203.0.112.255", "203.0.114.0", "198.51.100.9", "198.51.100.11", "2001:db8:abce::1", "2001:db8:abcc:ffff::1", "10.0.0.2", "::1", "garbage", "", null, undefined, 42]) {
    check(`outside: ${String(ip)}`, () => assert.equal(inL(ip), false));
}
check("IPv4-mapped IPv6 is matched as IPv4", () => { assert.equal(inL("::ffff:203.0.113.9"), true); assert.equal(inL("::ffff:203.0.114.9"), false); });
check("an IPv6 address never matches an IPv4 range", () => assert.equal(inL("::ffff:0:203.0.113.9"), false));
check("an empty list contains nothing", () => assert.equal(addressInList([], "203.0.113.1"), false));
check("a zone id is ignored", () => assert.equal(addressInList(list("fe80::/10"), "fe80::1%eth0"), true));

// ---- judging ----------------------------------------------------------------------------------------------------
const pol = (mode, allowlist = "203.0.113.0/24") => ({ mode, allowlist, proxyMode: "none", trustedProxies: "", cloudflareHeader: false });
check("off allows everything and records nothing", () => assert.deepEqual(judgeAddress(pol("off"), "1.1.1.1"), { allowed: true, enforced: false, reason: null }));
check("log-only lets an outside address through but names the reason", () => {
    const v = judgeAddress(pol("log"), "1.1.1.1");
    assert.equal(v.allowed, true); assert.equal(v.reason, "address_not_in_list");
});
check("log-only is quiet for an inside address", () => assert.equal(judgeAddress(pol("log"), "203.0.113.4").reason, null));
check("enforce refuses an outside address", () => { const v = judgeAddress(pol("enforce"), "1.1.1.1"); assert.equal(v.allowed, false); assert.equal(v.reason, "address_not_in_list"); });
check("enforce admits an inside address", () => assert.equal(judgeAddress(pol("enforce"), "203.0.113.4").allowed, true));
check("enforce refuses an unreadable address", () => { const v = judgeAddress(pol("enforce"), null); assert.equal(v.allowed, false); assert.equal(v.reason, "address_unknown"); });
check("the server switch ignores the list", () => assert.equal(judgeAddress(pol("enforce"), "1.1.1.1", { envIgnored: true }).allowed, true));
check("an empty or damaged list never locks everyone out", () => {
    assert.equal(judgeAddress(pol("enforce", ""), "1.1.1.1").allowed, true);
    assert.equal(judgeAddress(pol("enforce", "garbage"), "1.1.1.1").allowed, true);
});
check("fromRow falls back to safe values", () => {
    const p = fromRow({ mode: "bogus", proxy_mode: "weird", allowlist: null });
    assert.equal(p.mode, "off"); assert.equal(p.proxyMode, "legacy");
    assert.equal(fromRow(null).mode, "off");
});

// ---- which requests are agent traffic ---------------------------------------------------------------------------
const http = (u) => agentFamilyOfHttp(u);
check("enroll", () => assert.equal(http("/api/agent/enroll"), "enroll"));
check("check-in family", () => { for (const u of ["/api/agent/ping", "/api/agent/tasks/next", "/api/agent/software", "/api/agent/ingest/check-runs", "/api/agent/jobs/abc/result", "/api/agent/assignments"]) assert.equal(http(u), "check-in", u); });
check("update family includes the package download", () => { for (const u of ["/api/agent/updates/check", "/api/agent/updates/download/windows", "/api/provisioning/agent-packages/linux"]) assert.equal(http(u), "update", u); });
check("tray family", () => assert.equal(http("/api/agent/tray/tickets"), "tray"));
check("staff routes are not agent traffic", () => { for (const u of ["/api/auth/login", "/api/devices", "/api/admin/agent-network", "/api/admin/agent-settings", "/api/provisioning/enrollment-keys", "/api/agents", "/healthz", "/api/agentx/ping"]) assert.equal(http(u), null, u); });
check("case, slashes, encoding and query tricks do not hide an agent route", () => {
    for (const u of ["/API/AGENT/PING", "//api//agent//ping", "/api/agent/ping/", "/api/%61gent/ping", "/api/agent/ping?x=/api/devices", "/api%2fagent%2fping", "/api/agent/./ping".replace("/./", "/"), "/api%252fagent/ping", "/api\\agent\\ping"]) {
        assert.notEqual(http(u), null, u);
    }
});
check("routePath", () => assert.equal(routePath("/API//Agent/Ping/?a=b#c"), "/api/agent/ping"));
check("websocket families", () => {
    assert.equal(agentFamilyOfUpgrade("/ws/agent"), "websocket");
    assert.equal(agentFamilyOfUpgrade("/ws/desktop-tunnel"), "websocket");
    assert.equal(agentFamilyOfUpgrade("/WS/Agent"), "websocket");
    assert.equal(agentFamilyOfUpgrade("/ws/shell?role=agent&agentUuid=x"), "websocket");
    assert.equal(agentFamilyOfUpgrade("/ws/shell?role=ui&agentUuid=x"), null);
    assert.equal(agentFamilyOfUpgrade("/ws"), null);
    assert.equal(agentFamilyOfUpgrade("/ws/remote-console"), null); // decided at the agent hello
});

// ---- client address detection -----------------------------------------------------------------------------------
const req = (peer, headers = {}) => ({ headers, socket: { remoteAddress: peer } });
const cfg = (mode, trusted = [], cloudflareHeader = false) => ({ mode, trusted, cloudflareHeader });
const R = (peer, headers, c) => resolveClientIp(req(peer, headers), c);

check("no headers: the peer", () => assert.equal(R("203.0.113.9", {}, cfg("none")), "203.0.113.9"));
check("mode none ignores every header", () => assert.equal(R("10.0.0.5", { "x-forwarded-for": "203.0.113.9", "cf-connecting-ip": "203.0.113.9" }, cfg("none")), "10.0.0.5"));
check("IPv4-mapped peers are plain IPv4", () => assert.equal(R("::ffff:203.0.113.9", {}, cfg("none")), "203.0.113.9"));

// Spoofing: a caller that reaches the backend directly (public peer) writes whatever headers it likes.
for (const mode of ["none", "private", "list"]) {
    check(`spoof, direct public caller, mode ${mode}: headers are ignored`, () => {
        const c = cfg(mode, mode === "list" ? ["10.0.0.0/8"] : [], true);
        assert.equal(R("198.51.100.99", { "x-forwarded-for": "203.0.113.9", "cf-connecting-ip": "203.0.113.9" }, c), "198.51.100.99");
    });
}
check("legacy still believes the headers (the old behaviour, unchanged)", () => {
    assert.equal(R("198.51.100.99", { "x-forwarded-for": "203.0.113.9, 1.2.3.4" }, cfg("legacy")), "203.0.113.9");
    assert.equal(R("198.51.100.99", { "cf-connecting-ip": "203.0.113.8", "x-forwarded-for": "203.0.113.9" }, cfg("legacy")), "203.0.113.8");
    assert.equal(R("198.51.100.99", { "cf-connecting-ip": "junk" }, cfg("legacy")), "198.51.100.99");
});
check("private proxy: the proxy's own appended address is the client", () => {
    assert.equal(R("10.0.0.2", { "x-forwarded-for": "198.51.100.7" }, cfg("private")), "198.51.100.7");
});
check("private proxy: an address the client prepended is not reached", () => {
    // The client sent "203.0.113.9"; the proxy appended the real one.
    assert.equal(R("10.0.0.2", { "x-forwarded-for": "203.0.113.9, 198.51.100.7" }, cfg("private")), "198.51.100.7");
});
check("private proxy: a chain of our own proxies is skipped", () => {
    assert.equal(R("10.0.0.2", { "x-forwarded-for": "203.0.113.9, 198.51.100.7, 10.0.0.3, 172.16.4.4" }, cfg("private")), "198.51.100.7");
});
check("private proxy ignores CF-Connecting-IP unless the Cloudflare switch is on", () => {
    assert.equal(R("10.0.0.2", { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.7" }, cfg("private", [], false)), "198.51.100.7");
    assert.equal(R("10.0.0.2", { "cf-connecting-ip": "203.0.113.9", "x-forwarded-for": "198.51.100.7" }, cfg("private", [], true)), "203.0.113.9");
});
check("Cloudflare switch: a garbage CF header falls back to the chain", () => {
    assert.equal(R("10.0.0.2", { "cf-connecting-ip": "evil", "x-forwarded-for": "198.51.100.7" }, cfg("private", [], true)), "198.51.100.7");
});
check("a garbage entry in the chain is not guessed at: the peer is used", () => {
    assert.equal(R("10.0.0.2", { "x-forwarded-for": "203.0.113.9, not-an-ip" }, cfg("private")), "10.0.0.2");
});
check("IPv6 clients through a private proxy", () => {
    assert.equal(R("::1", { "x-forwarded-for": "2001:db8::7" }, cfg("private")), "2001:db8::7");
    assert.equal(R("fd00::2", { "x-forwarded-for": "2001:db8::7, fd00::3" }, cfg("private")), "2001:db8::7");
});
check("list mode trusts only the listed proxies", () => {
    const c = cfg("list", ["192.0.2.10", "192.0.2.64/26"]);
    assert.equal(R("192.0.2.10", { "x-forwarded-for": "198.51.100.7" }, c), "198.51.100.7");
    assert.equal(R("192.0.2.100", { "x-forwarded-for": "198.51.100.7" }, c), "198.51.100.7");
    assert.equal(R("10.0.0.2", { "x-forwarded-for": "198.51.100.7" }, c), "10.0.0.2", "a private peer is not trusted in list mode");
    assert.equal(R("192.0.2.11", { "x-forwarded-for": "198.51.100.7" }, c), "192.0.2.11");
});
check("a repeated header value (array) is read as one chain", () => {
    assert.equal(R("10.0.0.2", { "x-forwarded-for": ["203.0.113.9", "198.51.100.7"] }, cfg("private")), "198.51.100.7");
});
check("all hops are our own: the first one", () => assert.equal(R("10.0.0.2", { "x-forwarded-for": "10.9.9.9, 10.0.0.3" }, cfg("private")), "10.9.9.9"));
check("private ranges", () => {
    for (const ip of ["127.0.0.1", "10.1.2.3", "172.16.0.1", "172.31.255.255", "192.168.1.1", "::1", "fd12::1", "fe80::1"]) assert.equal(isPrivateAddress(ip), true, ip);
    for (const ip of ["172.32.0.1", "11.0.0.1", "203.0.113.1", "2001:db8::1", null]) assert.equal(isPrivateAddress(ip), false, String(ip));
});
check("trusted list text", () => assert.deepEqual(parseTrustedList("10.0.0.1, 10.1.0.0/16;fd00::/8\n# c\n"), ["10.0.0.1", "10.1.0.0/16", "fd00::/8"]));

// ---- lockout warning logic --------------------------------------------------------------------------------------
check("lockoutRisk sorts a fleet into covered, blocked and unknown", () => {
    const fleet = [
        { deviceId: "a", name: "PC-A", address: "203.0.113.20", lastSeenAt: null },
        { deviceId: "b", name: "PC-B", address: "198.51.100.1", lastSeenAt: null },
        { deviceId: "c", name: "PC-C", address: null, lastSeenAt: null },
        { deviceId: "d", name: "PC-D", address: "2001:db8:abcd::9", lastSeenAt: null },
    ];
    const r = lockoutRisk(L, fleet);
    assert.equal(r.covered, 2);
    assert.deepEqual(r.blocked, [{ deviceId: "b", name: "PC-B", address: "198.51.100.1" }]);
    assert.deepEqual(r.unknown, [{ deviceId: "c", name: "PC-C" }]);
});
check("an empty fleet has no risk", () => assert.deepEqual(lockoutRisk(L, []), { blocked: [], unknown: [], covered: 0 }));

// ---- the gate itself (no network) -------------------------------------------------------------------------------
const run = async (mw, url, headers = {}) => {
    const out = { status: null, body: null, nexted: false };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; } };
    await mw({ originalUrl: url, url, method: "POST", headers, socket: { remoteAddress: "10.0.0.2" } }, res, () => { out.nexted = true; });
    return out;
};
const seen = [];
const svc = { async check(r, family) { seen.push(family); return { block: r.headers["x-block"] === "1" }; } };
(async () => {
    const mw = createAgentNetworkGate(svc);
    const a = await run(mw, "/api/agent/ping", { "x-block": "1" });
    check("gate: a blocked agent request gets a generic 403", () => { assert.equal(a.status, 403); assert.deepEqual(a.body, REFUSAL_BODY); assert.equal(a.nexted, false); assert.deepEqual(Object.keys(a.body).sort(), ["message", "statusCode"]); });
    const b = await run(mw, "/api/agent/ping", {});
    check("gate: an allowed agent request goes on", () => assert.equal(b.nexted, true));
    seen.length = 0;
    const c = await run(mw, "/api/devices", { "x-block": "1" });
    check("gate: staff routes are never asked", () => { assert.equal(c.nexted, true); assert.equal(seen.length, 0); });

    // Upgrade wrapper
    const listeners = [];
    const calls = [];
    const server = { listeners: () => [...listeners], removeAllListeners() { listeners.length = 0; }, on(_e, l) { listeners.push(l); } };
    listeners.push((req) => calls.push(req.url));
    installUpgradeGate(server, svc);
    const sock = () => { const s = { written: "", destroyed: false, on() { }, write(t) { this.written += t; }, destroy() { this.destroyed = true; } }; return s; };
    const up = async (url, headers) => { const s = sock(); server.listeners()[0]({ url, headers }, s, Buffer.alloc(0)); await new Promise((r) => setTimeout(r, 20)); return s; };
    const s1 = await up("/ws/agent", { "x-block": "1" });
    check("upgrade: a blocked agent socket gets a bare 403 and is closed", () => { assert.match(s1.written, /^HTTP\/1\.1 403 Forbidden/); assert.equal(s1.destroyed, true); assert.equal(calls.length, 0); });
    await up("/ws/agent", {});
    check("upgrade: an allowed agent socket reaches the original listeners", () => assert.deepEqual(calls, ["/ws/agent"]));
    await up("/ws", { "x-block": "1" });
    check("upgrade: the browser socket is never asked", () => assert.deepEqual(calls, ["/ws/agent", "/ws"]));

    console.log(`\n${n - failed}/${n} passed`);
    process.exit(failed ? 1 : 0);
})();
