// The web app's proxy (frontend/proxy.ts) and the API classify pages with two copies of one table. This runs both over the same paths,
// and checks that the proxy file asks the API (not its own copy of the list), uses the right path and fails open: node test/netaccess-proxy-parity.cjs
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const assert = require("node:assert/strict");
const ts = require("typescript");

const { classifyPage } = require(path.join(__dirname, "..", "dist", "network-access", "network-access.policy.js"));
const { WEB_CHECK_PATH } = require(path.join(__dirname, "..", "dist", "network-access", "network-access.policy.js"));

const scopeSrc = fs.readFileSync(path.join(__dirname, "..", "..", "frontend", "lib", "netaccess-scope.ts"), "utf8");
const js = ts.transpileModule(scopeSrc, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2020 } }).outputText;
const mod = { exports: {} };
vm.runInNewContext(js, { module: mod, exports: mod.exports });
const { pageScope } = mod.exports;

let failed = 0, n = 0;
const check = (name, fn) => { n++; try { fn(); console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}\n     ${e.message}`); } };

const PATHS = [
    "/", "/login", "/login/", "/LOGIN", "/auth/login", "/_next/static/chunks/main.js", "/_next/image", "/static/uploads/a.png", "/images/x.png", "/fonts/a.woff2", "/favicon.ico",
    "/robots.txt", "/sitemap.xml", "/logo.png", "/pay/abc", "/pay", "/survey", "/survey/x", "/portal", "/portal/tickets", "/Portal/Tickets", "//portal//tickets", "/%70ortal/x", "/administration",
    "/administration/security", "/devices/123", "/tickets", "/knowledge-base", "/account", "/a.css", "/x/y.js", "/loginx", "/payment", "/surveys", "/portalx", "/_nextx/a", "/..%2fportal/x",
];
for (const p of PATHS) {
    for (const portalHost of [false, true]) {
        check(`parity ${p} portalHost=${portalHost}`, () => assert.equal(pageScope(p, { portalHost }), classifyPage(p, { portalHost })));
    }
}

const proxy = fs.readFileSync(path.join(__dirname, "..", "..", "frontend", "proxy.ts"), "utf8");
check("the proxy asks the API where the list lives, at the internal path that is not under /api", () => {
    assert.ok(proxy.includes("/internal/netaccess/web-check") && WEB_CHECK_PATH === "/internal/netaccess/web-check");
    assert.ok(!proxy.includes("/api/internal/netaccess"));
});
check("the proxy forwards the client's chain as written and never invents an address", () => {
    assert.match(proxy, /"x-forwarded-for": xff/);
    assert.match(proxy, /"cf-connecting-ip": cf/);
    assert.ok(!/x-real-ip/i.test(proxy), "no other client address header is read");
});
check("the proxy fails open and judges pages only (the API judges /api)", () => {
    assert.match(proxy, /!pathname\.startsWith\("\/api\/"\)/);
    assert.ok((proxy.match(/return false;/g) || []).length >= 3, "error, non-OK and inactive answers let the request through");
});
check("static files go through the proxy too (the matcher no longer skips them)", () => {
    assert.match(proxy, /matcher: \["\/:path\*"\]/);
});
check("the refusal reveals nothing about the product", () => {
    assert.match(proxy, /new NextResponse\("Forbidden", \{ status: 403/);
});

console.log(`\n${n - failed}/${n} passed`);
process.exit(failed ? 1 : 0);
