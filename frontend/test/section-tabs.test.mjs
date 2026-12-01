// The helpers behind the category tabs on settings pages. Run with `node test/section-tabs.test.mjs`
// (Node 22.18 or newer, which loads the .ts module directly).
import assert from "node:assert/strict";
import { SECTION_PARAM, nextSectionByKey, pickSection, sectionStorageKey, withSection } from "../lib/section-tabs.ts";

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

const keys = ["servers", "sending", "templates", "testing"];

check("the link wins over the remembered tab", () => assert.equal(pickSection(keys, "sending", "testing"), "sending"));
check("the remembered tab is used when the link has none", () => assert.equal(pickSection(keys, null, "testing"), "testing"));
check("the first tab is the default", () => assert.equal(pickSection(keys, undefined, undefined), "servers"));
check("an unknown tab in the link falls back to the remembered one", () => assert.equal(pickSection(keys, "nope", "templates"), "templates"));
check("an unknown tab everywhere falls back to the first", () => assert.equal(pickSection(keys, "nope", "gone"), "servers"));
check("a tab name left over from another page is ignored", () => assert.equal(pickSection(["general", "advanced"], "updates", null), "general"));
check("no tabs gives an empty name", () => assert.equal(pickSection([], "a", "b"), ""));

check("withSection adds the parameter and keeps the tab parameter", () => assert.equal(withSection("/administration?tab=smtp", "sending"), "/administration?tab=smtp&section=sending"));
check("withSection replaces an existing value", () => assert.equal(withSection("/administration?tab=smtp&section=servers", "testing"), "/administration?tab=smtp&section=testing"));
check("withSection removes the parameter for an empty key", () => assert.equal(withSection("/administration?tab=smtp&section=servers", null), "/administration?tab=smtp"));
check("withSection keeps other parameters and the hash", () => assert.equal(withSection("/x?a=1#top", "b"), "/x?a=1&section=b#top"));
check("the parameter is called section", () => assert.equal(SECTION_PARAM, "section"));
check("storage keys are per page", () => assert.notEqual(sectionStorageKey("admin.smtp"), sectionStorageKey("admin.mailbox")));

check("arrow keys move and wrap", () => {
    assert.equal(nextSectionByKey(keys, "servers", "ArrowRight"), "sending");
    assert.equal(nextSectionByKey(keys, "testing", "ArrowRight"), "servers");
    assert.equal(nextSectionByKey(keys, "servers", "ArrowLeft"), "testing");
});
check("Home and End jump to the ends", () => {
    assert.equal(nextSectionByKey(keys, "sending", "Home"), "servers");
    assert.equal(nextSectionByKey(keys, "sending", "End"), "testing");
});
check("other keys do nothing", () => assert.equal(nextSectionByKey(keys, "sending", "a"), null));

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
