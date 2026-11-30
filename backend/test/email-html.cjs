// The email engine's pure parts, without a database or a server: escaping, the sanitiser, text and HTML conversion, the frame, every
// registered template rendering with its sample values, and the ticket email defaults.
// Run after a build: DIST=dist node test/email-html.cjs
const path = require("node:path");
const assert = require("node:assert/strict");
const dist = path.join(__dirname, "..", process.env.DIST || "dist", "templates");
const h = require(path.join(dist, "email-html.js"));
const reg = require(path.join(dist, "email-template-registry.js"));
const svc = require(path.join(dist, "email-templates.service.js"));
const core = require(path.join(dist, "ticket-mail-core.js"));

let passed = 0, failed = 0;
const check = (name, fn) => { try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); } };

const FRAME = { enabled: true, accent: "#2563eb", logoUrl: "https://example.test/logo.png", orgName: "Acme IT", headerHtml: null, footerHtml: null, signature: "The Acme team", companyDetails: "1 High Street", footerNote: "You get this because you asked for help." };
const OFF = { ...FRAME, enabled: false, signature: "", footerNote: "" };

check("values are escaped when put into HTML", () => {
    const out = h.valueToHtml('<img src=x onerror=alert(1)> & "q"\nnext');
    assert.ok(!out.includes("<img"));
    assert.match(out, /&lt;img/);
    assert.match(out, /<br>next$/);
});

check("the sanitiser drops scripts, handlers, frames, forms, styles and unsafe links", () => {
    const dirty = [
        '<p onclick="x()">Hi <b>there</b></p>',
        '<script>alert(1)</script>',
        '<iframe src="https://evil.test"></iframe>',
        '<form action="https://evil.test/post" method="post"><input name="a"><button>Go</button></form>',
        '<style>body{background:url(javascript:x)}</style>',
        '<a href="javascript:alert(1)">bad</a>',
        '<a href="  JaVa\tScRiPt:alert(1)">bad2</a>',
        '<a href="data:text/html;base64,AAAA">bad3</a>',
        '<a href="https://ok.test/p?a=1&b=2" target="_blank">good</a>',
        '<img src="javascript:alert(1)" onerror="x()">',
        '<img src="https://ok.test/a.png" alt="a">',
        '<div style="color:red;background:url(javascript:x);position:fixed">s</div>',
        '<!-- comment --><svg onload="x()"><circle/></svg>',
    ].join("");
    const out = h.sanitizeHtml(dirty);
    for (const bad of ["<script", "alert(1)", "<iframe", "<form", "<input", "<style", "javascript:", "data:text", "onerror", "onclick", "onload", "position", "<svg", "evil.test", "comment"]) {
        assert.ok(!out.toLowerCase().includes(bad), `${bad} is gone: ${out}`);
    }
    assert.match(out, /<a href="https:\/\/ok\.test\/p\?a=1&amp;b=2" rel="noopener noreferrer">good<\/a>/);
    assert.match(out, /<img src="https:\/\/ok\.test\/a\.png" alt="a">/);
    assert.match(out, /style="color:red"/);
    assert.match(out, /<b>there<\/b>/);
});

check("the sanitiser keeps variables in links, closes open tags and handles a lone <", () => {
    assert.match(h.sanitizeHtml('<a href="{{link}}">Open</a>'), /href="\{\{link\}\}"/);
    assert.equal(h.sanitizeHtml("<p><b>open"), "<p><b>open</b></p>");
    assert.equal(h.sanitizeHtml("1 < 2"), "1 &lt; 2");
});

check("a link made from a value is checked again after it is filled in", () => {
    const body = h.sanitizeHtml('<a href="{{link}}">Open</a>');
    const evil = svc.composeMessage({ subject: "S", body, format: "html" }, { link: "javascript:alert(1)" }, OFF);
    assert.ok(!/javascript:/i.test(evil.html), evil.html);
    const good = svc.composeMessage({ subject: "S", body, format: "html" }, { link: "https://ok.test/x?a=1&b=2" }, OFF);
    assert.match(good.html, /href="https:\/\/ok\.test\/x\?a=1&amp;b=2"/);
});

check("a hostile value cannot add markup in a plain text or an HTML wording", () => {
    const v = { name: '<script>alert(1)</script><img src=x onerror=alert(2)>' };
    const t = svc.composeMessage({ subject: "Hi {{name}}", body: "Hello {{name}}", format: "text" }, v, FRAME);
    const x = svc.composeMessage({ subject: "Hi {{name}}", body: "<p>Hello {{name}}</p>", format: "html" }, v, FRAME);
    for (const m of [t, x]) {
        assert.ok(!/<script|<img src=x/i.test(m.html), m.html);
        assert.match(m.html, /&lt;script&gt;/);
    }
});

check("plain text becomes paragraphs and links, and HTML becomes readable text", () => {
    const html = h.textToHtml("Line one\nLine two\n\nSee https://ex.test/a?b=1&c=2. Thanks");
    assert.match(html, /<p[^>]*>Line one<br>Line two<\/p>/);
    assert.match(html, /<a href="https:\/\/ex\.test\/a\?b=1&amp;c=2">[^<]*<\/a>\./);
    assert.equal(h.htmlToText('<p>Hi &amp; bye</p><p><a href="https://x.test">site</a></p>'), "Hi & bye\n\nsite (https://x.test)");
});

check("the frame has the logo, accent, signature, details and note; switched off it is only the content", () => {
    const m = svc.composeMessage({ subject: "S", body: "Hello", format: "text" }, {}, FRAME);
    for (const part of ["https://example.test/logo.png", "#2563eb", "The Acme team", "1 High Street", "You get this because", "Acme IT"]) assert.ok(m.html.includes(part), part);
    assert.match(m.body, /^Hello\n\nThe Acme team\n\nYou get this because/);
    const off = svc.composeMessage({ subject: "S", body: "Hello", format: "text" }, {}, OFF);
    assert.equal(off.html, null, "plain text with no frame goes out as plain text, as before");
    assert.equal(off.body, "Hello");
    assert.ok(!h.renderFrame({ ...FRAME, logoUrl: "javascript:alert(1)" }, { subject: "S", contentHtml: "x" }).includes("javascript:"));
});

check("every registered template renders with its sample values: no leftover variables, in both formats, with and without the frame", () => {
    for (const d of reg.EMAIL_TEMPLATES) {
        const values = reg.sampleValues(d);
        for (const frame of [FRAME, OFF]) {
            for (const format of ["text", "html"]) {
                const body = format === "html" ? h.textToHtml(d.body) : d.body;
                const m = svc.composeMessage({ subject: d.subject, body, format }, values, frame);
                assert.ok(!/\{\{/.test(m.subject + m.body + (m.html || "")), `${d.key}/${format}: leftover variable`);
                assert.ok(m.subject.length > 0 && m.body.length > 0, `${d.key} has content`);
                assert.ok(!/<script/i.test(m.html || ""));
            }
        }
        assert.ok(d.label && d.description && d.variables.length > 0, `${d.key} is described`);
        assert.ok(reg.areaOf(d) && reg.EMAIL_AREAS.some((a) => a.key === reg.areaOf(d)), `${d.key} has an area`);
        assert.ok(reg.recipientOf(d), `${d.key} says who gets it`);
    }
    const keys = reg.EMAIL_TEMPLATES.map((d) => d.key);
    assert.equal(new Set(keys).size, keys.length, "keys are unique");
    for (const area of ["tickets", "billing", "reports", "alerts", "accounts", "system"]) assert.ok(reg.EMAIL_TEMPLATES.some((d) => reg.areaOf(d) === area), `area ${area} is used`);
});

check("a template added without an area is still listed (the area is worked out from its key)", () => {
    assert.equal(reg.areaOf({ key: "ticket.escalated", purpose: "tickets", variables: [] }), "tickets");
    assert.equal(reg.areaOf({ key: "something_new", purpose: "reports", variables: [] }), "system");
});

check("saving an HTML wording cleans it, refuses unknown variables and keeps the needed ones", () => {
    const d = reg.templateDef("portal_invite");
    const ok = reg.checkWordingAs(d, "Hi", '<p>Go <a href="{{link}}" onclick="x()">here</a><script>1</script></p>', "html");
    assert.equal(ok.sanitised, true);
    assert.ok(!/script|onclick/.test(ok.body));
    assert.ok(ok.body.includes("{{link}}"));
    assert.throws(() => reg.checkWordingAs(d, "Hi", "<p>{{nope}} {{link}}</p>", "html"), /not a variable/);
    assert.throws(() => reg.checkWordingAs(d, "Hi", "<p>No link</p>", "html"), /must include/);
    assert.deepEqual(reg.unknownVariables(d, "{{name}} {{x}}", "{{y}}"), ["x", "y"]);
});

check("ticket emails: the defaults are today's behaviour (only the reply to the requester is on)", () => {
    for (const i of core.TICKET_EVENT_INFO) assert.equal(i.defaults.enabled, i.event === "reply", i.event);
    const r = core.resolveRule("reply", [], null);
    assert.deepEqual(r, { rule: { enabled: true, toRequester: true, toAssignee: false, extraAddresses: [], templateKey: "ticket_reply" }, source: "default" });
    assert.equal(core.resolveRule("closed", [], null).rule.enabled, false);
});

check("ticket emails: a customer's own rule wins over the global one, which wins over the default", () => {
    const g = { scope: "all", enabled: true, toRequester: true, toAssignee: false, extraAddresses: [], templateKey: "ticket_closed" };
    const c = { ...g, scope: "11111111-1111-1111-1111-111111111111", enabled: false };
    assert.equal(core.resolveRule("closed", [g, c], c.scope).source, "customer");
    assert.equal(core.resolveRule("closed", [g, c], c.scope).rule.enabled, false);
    assert.equal(core.resolveRule("closed", [g, c], "22222222-2222-2222-2222-222222222222").source, "global");
    assert.equal(core.resolveRule("closed", [g, c], null).rule.enabled, true);
});

check("ticket emails: rules are checked when saved", () => {
    const good = { enabled: true, toRequester: true, templateKey: "ticket_closed", extraAddresses: ["Copy@Example.test"] };
    assert.deepEqual(core.checkRuleInput("closed", good).extraAddresses, ["copy@example.test"]);
    assert.throws(() => core.checkRuleInput("closed", { ...good, templateKey: "alert" }), /ticket email templates/);
    assert.throws(() => core.checkRuleInput("closed", { enabled: true, templateKey: "ticket_closed" }), /Choose who/);
    assert.throws(() => core.checkRuleInput("closed", { ...good, extraAddresses: ["nope"] }), /not an email/);
    assert.throws(() => core.checkRuleInput("assigned", { enabled: true, toRequester: true }), /not a recipient/);
    assert.throws(() => core.checkRuleInput("sleeping", good), /no such/);
    assert.equal(core.checkRuleInput("closed", { enabled: false }).enabled, false);
});

check("the ticket tag is put back into a subject that lost it", () => {
    assert.equal(core.withTicketTag("Hello", 7), "Hello [#7]");
    assert.equal(core.withTicketTag("Re: x [#7]", 7), "Re: x [#7]");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
