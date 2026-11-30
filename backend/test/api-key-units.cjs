// The pure parts of the API keys: token shape, constant-time secret check, IP allow-list, rate-limit window. No database, no server.
//   node test/api-key-units.cjs
"use strict";
const assert = require("node:assert/strict");
const path = require("node:path");
const u = require(path.join(__dirname, "..", "dist", "api-keys", "api-key.util.js"));

let failed = 0;
const test = (name, fn) => { try { fn(); console.log(`  ok    ${name}`); } catch (e) { failed++; console.log(`  FAIL  ${name}\n        ${e.message}`); } };

test("a made token has the recognisable prefix, a 12 character id and a 256-bit secret, and parses back", () => {
    const id = u.newKeyId(), secret = u.newSecret();
    assert.match(id, /^[a-z0-9]{12}$/);
    assert.equal(secret.length, 43);
    const token = u.makeToken(id, secret);
    assert.ok(token.startsWith("adg_k_"));
    assert.deepEqual(u.parseToken(token), { keyId: id, secret });
    assert.notEqual(u.newSecret(), u.newSecret());
});
test("things that are not tokens do not parse", () => {
    for (const bad of [undefined, null, 5, "", "adg_k_", "adg_k_abc_def", `adg_k_${"a".repeat(12)}_${"b".repeat(42)}`, `adg_k_${"A".repeat(12)}_${"b".repeat(43)}`, `xdg_k_${"a".repeat(12)}_${"b".repeat(43)}`, "x".repeat(500), `adg_k_${"a".repeat(12)}_${"b".repeat(43)}x`]) assert.equal(u.parseToken(bad), null, String(bad));
});
test("only the hash of the secret matches; a wrong secret, an empty hash or a malformed hash do not", () => {
    const secret = u.newSecret();
    const hash = u.sha256Hex(secret);
    assert.equal(hash.length, 64);
    assert.ok(u.secretMatches(secret, hash));
    assert.ok(!u.secretMatches(u.newSecret(), hash));
    assert.ok(!u.secretMatches(secret, ""));
    assert.ok(!u.secretMatches(secret, "zz"));
    assert.ok(!hash.includes(secret), "the secret is not in what is stored");
});
test("scopes are a closed set", () => {
    assert.deepEqual(u.ALL_SCOPES.slice().sort(), ["devices:read", "runs:read", "scripts:read", "scripts:run"]);
    assert.ok(u.isScope("scripts:run")); assert.ok(!u.isScope("admin")); assert.ok(!u.isScope("constructor")); assert.ok(!u.isScope(undefined));
});
test("IP entries are cleaned: addresses and ranges only", () => {
    assert.equal(u.cleanIpEntry(" 203.0.113.7 "), "203.0.113.7");
    assert.equal(u.cleanIpEntry("203.0.113.0/24"), "203.0.113.0/24");
    assert.equal(u.cleanIpEntry("2001:db8::/32"), "2001:db8::/32");
    for (const bad of ["", "nope", "203.0.113.0/33", "203.0.113.0/", "2001:db8::/129", "1.2.3.4/24/5", "1.2.3.4 ; drop", "999.1.1.1", "1.2.3.4/-1"]) assert.equal(u.cleanIpEntry(bad), null, bad);
});
test("the allow-list admits listed addresses and ranges, v4-mapped v6 too, and nothing else; an empty list admits everyone", () => {
    assert.ok(u.ipAllowed(null, "1.2.3.4")); assert.ok(u.ipAllowed([], "1.2.3.4")); assert.ok(u.ipAllowed(undefined, null));
    const list = ["203.0.113.7", "198.51.100.0/24", "2001:db8::/32"];
    assert.ok(u.ipAllowed(list, "203.0.113.7")); assert.ok(u.ipAllowed(list, "198.51.100.200")); assert.ok(u.ipAllowed(list, "2001:db8::1")); assert.ok(u.ipAllowed(list, "::ffff:203.0.113.7"));
    assert.ok(!u.ipAllowed(list, "203.0.113.8")); assert.ok(!u.ipAllowed(list, "198.51.101.1")); assert.ok(!u.ipAllowed(list, "2001:db9::1"));
    assert.ok(!u.ipAllowed(list, null)); assert.ok(!u.ipAllowed(list, "not an ip"));
});
test("the sliding window allows the limit, then refuses, then lets calls through again as the window moves", () => {
    const w = new u.SlidingWindow(60_000);
    const t0 = 1_000_000;
    for (let i = 0; i < 3; i++) assert.ok(w.take("k", 3, t0 + i).allowed);
    const refused = w.take("k", 3, t0 + 10);
    assert.ok(!refused.allowed); assert.equal(refused.remaining, 0); assert.ok(refused.resetSeconds >= 1 && refused.resetSeconds <= 60);
    assert.ok(w.take("other", 3, t0 + 10).allowed, "keys are counted separately");
    assert.ok(w.take("k", 3, t0 + 60_001).allowed, "the oldest call has left the window");
    assert.equal(w.peekCount("k", t0 + 60_002), 1, "only the call made after the window moved still counts");
});
if (failed) { console.log(`\n${failed} failed`); process.exit(1); }
console.log("\nall passed");
