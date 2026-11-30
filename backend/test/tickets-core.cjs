// The rules of escalation levels, saved view filters, list filters and the demo's classification of the new routes,
// without a database or a server. Run after a build: node test/tickets-core.cjs
"use strict";
const path = require("node:path");
const assert = require("node:assert/strict");
const D = (p) => require(path.join(__dirname, "..", process.env.DIST || "dist", p));
const core = D("tickets/escalation.core.js");
const { cleanViewFilters } = D("tickets/ticket-views.service.js");
const { cleanPerson } = D("tickets/people.service.js");
const { listFilterSql } = D("tickets/ticket-list-filters.js");
const { judge } = D("demo-mode/demo-mode.rules.js");
const { auditRuleFor } = D("audit/audit-routes.js");
const { ALL_PERMISSIONS } = D("auth/policy.js");
const { templateDef, checkWording, sampleValues, renderText } = D("templates/email-template-registry.js");

let passed = 0, failed = 0;
const check = (name, fn) => { try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); } };
const U = "11111111-1111-4111-8111-111111111111";

check("the top level cannot be escalated further and the first cannot be lowered", () => {
    assert.deepEqual(core.nextLevel(1, 3, "up"), { ok: true, to: 2 });
    assert.deepEqual(core.nextLevel(2, 3, "up"), { ok: true, to: 3 });
    assert.equal(core.nextLevel(3, 3, "up").ok, false);
    assert.match(core.nextLevel(3, 3, "up").reason, /highest/);
    assert.deepEqual(core.nextLevel(3, 3, "down"), { ok: true, to: 2 });
    assert.equal(core.nextLevel(1, 3, "down").ok, false);
    assert.match(core.nextLevel(1, 3, "down").reason, /first/);
    // Two levels only: the second is the top.
    assert.equal(core.nextLevel(2, 2, "up").ok, false);
    assert.equal(core.nextLevel(1, 1, "up").ok, false);
});

check("a customer's own target replaces the default for that level only", () => {
    const defaults = [{ level: 2, name: "L2", targetKind: "user", targetId: "b" }, { level: 1, name: "L1", targetKind: "none", targetId: null }, { level: 3, name: "L3", targetKind: "role", targetId: "c" }];
    const out = core.resolveLevels(defaults, [{ level: 2, targetKind: "group", targetId: "g" }]);
    assert.deepEqual(out.map((l) => [l.level, l.name, l.targetKind, l.targetId]), [[1, "L1", "none", null], [2, "L2", "group", "g"], [3, "L3", "role", "c"]]);
});

check("priority goes up one step and stops at urgent", () => {
    assert.equal(core.raisePriority("low"), "medium");
    assert.equal(core.raisePriority("normal"), "high");
    assert.equal(core.raisePriority("medium"), "high");
    assert.equal(core.raisePriority("high"), "urgent");
    assert.equal(core.raisePriority("urgent"), "urgent");
});

check("the note reads Escalated L1 to L2 by X: reason", () => {
    assert.equal(core.escalationNote("up", "L1", "L2", "Sam", "Needs a server admin"), "Escalated L1 to L2 by Sam: Needs a server admin");
    assert.equal(core.escalationNote("up", "L1", "L2", "Sam", ""), "Escalated L1 to L2 by Sam");
    assert.equal(core.escalationNote("down", "L2", "L1", "Lee", "ok"), "De-escalated L2 to L1 by Lee: ok");
    assert.equal(core.cleanReason("  hi \r\n there  "), "hi \n there");
    assert.equal(core.cleanReason("x".repeat(900)).length, 500);
});

check("a team's ticket goes to whoever has the fewest open tickets", () => {
    assert.equal(core.leastLoaded([{ id: "b", open: 3 }, { id: "a", open: 1 }, { id: "c", open: 1 }]), "a");
    assert.equal(core.leastLoaded([{ id: "a", open: 0 }, { id: "b", open: 5 }], "a"), "b");
    assert.equal(core.leastLoaded([{ id: "a", open: 0 }], "a"), "a");
    assert.equal(core.leastLoaded([]), null);
});

check("level settings are checked", () => {
    const ok = core.cleanLevels([{ level: 1, name: "L1", targetKind: "none" }, { level: 2, name: " Engineers ", targetKind: "user", targetId: U }], { needNames: true });
    assert.equal(ok.ok, true);
    assert.equal(ok.levels[1].name, "Engineers");
    for (const bad of [
        [{ level: 1, name: "a" }],
        [{ level: 1, name: "a" }, { level: 3, name: "c" }],
        [{ level: 1, name: "a" }, { level: 1, name: "b" }],
        [{ level: 1, name: "" }, { level: 2, name: "b" }],
        [{ level: 1, name: "a" }, { level: 2, name: "b", targetKind: "user", targetId: "nope" }],
        [{ level: 1, name: "a" }, { level: 2, name: "b", targetKind: "alien" }],
        [1, 2, 3, 4].map((level) => ({ level, name: "x" })),
    ]) assert.equal(core.cleanLevels(bad, { needNames: true }).ok, false, JSON.stringify(bad));
    assert.equal(core.cleanLevels([], { needNames: true }).ok, true);
});

check("saved view filters keep only what is known", () => {
    const f = cleanViewFilters({ statuses: ["Open", "pending"], priorities: ["medium", "high"], assignee: "me", tags: ["VIP"], escalated: true, createdFrom: "2026-01-01", evil: "x" });
    assert.deepEqual(f, { statuses: ["open", "pending"], priorities: ["medium", "high"], assignee: "me", tags: ["vip"], createdFrom: "2026-01-01", escalated: true });
    assert.throws(() => cleanViewFilters({ statuses: ["nope"] }), /not a choice/);
    assert.throws(() => cleanViewFilters({ assignee: "bob" }), /assignee/);
    assert.throws(() => cleanViewFilters({ createdFrom: "yesterday" }), /date/);
    assert.throws(() => cleanViewFilters([]), /read/);
    assert.deepEqual(cleanViewFilters(null), {});
});

check("list filters accept several statuses and priorities, and refuse junk", () => {
    assert.equal(listFilterSql({ priorities: "medium,high" }).length, 1);
    assert.equal(listFilterSql({ statuses: "open,pending", escalated: "1", createdFrom: "2026-01-01", createdTo: "2026-02-01", tags: "a,b", clientId: U }).length, 6);
    assert.throws(() => listFilterSql({ statuses: "bogus" }), /statuses/);
    assert.throws(() => listFilterSql({ clientId: "x" }), /clientId/);
    assert.throws(() => listFilterSql({ createdFrom: "1; drop table" }), /date/);
    assert.throws(() => listFilterSql({ level: "9" }), /level/);
});

check("a person is checked the way the contact list checks one", () => {
    const p = cleanPerson({ name: "  Jo   Lee ", email: " Jo@Example.COM ", role: "billing" }, false);
    assert.equal(p.name, "Jo Lee");
    assert.equal(p.email, "jo@example.com");
    assert.equal(p.role, "billing");
    assert.throws(() => cleanPerson({ name: "" }, false), /name/);
    assert.throws(() => cleanPerson({ name: "a", email: "nope" }, false), /email/);
    assert.throws(() => cleanPerson({ name: "a", role: "king" }, false), /role/);
    assert.deepEqual(cleanPerson({ phone: "555" }, true), { phone: "555" });
});

check("the demo allows the new writes and the audit log classifies every new route", () => {
    for (const [m, u] of [["POST", "/api/tickets/1/escalate"], ["POST", "/api/tickets/1/deescalate"], ["POST", "/api/ticket-views"], ["PATCH", "/api/ticket-views/1"], ["DELETE", "/api/ticket-views/1"], ["PUT", "/api/ticket-escalation/settings"], ["PUT", "/api/ticket-escalation/customers/1"], ["POST", "/api/customers/1/people"], ["PATCH", "/api/customers/1/people/2"], ["DELETE", "/api/customers/1/people/2"]]) assert.equal(judge(m, u), "write-ok", `${m} ${u}`);
    for (const u of ["/api/ticket-views", "/api/ticket-escalation", "/api/ticket-escalation/settings", "/api/customers/1/people", "/api/tickets/1/escalations"]) assert.equal(judge("GET", u), "pass", u);
    for (const [m, r, action] of [["POST", "/api/tickets/:id/escalate", "ticket.escalate"], ["POST", "/api/tickets/:id/deescalate", "ticket.deescalate"], ["PUT", "/api/ticket-escalation/settings", "ticket_escalation.update"], ["POST", "/api/ticket-views", "ticket_view.create"], ["DELETE", "/api/ticket-views/:id", "ticket_view.delete"], ["POST", "/api/customers/:client/people", "customer.person.create"], ["PATCH", "/api/customers/:client/people/:person", "customer.person.update"], ["DELETE", "/api/customers/:client/people/:person", "customer.person.delete"]]) assert.equal(auditRuleFor(m, r).action, action, `${m} ${r}`);
});

check("the new permissions exist and the escalation email template is complete", () => {
    assert.ok(ALL_PERMISSIONS.includes("tickets.escalate") && ALL_PERMISSIONS.includes("tickets.deescalate"));
    const d = templateDef("ticket.escalated");
    assert.equal(d.purpose, "tickets");
    assert.deepEqual(checkWording(d, d.subject, d.body), { subject: d.subject, body: d.body });
    assert.match(renderText(d.body, sampleValues(d)), /escalated ticket #1042/);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
