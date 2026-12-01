// The rules of teams (user groups as assignment targets) and ticket tags that need no database or server: assignment rules, the
// team filters, tag normalisation, saved view and list filter validation, the template and event, and the demo's and the audit log's
// classification of the new routes. Run after a build: node test/groupstags-core.cjs
"use strict";
const path = require("node:path");
const assert = require("node:assert/strict");
const D = (p) => require(path.join(__dirname, "..", process.env.DIST || "dist", p));
const core = D("tickets/ticket-groups.core.js");
const { cleanViewFilters } = D("tickets/ticket-views.service.js");
const { listFilterSql } = D("tickets/ticket-list-filters.js");
const { buildExtras } = D("service-desk/ticket-filters.js");
const { judge } = D("demo-mode/demo-mode.rules.js");
const { auditRuleFor } = D("audit/audit-routes.js");
const { TICKET_EVENT_INFO, checkRuleInput, resolveRule } = D("templates/ticket-mail-core.js");
const { templateDef, checkWording, sampleValues, renderText, TICKET_EMAIL_KEYS } = D("templates/email-template-registry.js");
const { validateRule } = D("workflows/workflows.core.js");

let passed = 0, failed = 0;
const check = (name, fn) => { try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); } };
const U = "11111111-1111-4111-8111-111111111111";
const G = "22222222-2222-4222-8222-222222222222";
const sqlText = (parts) => parts.map((p) => p.sql ?? String(p)).join(" AND ");

check("a person and a team are separate: an edit changes only what it names", () => {
    const cur = { assigneeUserId: null, assignedGroupId: G };
    // Picking a ticket up keeps the team.
    assert.deepEqual(core.applyAssign(cur, { assigneeUserId: U }), { assigneeUserId: U, assignedGroupId: G });
    // Handing it to a team leaves the person as it is unless the edit says otherwise.
    assert.deepEqual(core.applyAssign({ assigneeUserId: U, assignedGroupId: null }, { assignedGroupId: G }), { assigneeUserId: U, assignedGroupId: G });
    assert.deepEqual(core.applyAssign({ assigneeUserId: U, assignedGroupId: G }, { assignedGroupId: G, assigneeUserId: null }), { assigneeUserId: null, assignedGroupId: G });
    // Clearing both is two explicit nulls.
    assert.deepEqual(core.applyAssign({ assigneeUserId: U, assignedGroupId: G }, { assigneeUserId: null, assignedGroupId: null }), { assigneeUserId: null, assignedGroupId: null });
    // Nothing mentioned: nothing changes.
    assert.deepEqual(core.applyAssign(cur, {}), cur);
});

check("a team with no person is shown as the team name and (unassigned)", () => {
    assert.equal(core.assigneeLabel("Sam Rivera", "IT Support"), "Sam Rivera");
    assert.equal(core.assigneeLabel(null, "IT Support"), "IT Support (unassigned)");
    assert.equal(core.assigneeLabel(null, null), "Unassigned");
});

check("the group filter understands mine, none and a group id, and refuses the rest", () => {
    assert.equal(core.parseGroupFilter(undefined), null);
    assert.equal(core.parseGroupFilter(""), null);
    assert.deepEqual(core.parseGroupFilter("mine"), { kind: "mine" });
    assert.deepEqual(core.parseGroupFilter("none"), { kind: "none" });
    assert.deepEqual(core.parseGroupFilter(G), { kind: "group", id: G });
    assert.throws(() => core.parseGroupFilter("banana"), /group must be/);
    assert.throws(() => core.parseGroupFilter("1 OR 1=1"), /group must be/);
});

check("team filters are bound parameters, and My tickets includes the team's waiting tickets only on request", () => {
    const mine = core.teamFilterSql({ group: "mine", userId: U, includeGroups: false });
    assert.equal(mine.assigneeHandled, false);
    assert.match(sqlText(mine.sql), /assigned_group_id IN/);
    assert.ok(!sqlText(mine.sql).includes(U), "ids are parameters, not text");
    const noUser = core.teamFilterSql({ group: "mine", userId: null, includeGroups: false });
    assert.match(sqlText(noUser.sql), /FALSE/);
    const plain = core.teamFilterSql({ assignee: "me", userId: U, includeGroups: false });
    assert.equal(plain.sql.length, 0);
    assert.equal(plain.assigneeHandled, false);
    const opted = core.teamFilterSql({ assignee: "me", userId: U, includeGroups: true });
    assert.equal(opted.assigneeHandled, true);
    assert.match(sqlText(opted.sql), /assignee_user_id IS NULL AND t.assigned_group_id IN/);
    // Unassigned within a group is the group filter plus the Unassigned tab: two conditions, both applied.
    const extras = buildExtras({ group: G, assignee: "unassigned" }, { userId: U, allowed: null });
    assert.equal(extras.sql.length, 2);
    assert.match(sqlText(extras.sql), /assigned_group_id = /);
    assert.match(sqlText(extras.sql), /assignee_user_id IS NULL/);
    // My tickets with the choice made replaces the plain assignee test instead of adding to it.
    const withPref = buildExtras({ assignee: "me" }, { userId: U, allowed: null, includeGroups: true });
    assert.equal(withPref.sql.length, 1);
    assert.match(sqlText(withPref.sql), /assignee_user_id = .* OR/);
    // A person limited to some customers also sees what is handed to their team.
    const scoped = buildExtras({}, { userId: U, allowed: [G] });
    assert.match(sqlText(scoped.sql), /user_group_members/);
});

check("how a team is told: off, in-app or email, from the two switches", () => {
    assert.equal(core.groupNotifyMode(false, false), "off");
    assert.equal(core.groupNotifyMode(false, true), "in_app");
    assert.equal(core.groupNotifyMode(true, false), "email");
    assert.equal(core.groupNotifyMode(true, true), "email");
    for (const m of ["off", "in_app", "email"]) assert.equal(core.cleanNotifyMode(m), m);
    assert.throws(() => core.cleanNotifyMode("sms"), /mode must be/);
    assert.throws(() => core.cleanNotifyMode(undefined), /mode must be/);
});

check("a team colour and description are checked", () => {
    assert.equal(core.cleanColor("#1A73E8"), "#1a73e8");
    assert.equal(core.cleanColor(""), null);
    assert.equal(core.cleanColor(null), null);
    for (const bad of ["red", "#12345", "#12345g", "1a73e8", "#1a73e8; x"]) assert.throws(() => core.cleanColor(bad), /colour/, bad);
    assert.equal(core.cleanDescription("  First line  "), "First line");
    assert.equal(core.cleanDescription("   "), null);
    assert.throws(() => core.cleanDescription("x".repeat(201)), /200/);
});

check("tags are trimmed, single-spaced and lower case; commas, markup and empties are refused", () => {
    assert.equal(core.normalizeTag("  VIP  Client "), "vip client");
    assert.equal(core.normalizeTag("Wi-Fi"), "wi-fi");
    assert.equal(core.normalizeTag("Ünïcode Tag"), "ünïcode tag");
    assert.equal(core.normalizeTag("a/b: c+d #1 & e"), "a/b: c+d #1 & e");
    for (const bad of ["", "   ", "a,b", "<b>x</b>", "-leading", "x".repeat(41)]) assert.throws(() => core.normalizeTag(bad), undefined, JSON.stringify(bad));
    assert.deepEqual(core.normalizeTagList([" A ", "a", "", "B"]), ["a", "b"]);
    assert.throws(() => core.normalizeTagList("a"), /list/);
    assert.throws(() => core.normalizeTagList(Array.from({ length: 21 }, (_, i) => `t${i}`)), /20 tags/);
    assert.equal(core.normalizeTagList(Array.from({ length: 20 }, (_, i) => `t${i}`)).length, 20);
});

check("tags already on a ticket are kept as stored; new ones are validated; the result is capped", () => {
    // An old row from an import: mixed case, longer than a new tag may be.
    const old = ["VIP", "Imported Legacy Tag With A Rather Long Name Over Forty"];
    assert.deepEqual(core.resolveTags(old, ["vip", "imported legacy tag with a rather long name over forty", "New"]), ["VIP", "Imported Legacy Tag With A Rather Long Name Over Forty", "new"]);
    assert.deepEqual(core.resolveTags(old, ["vip"]), ["VIP"]);
    assert.deepEqual(core.resolveTags(old, []), []);
    assert.deepEqual(core.resolveTags(old, undefined), old, "not sent: unchanged");
    assert.throws(() => core.resolveTags([], ["x".repeat(41)]), /40/);
    assert.throws(() => core.resolveTags([], ["a,b"]), /comma/);
    const d = core.diffTags(old, ["vip", "new"]);
    assert.deepEqual(d, { add: ["new"], remove: ["Imported Legacy Tag With A Rather Long Name Over Forty"] });
    assert.deepEqual(core.diffTags(["VIP"], ["vip"]), { add: [], remove: [] });
    assert.deepEqual(core.sortTags(["b", "VIP", "a", "Z"]), ["a", "b", "VIP", "Z"]);
});

check("the tag filter: several tags, any or all, case blind, as parameters", () => {
    const any = listFilterSql({ tags: "VIP, Printer" });
    assert.equal(any.length, 1);
    assert.match(any[0].sql, /EXISTS/);
    assert.deepEqual(any[0].values.flat(), ["vip", "printer"]);
    const all = listFilterSql({ tags: "vip,printer,vip", tagMatch: "all" });
    assert.match(all[0].sql, /count\(DISTINCT lower/);
    assert.deepEqual(all[0].values.slice(-1), [2], "repeats do not raise the count that has to match");
    assert.throws(() => listFilterSql({ tags: "vip", tagMatch: "most" }), /tagMatch/);
    assert.equal(listFilterSql({ tagMatch: "all" }).length, 0, "no tags, nothing to match");
});

check("saved views keep the team and the tag match", () => {
    assert.deepEqual(cleanViewFilters({ group: "mine", assignee: "unassigned" }), { assignee: "unassigned", group: "mine" });
    assert.deepEqual(cleanViewFilters({ group: G, tags: ["VIP", "printer"], tagMatch: "all" }), { tags: ["vip", "printer"], group: G, tagMatch: "all" });
    assert.deepEqual(cleanViewFilters({ tagMatch: "any" }), {}, "the default is not stored");
    assert.throws(() => cleanViewFilters({ group: "everyone" }), /team/);
    assert.throws(() => cleanViewFilters({ tagMatch: "most" }), /tagMatch/);
});

check("the new ticket email is registered, listed for the settings page, and its words are valid", () => {
    assert.ok(TICKET_EMAIL_KEYS.includes("ticket_group_assigned"));
    const def = templateDef("ticket_group_assigned");
    assert.equal(def.area, "tickets");
    assert.match(def.recipient, /team/i);
    assert.deepEqual(checkWording(def, def.subject, def.body), { subject: def.subject, body: def.body });
    const vals = sampleValues(def);
    assert.match(renderText(def.subject, vals), /waiting for Design Technology/);
    assert.match(renderText(def.body, vals), /Ticket #1042 was assigned to your team, Design Technology/);
    const ev = TICKET_EVENT_INFO.find((e) => e.event === "group_assigned");
    assert.ok(ev, "an event in Administration > Ticket emails");
    assert.equal(ev.defaults.enabled, false, "off until chosen");
    assert.equal(ev.defaults.toAssignee, true);
    assert.equal(ev.defaults.templateKey, "ticket_group_assigned");
    assert.equal(ev.requesterAllowed, false);
    assert.throws(() => checkRuleInput("group_assigned", { enabled: true, toRequester: true, toAssignee: false }), /requester/);
    assert.equal(checkRuleInput("group_assigned", { enabled: true, toAssignee: true, templateKey: "ticket_group_assigned" }).enabled, true);
    assert.equal(resolveRule("group_assigned", [], null).source, "default");
});

check("a workflow can hand a ticket to a team", () => {
    const base = { name: "Route", trigger: "ticket.created", enabled: false, conditions: [], cooldownMinutes: 0 };
    const t = validateRule({ ...base, actions: [{ type: "assign", groupId: G }] });
    assert.deepEqual(t.errors, []);
    assert.deepEqual(t.rule.actions, [{ type: "assign", groupId: G }]);
    const both = validateRule({ ...base, actions: [{ type: "assign", userId: U, groupId: G }] });
    assert.deepEqual(both.rule.actions, [{ type: "assign", userId: U, groupId: G }]);
    assert.deepEqual(validateRule({ ...base, actions: [{ type: "assign", userId: U }] }).rule.actions, [{ type: "assign", userId: U }], "people still work");
    assert.ok(validateRule({ ...base, actions: [{ type: "assign" }] }).errors.length > 0, "neither is an error");
    assert.ok(validateRule({ ...base, actions: [{ type: "assign", groupId: "not-a-uuid" }] }).errors.length > 0);
});

check("the demo allows the new writes and the audit log classifies every new route", () => {
    for (const [m, u] of [["PUT", "/api/tickets/1/tags"], ["PUT", "/api/ticket-prefs"], ["POST", "/api/ticket-tags"], ["POST", "/api/ticket-tags/merge"], ["POST", "/api/ticket-tags/rename"], ["POST", "/api/ticket-tags/delete"]]) assert.equal(judge(m, u), "write-ok", `${m} ${u}`);
    // The notification setting is an administration page: not writable in the public demo.
    assert.equal(judge("PUT", "/api/admin/ticket-group-settings"), "refuse");
    for (const u of ["/api/ticket-groups", "/api/ticket-tags", "/api/ticket-tags?q=a", "/api/ticket-prefs", "/api/admin/ticket-group-settings"]) assert.equal(judge("GET", u), "pass", u);
    for (const [m, r, action] of [["PUT", "/api/tickets/:id/tags", "ticket.tags"], ["PUT", "/api/ticket-prefs", "ticket_prefs.update"], ["PUT", "/api/admin/ticket-group-settings", "ticket_group_settings.update"], ["POST", "/api/ticket-tags", "ticket_tag.save"], ["POST", "/api/ticket-tags/merge", "ticket_tag.merge"], ["POST", "/api/ticket-tags/rename", "ticket_tag.rename"], ["POST", "/api/ticket-tags/delete", "ticket_tag.delete"]]) {
        const rule = auditRuleFor(m, r);
        assert.equal(rule.action, action, `${m} ${r}`);
        assert.ok(!rule.skip, `${m} ${r} is audited`);
    }
    // Teams and tags ride on the existing ticket update, so its audit entry names them.
    assert.ok(auditRuleFor("PATCH", "/api/tickets/:id").fields.includes("assignedGroupId"));
    assert.ok(auditRuleFor("PATCH", "/api/tickets/:id").fields.includes("tags"));
    assert.ok(auditRuleFor("POST", "/api/admin/groups").fields.includes("color"));
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
