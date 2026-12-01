// The network access list and client-address detection, as plain functions. No database, no server: node test/netaccess-units.cjs
const path = require("node:path");
const assert = require("node:assert/strict");
const dist = (p) => require(path.join(__dirname, "..", "dist", p));
const { resolveClientIp, describeRequest, isPrivateAddress, parseTrustedList } = dist("common/client-ip.js");
const P = dist("network-access/network-access.policy.js");
const { classifyHttp, classifyUpgrade, classifyPage, routePath, parseNetworkList, sanitizeEntries, compile, judge, lockoutRisk, selfWouldBeLockedOut, fromRow, emergencyPath, agentFamilyOfHttp, agentFamilyOfUpgrade, isLoopback, addressInList } = P;
const { createNetworkAccessGate, installUpgradeGate, REFUSAL_BODY } = dist("network-access/network-access.gate.js");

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

// ---- membership and boundaries (v4, v6, CIDR, overlaps) ---------------------------------------------------------
const L = list("203.0.113.0/24\n198.51.100.10\n2001:db8:abcd::/48\n10.0.0.0/31\n203.0.113.0/25");
const inL = (ip) => addressInList(L, ip);
for (const ip of ["203.0.113.0", "203.0.113.255", "198.51.100.10", "2001:db8:abcd::1", "2001:db8:abcd:ffff:ffff:ffff:ffff:ffff", "10.0.0.0", "10.0.0.1", "203.0.113.200"]) {
    check(`inside: ${ip}`, () => assert.equal(inL(ip), true));
}
for (const ip of ["203.0.112.255", "203.0.114.0", "198.51.100.9", "198.51.100.11", "2001:db8:abce::1", "2001:db8:abcc:ffff::1", "10.0.0.2", "::1", "garbage", "", null, undefined, 42]) {
    check(`outside: ${String(ip)}`, () => assert.equal(inL(ip), false));
}
check("IPv4-mapped IPv6 is matched as IPv4", () => { assert.equal(inL("::ffff:203.0.113.9"), true); assert.equal(inL("::ffff:203.0.114.9"), false); });
check("an IPv6 address never matches an IPv4 range", () => assert.equal(inL("::ffff:0:203.0.113.9"), false));
check("an empty list contains nothing", () => assert.equal(addressInList([], "203.0.113.1"), false));
check("a zone id is ignored", () => assert.equal(addressInList(list("fe80::/10"), "fe80::1%eth0"), true));
check("the GSA example ranges match", () => {
    const g = list("128.94.0.0/19\n151.206.0.0/16");
    assert.equal(addressInList(g, "128.94.31.255"), true); assert.equal(addressInList(g, "128.94.32.0"), false);
    assert.equal(addressInList(g, "151.206.200.1"), true); assert.equal(addressInList(g, "151.207.0.1"), false);
});

// ---- structured entries ---------------------------------------------------------------------------------------
check("sanitizeEntries keeps labels, groups and notes, and drops an exact duplicate", () => {
    const r = sanitizeEntries([{ cidr: "128.94.0.0/19", label: "GSA", group: "Global Secure Access egress", note: "n" }, { cidr: "128.94.0.0/19", label: "x", group: "Global Secure Access egress", note: "" }, { cidr: "203.0.113.5", label: "", group: "", note: "" }]);
    assert.ok(r.ok); assert.equal(r.entries.length, 2); assert.equal(r.entries[0].group, "Global Secure Access egress");
});
check("sanitizeEntries names the bad row and refuses /0", () => {
    assert.match(sanitizeEntries([{ cidr: "1.2.3.4" }, { cidr: "nope" }]).error, /Row 2/);
    assert.equal(sanitizeEntries([{ cidr: "0.0.0.0/0" }]).ok, false);
    assert.equal(sanitizeEntries([{ cidr: "1.2.3.4", label: "x".repeat(81) }]).ok, false);
    assert.equal(sanitizeEntries("x").ok, false);
    assert.equal(sanitizeEntries([{ label: "no address" }]).ok, false);
});
check("a comment in the address cell is ignored, two ranges in one row are refused", () => {
    assert.equal(sanitizeEntries([{ cidr: "1.2.3.4 # office" }]).ok, true);
    assert.equal(sanitizeEntries([{ cidr: "1.2.3.4\n5.6.7.8" }]).ok, false);
});
check("fromRow falls back to safe values", () => {
    const p = fromRow({ mode: "bogus", proxy_mode: "weird", entries: "junk", scopes: { web: "yes" } });
    assert.equal(p.mode, "off"); assert.equal(p.proxyMode, "legacy"); assert.deepEqual(p.entries, []); assert.equal(p.scopes.web, true);
    assert.equal(fromRow(null).mode, "off");
});

// ---- judging ------------------------------------------------------------------------------------------------------
const ALL = ["agents", "web", "portal", "public", "websockets"];
const OWN = new Set(["192.0.2.50"]);
const pol = (mode, over = {}) => ({
    mode, scopes: { agents: true, web: true, portal: true, public: true, websockets: true },
    entries: [{ cidr: "203.0.113.0/24", label: "office", group: "g", note: "" }], emergency: "", monitoring: "", proxyMode: "none", trustedProxies: "", cloudflareHeader: false, ...over,
});
const J = (policy, ctx) => judge(compile(policy), { own: OWN, ...ctx });
check("off allows everything and records nothing", () => assert.deepEqual(J(pol("off"), { scope: "web", address: "1.1.1.1" }), { allowed: true, enforced: false, reason: null, exempt: null }));
check("log-only lets an outside address through but names the reason", () => { const v = J(pol("log"), { scope: "web", address: "1.1.1.1" }); assert.equal(v.allowed, true); assert.equal(v.reason, "address_not_in_list"); });
check("log-only is quiet for an inside address", () => assert.equal(J(pol("log"), { scope: "web", address: "203.0.113.4" }).reason, null));
check("enforce refuses an outside address and admits an inside one", () => {
    assert.equal(J(pol("enforce"), { scope: "web", address: "1.1.1.1" }).allowed, false);
    assert.equal(J(pol("enforce"), { scope: "web", address: "203.0.113.4" }).allowed, true);
});
check("enforce refuses an unreadable address", () => { const v = J(pol("enforce"), { scope: "web", address: null }); assert.equal(v.allowed, false); assert.equal(v.reason, "address_unknown"); });
check("the server switch ignores the list", () => assert.equal(J(pol("enforce"), { scope: "web", address: "1.1.1.1", envIgnored: true }).allowed, true));
check("an empty or damaged list never locks everyone out", () => {
    assert.equal(J(pol("enforce", { entries: [] }), { scope: "web", address: "1.1.1.1" }).allowed, true);
    assert.equal(J(pol("enforce", { entries: [{ cidr: "garbage" }] }), { scope: "web", address: "1.1.1.1" }).allowed, true);
    assert.equal(J(pol("enforce", { emergency: "garbage" }), { scope: "web", address: "1.1.1.1" }).allowed, true);
});
for (const scope of ALL) {
    check(`scope ${scope}: enforced when ticked, untouched when not`, () => {
        assert.equal(J(pol("enforce"), { scope, address: "1.1.1.1" }).allowed, false);
        assert.equal(J(pol("enforce", { scopes: { ...pol("x").scopes, [scope]: false } }), { scope, address: "1.1.1.1" }).allowed, true);
        const only = Object.fromEntries(ALL.map((s) => [s, s === scope]));
        for (const o of ALL.filter((s) => s !== scope)) assert.equal(J(pol("enforce", { scopes: only }), { scope: o, address: "1.1.1.1" }).allowed, true, `${o} must be open when only ${scope} is ticked`);
    });
}
check("loopback and the host's own addresses are always allowed", () => {
    for (const a of ["127.0.0.1", "127.9.9.9", "::1", "::ffff:127.0.0.1", "192.0.2.50"]) assert.equal(J(pol("enforce"), { scope: "web", address: a }).allowed, true, a);
    assert.equal(J(pol("enforce"), { scope: "web", address: "192.0.2.51" }).allowed, false);
    assert.equal(isLoopback("127.0.0.1"), true); assert.equal(isLoopback("10.0.0.1"), false);
});
check("monitoring addresses reach the health endpoints only", () => {
    const p = pol("enforce", { monitoring: "198.51.100.9" });
    assert.equal(J(p, { scope: "public", address: "198.51.100.9", path: "/healthz", health: true }).allowed, true);
    assert.equal(J(p, { scope: "public", address: "198.51.100.9", path: "/login" }).allowed, false);
    assert.equal(J(p, { scope: "web", address: "198.51.100.9", path: "/api/devices" }).allowed, false);
    assert.equal(J(p, { scope: "public", address: "198.51.100.10", path: "/healthz", health: true }).allowed, false, "an unlisted address cannot reach health");
});
check("emergency addresses reach sign-in and the Administration > Security area only", () => {
    const p = pol("enforce", { emergency: "198.51.100.77" });
    for (const path of ["/login", "/administration", "/administration/security", "/_next/static/chunks/a.js", "/api/auth/login", "/api/admin/network-access", "/api/admin/security-policies", "/api/users/me"]) {
        assert.equal(J(p, { scope: "web", address: "198.51.100.77", path }).allowed, true, path);
    }
    for (const path of ["/api/devices", "/api/admin/backups", "/api/admin/users", "/", "/portal", "/api/agent/ping", "/ws"]) {
        assert.equal(J(p, { scope: "web", address: "198.51.100.77", path }).allowed, false, path);
    }
    assert.equal(J(p, { scope: "public", address: "198.51.100.77", path: "/healthz", health: true }).allowed, false);
    assert.equal(emergencyPath("/ADMINISTRATION//security/"), true);
    assert.equal(emergencyPath("/api/admin/network-accessx"), false);
});
check("an internal call (the web app asking the API) is let through, but agents and sockets are always judged by address", () => {
    for (const scope of ["web", "portal", "public"]) assert.equal(J(pol("enforce"), { scope, address: "10.9.9.9", internal: true }).exempt, "internal", scope);
    for (const scope of ["agents", "websockets"]) assert.equal(J(pol("enforce"), { scope, address: "10.9.9.9", internal: true }).allowed, false, scope);
});
check("mapped addresses are judged as plain addresses", () => assert.equal(J(pol("enforce"), { scope: "web", address: "::ffff:203.0.113.5" }).allowed, true));

// ---- which requests are which scope ---------------------------------------------------------------------------------
const cls = (u) => classifyHttp(u).scope;
check("agent traffic", () => { for (const u of ["/api/agent/enroll", "/api/agent/ping", "/api/agent/updates/check", "/api/provisioning/agent-packages/windows", "/api/agent/tray/tickets", "/api/agent/ingest/check-runs"]) assert.equal(cls(u), "agents", u); });
check("agent families are unchanged", () => {
    assert.equal(agentFamilyOfHttp("/api/agent/enroll"), "enroll"); assert.equal(agentFamilyOfHttp("/api/agent/tray/tickets"), "tray");
    assert.equal(agentFamilyOfHttp("/api/provisioning/agent-packages/linux"), "update"); assert.equal(agentFamilyOfHttp("/api/agent/ping"), "check-in");
    assert.equal(agentFamilyOfHttp("/api/agentx/ping"), null);
});
check("web console and API", () => { for (const u of ["/api/devices", "/api/admin/users", "/api/tickets/1", "/api/v1/devices", "/api/portal-admin/accounts", "/api/provisioning/enrollment-keys", "/api/agents", "/api/docs"]) assert.equal(cls(u), "web", u); });
check("customer portal", () => { for (const u of ["/api/portal/config", "/api/portal/tickets", "/api/portal/auth/login"]) assert.equal(cls(u), "portal", u); });
check("public pages", () => { for (const u of ["/api/auth/login", "/api/auth/login-config", "/api/auth/sso/callback", "/api/branding", "/api/public/billing/pay/abc", "/api/survey/x", "/api/portal/survey/x", "/static/uploads/a.png", "/docs", "/api/demo/x", "/api/provisioning/installer-bundles/abc/download"]) assert.equal(cls(u), "public", u); });
check("health is public and flagged", () => { assert.equal(classifyHttp("/healthz").health, true); assert.equal(classifyHttp("/healthz/email").health, true); assert.equal(classifyHttp("/healthz").scope, "public"); });
check("the web app's own question is internal and unreachable as /api", () => { assert.equal(classifyHttp("/internal/netaccess/web-check").internal, true); assert.equal(classifyHttp("/api/internal/netaccess/web-check").internal, false); });
check("case, slashes, encoding and query tricks do not hide a route", () => {
    for (const u of ["/API/AGENT/PING", "//api//agent//ping", "/api/agent/ping/", "/api/%61gent/ping", "/api/agent/ping?x=/api/devices", "/api%2fagent%2fping", "/api%252fagent/ping", "/api\\agent\\ping"]) assert.equal(cls(u), "agents", u);
    for (const u of ["/API/DEVICES", "//api//devices", "/api/%64evices", "/api%2fdevices", "/Api/Devices/?a=/api/auth"]) assert.equal(cls(u), "web", u);
    for (const u of ["/Healthz", "//healthz/", "/%68ealthz"]) assert.equal(classifyHttp(u).health, true, u);
});
check("routePath", () => assert.equal(routePath("/API//Agent/Ping/?a=b#c"), "/api/agent/ping"));
check("a request line in absolute form is judged by its path", () => {
    assert.equal(routePath("http://example.test/api/devices?x=1"), "/api/devices");
    assert.equal(cls("http://example.test/api/devices"), "web"); assert.equal(cls("HTTPS://h:8443/api/agent/ping"), "agents"); assert.equal(classifyHttp("http://h/healthz").health, true);
    assert.equal(classifyUpgrade("ws://h/ws/agent").scope, "agents");
});
check("websocket scopes", () => {
    assert.equal(classifyUpgrade("/ws/agent").scope, "agents"); assert.equal(classifyUpgrade("/ws/desktop-tunnel").scope, "agents");
    assert.equal(classifyUpgrade("/WS/Agent").scope, "agents"); assert.equal(classifyUpgrade("/ws/shell?role=agent&agentUuid=x").scope, "agents");
    assert.equal(classifyUpgrade("/ws/shell?role=ui&agentUuid=x").scope, "websockets"); assert.equal(classifyUpgrade("/ws").scope, "websockets");
    assert.equal(classifyUpgrade("/ws/remote-console").ambiguous, true);
    assert.equal(agentFamilyOfUpgrade("/ws/remote-console"), null);
});
check("pages of the web app", () => {
    assert.equal(classifyPage("/login"), "public"); assert.equal(classifyPage("/_next/static/chunks/x.js"), "public"); assert.equal(classifyPage("/favicon.ico"), "public"); assert.equal(classifyPage("/pay/abc"), "public"); assert.equal(classifyPage("/survey"), "public");
    assert.equal(classifyPage("/portal/tickets"), "portal"); assert.equal(classifyPage("/anything", { portalHost: true }), "portal");
    assert.equal(classifyPage("/administration"), "web"); assert.equal(classifyPage("/"), "web"); assert.equal(classifyPage("/devices/1"), "web");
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
const C = compile(pol("enforce", { entries: [{ cidr: "203.0.113.0/24" }, { cidr: "198.51.100.10" }, { cidr: "2001:db8:abcd::/48" }], emergency: "192.0.2.200" }));
check("lockoutRisk sorts a fleet into covered, blocked and unknown", () => {
    const fleet = [
        { deviceId: "a", name: "PC-A", address: "203.0.113.20", lastSeenAt: null },
        { deviceId: "b", name: "PC-B", address: "198.51.100.1", lastSeenAt: null },
        { deviceId: "c", name: "PC-C", address: null, lastSeenAt: null },
        { deviceId: "d", name: "PC-D", address: "2001:db8:abcd::9", lastSeenAt: null },
    ];
    const r = lockoutRisk(C, { agents: fleet, own: OWN });
    assert.equal(r.covered, 2);
    assert.deepEqual(r.blocked, [{ deviceId: "b", name: "PC-B", address: "198.51.100.1" }]);
    assert.deepEqual(r.unknown, [{ deviceId: "c", name: "PC-C" }]);
});
check("staff addresses are sorted too", () => {
    const r = lockoutRisk(C, { staff: [{ address: "203.0.113.5", users: ["a@x"], sessions: 1 }, { address: "9.9.9.9", users: ["b@x"], sessions: 2 }], own: OWN });
    assert.equal(r.staffCovered, 1); assert.equal(r.staffBlocked.length, 1); assert.equal(r.staffBlocked[0].address, "9.9.9.9");
});
check("an empty fleet has no risk", () => { const r = lockoutRisk(C, { own: OWN }); assert.deepEqual([r.blocked, r.unknown, r.covered, r.staffBlocked, r.staffCovered], [[], [], 0, [], 0]); });
check("the administrator: own address missing is a lockout; on the list is not; emergency is kept; loopback is suspicious", () => {
    assert.equal(selfWouldBeLockedOut(lockoutRisk(C, { selfAddress: "1.2.3.4", own: OWN })), true);
    assert.equal(selfWouldBeLockedOut(lockoutRisk(C, { selfAddress: "203.0.113.77", own: OWN })), false);
    const em = lockoutRisk(C, { selfAddress: "192.0.2.200", own: OWN }); assert.equal(em.self.exempt, "emergency"); assert.equal(selfWouldBeLockedOut(em), false);
    const lo = lockoutRisk(C, { selfAddress: "127.0.0.1", own: OWN }); assert.equal(lo.self.suspicious, true);
    assert.equal(selfWouldBeLockedOut(lockoutRisk(C, { selfAddress: null, own: OWN })), true);
});

// ---- describeRequest: the "internal call" rule -----------------------------------------------------------------------
check("a trusted proxy peer with no forwarding header is an internal call; with one, it is a client", () => {
    assert.equal(describeRequest(req("10.0.0.2", {}), cfg("private")).internal, true);
    assert.equal(describeRequest(req("10.0.0.2", { "x-forwarded-for": "198.51.100.7" }), cfg("private")).internal, false);
    assert.equal(describeRequest(req("198.51.100.99", {}), cfg("private")).internal, false, "a public peer is never internal");
    assert.equal(describeRequest(req("10.0.0.2", {}), cfg("legacy")).internal, false);
    assert.equal(describeRequest(req("10.0.0.2", {}), cfg("none")).internal, false);
    assert.equal(describeRequest(req("198.51.100.99", { "x-forwarded-for": "10.0.0.2" }), cfg("private")).internal, false, "a spoofing public peer is not a proxy");
});

// ---- the gate itself (no network) -------------------------------------------------------------------------------
const run = async (mw, url, headers = {}) => {
    const out = { status: null, body: null, nexted: false };
    const res = { status(c) { out.status = c; return this; }, json(b) { out.body = b; } };
    await mw({ originalUrl: url, url, method: "POST", headers, socket: { remoteAddress: "10.0.0.2" } }, res, () => { out.nexted = true; });
    return out;
};
const seen = [];
const svc = { async check(r, scope, via) { if (!via?.dry) seen.push(scope); return { block: r.headers["x-block"] === "1" || (r.headers["x-block-scope"] || "").split(",").includes(scope) }; } };
(async () => {
    const mw = createNetworkAccessGate(svc);
    const a = await run(mw, "/api/agent/ping", { "x-block": "1" });
    check("gate: a blocked request gets a generic 403", () => { assert.equal(a.status, 403); assert.deepEqual(a.body, REFUSAL_BODY); assert.equal(a.nexted, false); assert.deepEqual(Object.keys(a.body).sort(), ["message", "statusCode"]); });
    const b = await run(mw, "/api/agent/ping", {});
    check("gate: an allowed request goes on", () => assert.equal(b.nexted, true));
    seen.length = 0;
    for (const [u, s] of [["/api/devices", "web"], ["/api/portal/tickets", "portal"], ["/api/auth/login", "public"], ["/healthz", "public"], ["/api/agent/ping", "agents"]]) {
        const r = await run(mw, u, { "x-block": "1" });
        check(`gate: ${u} is judged as ${s}`, () => { assert.equal(r.status, 403); assert.equal(seen.pop(), s); });
    }
    seen.length = 0;
    const w = await run(mw, "/internal/netaccess/web-check", { "x-block": "1" });
    check("gate: the web app's own question is not judged here", () => { assert.equal(w.nexted, true); assert.equal(seen.length, 0); });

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
    const s2 = await up("/ws", { "x-block": "1" });
    check("upgrade: the browser socket is judged too (WebSockets scope)", () => { assert.match(s2.written, /403/); assert.equal(calls.length, 1); });
    await up("/ws", {});
    check("upgrade: an allowed browser socket passes", () => assert.deepEqual(calls, ["/ws/agent", "/ws"]));
    const s3 = await up("/ws/remote-console", { "x-block": "1" });
    check("upgrade: the shared console socket is refused early only when both readings refuse", () => { assert.match(s3.written, /403/); });
    await up("/ws/remote-console", { "x-block-scope": "agents" });
    await up("/ws/remote-console", { "x-block-scope": "websockets" });
    check("upgrade: the shared console socket passes when either reading allows (the first message decides)", () => assert.deepEqual(calls, ["/ws/agent", "/ws", "/ws/remote-console", "/ws/remote-console"]));
    const s4 = await up("/ws/shell?role=agent", { "x-block": "1" });
    check("upgrade: the shell socket is agent traffic only for role=agent", () => { assert.match(s4.written, /403/); });

    // An internal error never blocks (the service swallows it; the gate passes whatever comes back)
    const mw2 = createNetworkAccessGate({ check: async () => ({ block: false }) });
    const f = await run(mw2, "/api/devices", {});
    check("gate: a check that fails open lets the request through", () => assert.equal(f.nexted, true));

    console.log(`\n${n - failed}/${n} passed`);
    process.exit(failed ? 1 : 0);
})();
