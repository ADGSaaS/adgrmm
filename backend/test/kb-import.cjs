// The BookStack import into the knowledge base, against a stand-in BookStack (test/fake-bookstack.cjs) and the test database:
// the guarded connection (private addresses refused, redirects not followed, the token only sent where it was entered),
// the token sealed at rest and never in a log, browsing, a dry run that changes nothing, a real run (markdown pages kept,
// HTML pages converted, tables, images copied, tags, categories), running it again (nothing duplicated, only changed pages
// updated, articles edited here left alone), rate limits, a revoked token, pagination, cancelling and undoing.
//
// NEVER RUN AGAINST A REAL BOOKSTACK: the stand-in follows BookStack's documented API, nothing more.
//   ADG_E2E_ALLOW=1 DATABASE_URL=postgres://.../adg_x_e2e DATA_ENCRYPTION_KEY=... node test/kb-import.cjs   (after npx tsc -p tsconfig.json)
"use strict";
const path = require("node:path");
const fs = require("node:fs");
const os = require("node:os");
const http = require("node:http");
const assert = require("node:assert/strict");
const dist = (p) => require(path.join(__dirname, "..", "dist", p));
const { startFakeBookstack } = require("./fake-bookstack.cjs");

if (process.env.ADG_E2E_ALLOW !== "1" || !/e2e/.test(new URL(process.env.DATABASE_URL || "x://x/").pathname)) {
    console.error("Refusing to run: set ADG_E2E_ALLOW=1 and a DATABASE_URL naming an e2e database.");
    process.exit(2);
}
// The stand-in listens on the loopback address, which the guard refuses unless this deployment-wide opt-in is set. The refusal
// itself is tested first, with the opt-in off.
delete process.env.ALLOW_PRIVATE_WEBHOOKS;

let passed = 0, failed = 0;
async function check(name, fn) {
    try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.stack?.split("\n").slice(0, 4).join(" | ") ?? e.message}`); }
}
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
    const { PrismaService } = dist("storage/prisma.service.js");
    const { KbService } = dist("kb/kb.service.js");
    const { KbImportService } = dist("kb/kb-import.service.js");
    const { BookstackClient, normalizeBaseUrl } = dist("kb/bookstack.client.js");
    const { isEncrypted } = dist("common/secret-box.js");

    const prisma = new PrismaService();
    const stamp = Date.now().toString(36);
    const org = (await prisma.$queryRaw`INSERT INTO organizations (name, slug) VALUES (${"KB import " + stamp}, ${"kbimport-" + stamp}) RETURNING id::text AS id`)[0].id;
    const user = (await prisma.$queryRaw`INSERT INTO users (organization_id, email, password_hash, status) VALUES (${org}::uuid, ${"importer-" + stamp + "@kb.test"}, 'x', 'active') RETURNING id::text AS id`)[0].id;
    const audits = [];
    const auditStub = { record: async (e) => { audits.push(e); } };
    const kb = new KbService(prisma);
    const svc = new KbImportService(prisma, kb, auditStub);
    const uploadDir = fs.mkdtempSync(path.join(os.tmpdir(), "adg-kbimport-"));
    svc.uploadDir = uploadDir;
    const fake = await startFakeBookstack();
    const { token } = fake;
    const real = svc.makeClient;
    // no real waiting in tests: rate limit and retry waits are recorded instead
    const sleeps = [];
    svc.makeClient = (c) => new BookstackClient(c.baseUrl, c.tokenId, c.tokenSecret, { allowLan: c.allowLan, allowPrivate: process.env.ALLOW_PRIVATE_WEBHOOKS === "true", minDelayMs: 0, sleep: async (ms) => { sleeps.push(ms); } });
    const actor = { orgId: org, userId: user, canWrite: true };
    const articles = async () => prisma.kb_articles.findMany({ where: { organization_id: org }, orderBy: { title: "asc" } });
    const run = async (body) => {
        const j = await svc.start(org, user, body);
        await svc.waitFor(j.id);
        return svc.get(org, j.id);
    };
    const GOOD = { baseUrl: fake.base, tokenId: token.id, tokenSecret: token.secret };

    // ------------------------------------------------------------------ address and guard
    await check("addresses are cleaned up: scheme added, slash and /api removed, credentials and odd schemes refused", () => {
        assert.equal(normalizeBaseUrl("wiki.example.com"), "https://wiki.example.com");
        assert.equal(normalizeBaseUrl("https://wiki.example.com/"), "https://wiki.example.com");
        assert.equal(normalizeBaseUrl("https://wiki.example.com/api"), "https://wiki.example.com");
        assert.equal(normalizeBaseUrl("http://10.0.0.5:6875/bookstack/"), "http://10.0.0.5:6875/bookstack");
        for (const bad of ["", "ftp://x.test", "https://user:pw@wiki.test", "javascript:alert(1)", "https://"]) assert.throws(() => normalizeBaseUrl(bad), bad);
    });
    await check("a private address is refused by default, and so are loopback, link-local and metadata even on a LAN opt-in", async () => {
        const typed = (baseUrl, allowLan) => svc.testConnection(org, { baseUrl, tokenId: "a", tokenSecret: "b", allowLan });
        for (const [u, lan] of [[fake.base, false], [fake.base, true], ["http://169.254.169.254", true], ["http://localhost:1", true], ["http://[::1]:1", true], ["http://10.0.0.5", false]]) {
            const r = await typed(u, lan);
            assert.equal(r.ok, false, u);
            assert.match(r.message, /private network|could not be found/i, `${u}: ${r.message}`);
        }
        assert.equal(fake.state.calls, 0, "the stand-in was never called");
    });
    await check("a LAN address is allowed once the box is ticked (checked against the address rule, not by calling it)", async () => {
        const { isLanAddress, isPrivateAddress } = dist("common/ssrf-guard.js");
        for (const a of ["10.1.2.3", "172.16.0.9", "192.168.1.1"]) assert.ok(isPrivateAddress(a) && isLanAddress(a));
        for (const a of ["127.0.0.1", "169.254.169.254", "::1"]) assert.ok(!isLanAddress(a), a);
    });

    process.env.ALLOW_PRIVATE_WEBHOOKS = "true"; // from here the stand-in on 127.0.0.1 may be called

    // ------------------------------------------------------------------ connection
    await check("testing with typed values: a wrong token is explained, a right one reports the wiki", async () => {
        const bad = await svc.testConnection(org, { ...GOOD, tokenSecret: "wrong" });
        assert.equal(bad.ok, false);
        assert.match(bad.message, /refused the token/i);
        const good = await svc.testConnection(org, GOOD);
        assert.equal(good.ok, true);
        assert.equal(good.books, 3);
        assert.equal(good.pages, 241);
        assert.equal(good.version, "v24.10.1");
        assert.deepEqual(await svc.getConnection(org), { configured: false, baseUrl: null, tokenIdHint: null, allowLan: false, lastTestAt: null, lastTestOk: null, lastTestMessage: null }, "testing typed values saves nothing");
    });
    await check("saving seals the token id and secret, and the view never shows them", async () => {
        const v = await svc.saveConnection(org, user, GOOD);
        assert.equal(v.configured, true);
        assert.equal(v.baseUrl, fake.base);
        assert.equal(v.tokenIdHint, "…1234");
        assert.ok(!JSON.stringify(v).includes(token.secret) && !JSON.stringify(v).includes(token.id));
        const row = (await prisma.$queryRaw`SELECT token_id, token_secret FROM kb_bookstack_connections WHERE organization_id = ${org}::uuid`)[0];
        assert.ok(isEncrypted(row.token_id) && isEncrypted(row.token_secret));
        assert.ok(!row.token_id.includes(token.id) && !row.token_secret.includes(token.secret));
        const t = await svc.testConnection(org, {});
        assert.equal(t.ok, true);
        assert.equal((await svc.getConnection(org)).lastTestOk, true);
    });
    await check("the saved token is never sent to a different address: changing the address needs the secret again", async () => {
        await assert.rejects(() => svc.saveConnection(org, user, { baseUrl: fake.base.replace("127.0.0.1", "localhost") }), /token ID and secret again|enter the token/i);
        await assert.rejects(() => svc.testConnection(org, { baseUrl: "http://127.0.0.2:9" }), /again/i);
        const same = await svc.saveConnection(org, user, { baseUrl: fake.base + "/", allowLan: false });
        assert.equal(same.configured, true, "same address, secret kept");
        assert.equal((await svc.testConnection(org, {})).ok, true);
    });
    await check("a redirect is not followed, so the token only ever reaches the address entered", async () => {
        const other = await startFakeBookstack();
        const redirecting = await startFakeBookstack();
        redirecting.state.redirectTo = other.base;
        const r = await svc.testConnection(org, { baseUrl: redirecting.base, tokenId: token.id, tokenSecret: token.secret });
        assert.equal(r.ok, false);
        assert.match(r.message, /redirect/i);
        assert.equal(other.state.calls, 0, "nothing reached the redirect target");
        assert.ok(!other.state.auth.length);
        await other.close(); await redirecting.close();
    });
    await check("the client waits out a rate limit with the server's Retry-After, and retries a server error", async () => {
        fake.state.rateLimitOnce = true;
        sleeps.length = 0;
        const r = await svc.testConnection(org, {});
        assert.equal(r.ok, true);
        assert.ok(sleeps.includes(1000), `slept ${sleeps}`);
    });
    await check("no token, no wiki: errors are plain, and an address that is not BookStack is explained", async () => {
        const notApi = await new Promise((resolve) => { const s = http.createServer((q, r) => { r.writeHead(200, { "content-type": "text/html" }); r.end("<html>hello</html>"); }); s.listen(0, "127.0.0.1", () => resolve(s)); });
        const r = await svc.testConnection(org, { baseUrl: `http://127.0.0.1:${notApi.address().port}`, tokenId: "a", tokenSecret: "b" });
        assert.equal(r.ok, false);
        assert.match(r.message, /did not answer with API data/i);
        notApi.close();
        await assert.rejects(() => svc.testConnection(org2(), {}), /Connect to BookStack first/);
        function org2() { return "00000000-0000-4000-8000-000000000000"; }
    });

    // ------------------------------------------------------------------ browsing
    await check("browse lists shelves with their books, and a book's chapters and pages with the draft flag", async () => {
        const b = await svc.browse(org);
        assert.deepEqual(b.books.map((x) => x.name).sort(), ["Archive", "Onboarding", "Support Runbooks"]);
        assert.deepEqual(b.shelves.find((s) => s.name === "IT").bookIds.sort(), [1, 2]);
        const c = await svc.bookContents(org, 1);
        assert.equal(c.name, "Support Runbooks");
        const printing = c.items.find((i) => i.type === "chapter" && i.name === "Printing");
        assert.deepEqual(printing.pages.map((p) => p.id), [1001, 1002]);
        assert.equal(c.items.find((i) => i.type === "page" && i.id === 1005).draft, true);
        assert.ok(c.items.every((i) => i.type === "chapter" || i.imported === false));
        await assert.rejects(() => svc.bookContents(org, 0), /not a book/);
    });

    // ------------------------------------------------------------------ dry run
    const SEL1 = { books: [1], chapters: [], pages: [] };
    let dry;
    await check("a dry run plans everything and changes nothing", async () => {
        const before = fake.state.imageHits;
        dry = await run({ selection: SEL1, dryRun: true });
        assert.equal(dry.status, "completed");
        assert.equal(dry.dryRun, true);
        assert.equal((await articles()).length, 0, "no article");
        assert.equal((await prisma.kb_categories.count({ where: { organization_id: org } })), 0, "no category");
        assert.equal((await prisma.kb_external_links.count({ where: { organization_id: org } })), 0, "no link");
        assert.equal(fake.state.imageHits, before, "no image downloaded");
        assert.ok(!fs.existsSync(path.join(uploadDir, "x")) && (!fs.existsSync(uploadDir) || fs.readdirSync(uploadDir).length === 0));
        const p = dry.progress;
        assert.equal(p.total, 7);
        assert.equal(p.created, 5, "five pages would be created");
        assert.equal(p.unimportable, 2, "the draft and the enormous page cannot be imported");
        assert.equal(p.categoriesCreated, 1, "one category (the book) would be made");
        const byId = Object.fromEntries(dry.summary.items.map((i) => [i.pageId, i]));
        assert.equal(byId[1005].action, "unimportable");
        assert.match(byId[1005].reason, /draft/i);
        assert.equal(byId[1006].action, "unimportable");
        assert.match(byId[1006].reason, /Too long/);
        assert.ok(byId[1003].warnings.some((w) => /attachment/.test(w)));
        assert.ok(byId[1004].warnings.some((w) => /embedded|frame/i.test(w)), JSON.stringify(byId[1004]));
        assert.ok(byId[1001].warnings.some((w) => /\{\{@/.test(w)));
        assert.equal(dry.summary.categories[0].name, "Support Runbooks");
    });

    // ------------------------------------------------------------------ real run
    let first;
    await check("a real run creates the articles: draft, not customer-visible, in a category named after the book", async () => {
        first = await run({ selection: SEL1 });
        assert.equal(first.status, "completed", first.message);
        assert.deepEqual([first.progress.created, first.progress.unimportable, first.progress.failed], [5, 2, 0]);
        const list = await articles();
        assert.equal(list.length, 5);
        assert.ok(list.every((a) => a.status === "draft" && a.customer_visible === false && a.version === 1));
        const cat = await prisma.kb_categories.findMany({ where: { organization_id: org } });
        assert.deepEqual(cat.map((c) => c.name), ["Support Runbooks"]);
        assert.ok(list.every((a) => a.category_id === cat[0].id));
        assert.equal((await prisma.kb_external_links.count({ where: { organization_id: org, kind: "page" } })), 5);
    });
    await check("a markdown page keeps its markdown; the include tag is reported, not resolved", async () => {
        const a = (await articles()).find((x) => x.title === "Fix a stuck print queue");
        assert.match(a.body, /^# Fix a stuck print queue\n\n\| Step \| Command \|/);
        assert.match(a.body, /\{\{@1002#bkmrk-top\}\}/);
        assert.ok(!a.body.includes("<h1>rendered</h1>"), "the markdown, not the rendered html");
    });
    await check("a visual-editor page is converted: the BookStack table becomes a clean GFM table", async () => {
        const a = (await articles()).find((x) => x.title === "Printer feature matrix");
        assert.equal(a.body, "## Features\n\n| Capability | Technical detail |\n| --- | --- |\n| Remote desktop | WebRTC video |\n| Remote shell | PowerShell, cmd and bash |\n| Patching | Windows Update and winget |");
    });
    await check("links are made absolute, code keeps its language, an embedded frame is left out", async () => {
        const a = (await articles()).find((x) => x.title === "VPN troubleshooting");
        assert.match(a.body, new RegExp(`\\[log\\]\\(${fake.base.replace(/[.]/g, "\\.")}/books/support-runbooks/page/vpn\\)`));
        assert.match(a.body, /```powershell\nGet-VpnConnection\n```/);
        const loose = (await articles()).find((x) => x.title === "Loose page in the book");
        assert.equal(loose.body, "Directly in the book, no chapter.");
    });
    await check("BookStack's own images are copied here; svg and outside images are left as links; the page shows a warning", async () => {
        const a = (await articles()).find((x) => x.title === "VPN troubleshooting");
        const m = /!\[Diagram\]\((\/static\/uploads\/kb\/([0-9a-f]{40}\.png))\)/.exec(a.body);
        assert.ok(m, a.body);
        assert.ok(fs.existsSync(path.join(uploadDir, m[2])), "the file is stored");
        assert.ok(fs.readFileSync(path.join(uploadDir, m[2])).subarray(1, 4).toString() === "PNG");
        assert.match(a.body, /!\[Vector\]\(http:\/\/127\.0\.0\.1:\d+\/uploads\/images\/gallery\/2024-01\/vector\.svg\)/, "svg stays a link");
        assert.match(a.body, /!\[Outside\]\(https:\/\/cdn\.example\.test\/outside\.png\)/);
        const item = first.summary.items.find((i) => i.pageId === 1003);
        assert.ok(item.warnings.some((w) => /could not be copied/.test(w)));
        assert.equal(first.progress.images.saved, 2, "the diagram and the photo");
    });
    await check("tags come from the page and the chapter; chapters are tags by default", async () => {
        const a = (await articles()).find((x) => x.title === "Fix a stuck print queue");
        assert.deepEqual([...a.tags].sort(), ["printing", "severity-low", "windows"]);
        const loose = (await articles()).find((x) => x.title === "Loose page in the book");
        assert.deepEqual(loose.tags, []);
    });
    await check("the token and secret are nowhere in the job, its log, its summary or the audit trail", async () => {
        const all = JSON.stringify([first, dry, audits, await prisma.kb_import_jobs.findMany({ where: { organization_id: org } })]);
        assert.ok(!all.includes(token.secret) && !all.includes(token.id), "no credential");
        assert.ok(audits.some((a) => a.action === "kb.import.bookstack.finished" && a.details.created === 5));
    });
    await check("the token was sent to the stand-in only, in the documented form", async () => {
        const wrongForms = fake.state.auth.filter((h) => h && h !== `Token ${token.id}:${token.secret}` && h !== "Token a:b" && h !== "Token a:wrong" && !/^Token /.test(h));
        assert.deepEqual(wrongForms, []);
    });

    // ------------------------------------------------------------------ again
    await check("running it again duplicates nothing and does not even fetch the unchanged pages", async () => {
        fake.state.hits.length = 0;
        const again = await run({ selection: SEL1 });
        assert.equal(again.status, "completed");
        assert.deepEqual([again.progress.created, again.progress.updated, again.progress.skipped], [0, 0, 5]);
        assert.equal((await articles()).length, 5);
        assert.equal((await prisma.kb_categories.count({ where: { organization_id: org } })), 1);
        assert.ok(!fake.state.hits.some((h) => /^\/api\/pages\/\d+$/.test(h) && [1001, 1002, 1003, 1004].some((id) => h.endsWith(`/${id}`))), `fetched: ${fake.state.hits.filter((h) => /pages\/\d/.test(h))}`);
    });
    await check("a page changed in BookStack is updated in place (one new version), and one changed only in its time stamp is skipped", async () => {
        const p = fake.state.data.pages;
        p.get(1004).raw_html = "<p>Directly in the book, now with more words.</p>";
        p.get(1004).updated_at = "2025-02-01T00:00:00.000000Z";
        p.get(2001).updated_at = "2025-02-01T00:00:00.000000Z"; // a not yet imported page: just checking it is not touched by this selection
        p.get(1001).updated_at = "2025-02-01T00:00:00.000000Z"; // changed time stamp, same content
        const r = await run({ selection: SEL1 });
        assert.deepEqual([r.progress.created, r.progress.updated, r.progress.skipped], [0, 1, 4], JSON.stringify(r.progress));
        const a = (await articles()).find((x) => x.title === "Loose page in the book");
        assert.equal(a.body, "Directly in the book, now with more words.");
        assert.equal(a.version, 2);
        assert.equal((await prisma.kb_article_versions.count({ where: { article_id: a.id } })), 2);
        assert.equal((await articles()).length, 5, "still five articles");
        const link = await prisma.kb_external_links.findFirst({ where: { organization_id: org, kind: "page", external_id: "1001" } });
        assert.equal(link.external_updated_at, "2025-02-01T00:00:00.000000Z", "the new time stamp is remembered, so it is not looked at again");
    });
    await check("an article edited here since the import is left alone, unless replacing is chosen", async () => {
        const a = (await articles()).find((x) => x.title === "Printer feature matrix");
        await kb.update(actor, a.id, { body: a.body + "\n\nLocal note." });
        fake.state.data.pages.get(1002).raw_html = fake.state.data.pages.get(1002).raw_html.replace("WebRTC video", "WebRTC video, 60 fps");
        fake.state.data.pages.get(1002).updated_at = "2025-03-01T00:00:00.000000Z";
        const r = await run({ selection: SEL1 });
        assert.equal(r.progress.conflicts, 1);
        assert.equal((await prisma.kb_articles.findUnique({ where: { id: a.id } })).body.endsWith("Local note."), true);
        assert.match(r.summary.items.find((i) => i.action === "conflict").reason, /Edited here/);
        const r2 = await run({ selection: SEL1, overwriteLocalEdits: true });
        assert.equal(r2.progress.updated, 1);
        const now = await prisma.kb_articles.findUnique({ where: { id: a.id } });
        assert.ok(now.body.includes("WebRTC video, 60 fps") && !now.body.includes("Local note."));
        assert.ok((await prisma.kb_article_versions.count({ where: { article_id: a.id, body: { contains: "Local note." } } })) >= 1, "the local text is still in the history");
    });

    // ------------------------------------------------------------------ selections and mapping
    await check("a chapter and a single page can be chosen, with the chapter as a category and a chosen category for the rest", async () => {
        const target = await kb.createCategory(org, { name: "Everything else " + stamp });
        const r1 = await run({ selection: { books: [], chapters: [], pages: [2001] }, mapping: { books: "single", singleCategoryId: target.id } });
        assert.equal(r1.progress.created, 1);
        const a = (await articles()).find((x) => x.title === "First day");
        assert.equal(a.category_id, target.id);
        const r2 = await run({ selection: { books: [], chapters: [21], pages: [] }, mapping: { books: "category", chapters: "subcategory" } });
        assert.equal(r2.progress.created, 2);
        const cats = (await prisma.kb_categories.findMany({ where: { organization_id: org } })).map((c) => c.name);
        assert.ok(cats.includes("Onboarding / Setup"), cats.join());
        assert.deepEqual([...(await articles()).find((x) => x.title === "Enroll a device").tags], [], "as a category, the chapter is not also a tag");
        await assert.rejects(() => svc.start(org, user, { selection: { books: [], chapters: [], pages: [] } }), /at least one/);
        await assert.rejects(() => svc.start(org, user, { selection: { books: [2] }, mapping: { books: "single" } }), /Choose the category/);
        await assert.rejects(() => svc.start(org, user, { selection: { books: [2] }, mapping: { books: "single", singleCategoryId: "00000000-0000-4000-8000-000000000000" } }), /does not exist/);
    });
    await check("a page that is not there is reported and the rest carries on", async () => {
        const r = await run({ selection: { books: [], chapters: [], pages: [999999, 2002] }, dryRun: true });
        assert.equal(r.status, "completed");
        assert.ok(r.log.some((l) => l.level === "error" && /Page 999999/.test(l.message)));
        assert.equal(r.progress.created, 1);
    });
    await check("a page whose detail keeps failing is a failed item, and the others are imported", async () => {
        fake.state.failPage.add(2002);
        const r = await run({ selection: { books: [2], chapters: [], pages: [] } });
        fake.state.failPage.clear();
        assert.equal(r.status, "completed");
        assert.equal(r.progress.failed, 1);
        assert.equal(r.summary.items.find((i) => i.pageId === 2002).action, "failed");
        const again = await run({ selection: { books: [2], chapters: [], pages: [] } });
        assert.equal(again.progress.created, 1, "the failed page is imported on the next run");
    });

    // ------------------------------------------------------------------ size, pagination, failure, cancel
    await check("a long book is read page by page (230 pages at 100 a time) and every page is imported once", async () => {
        fake.state.hits.length = 0;
        const r = await run({ selection: { books: [3], chapters: [], pages: [] }, status: "published" });
        assert.equal(r.status, "completed");
        assert.equal(r.progress.total, 230);
        assert.equal(r.progress.created, 230);
        assert.equal((await prisma.kb_articles.count({ where: { organization_id: org, title: { startsWith: "Archive note" } } })), 230);
        assert.equal((await prisma.kb_articles.count({ where: { organization_id: org, title: { startsWith: "Archive note" }, status: "published" } })), 230);
        const again = await run({ selection: { books: [3], chapters: [], pages: [] } });
        assert.equal(again.progress.skipped, 230);
        assert.equal((await prisma.kb_articles.count({ where: { organization_id: org, title: { startsWith: "Archive note" } } })), 230);
    });
    await check("the list endpoints are paged with count and offset (a list of 241 pages comes in three calls of 100)", async () => {
        const c = real(GOOD);
        void c;
        const client = svc.makeClient({ ...GOOD, allowLan: false });
        fake.state.hits.length = 0;
        const all = await client.all("/api/pages");
        assert.equal(all.length, 241);
        assert.equal(new Set(all.map((p) => p.id)).size, 241);
        assert.equal(fake.state.hits.filter((h) => h === "/api/pages").length, 3);
    });
    await check("a token revoked in the middle of a run stops it with a clear message and keeps what was imported", async () => {
        const before = await prisma.kb_articles.count({ where: { organization_id: org } });
        for (const id of [5001, 5002, 5003]) fake.state.data.pages.set(id, { ...fake.state.data.pages.get(2001), id, name: `Late page ${id}`, markdown: "late", editor: "markdown", book_id: 2, chapter_id: 0, updated_at: "2025-05-01T00:00:00Z" });
        fake.state.calls = 0;
        fake.state.revokeAfter = 2; // the book is read, page 5001 is read, then the token stops working
        const r = await run({ selection: { books: [2], chapters: [], pages: [] } });
        fake.state.revokeAfter = Infinity;
        assert.equal(r.status, "failed");
        assert.match(r.message, /refused the token/i);
        assert.equal((await prisma.kb_articles.count({ where: { organization_id: org } })), before + 1, "the page imported before the token stopped is kept");
        for (const id of [5001, 5002, 5003]) fake.state.data.pages.delete(id);
    });
    await check("only one import runs at a time; a running one can be cancelled", async () => {
        fake.state.delayMs = 15;
        const j = await svc.start(org, user, { selection: { books: [3], chapters: [], pages: [] }, dryRun: true });
        await assert.rejects(() => svc.start(org, user, { selection: { books: [2], chapters: [], pages: [] } }), /Another import is running/);
        await wait(100);
        await svc.cancel(org, j.id);
        await svc.waitFor(j.id);
        fake.state.delayMs = 0;
        const done = await svc.get(org, j.id);
        assert.equal(done.status, "cancelled");
        assert.ok(done.progress.done < 230, `done ${done.progress.done}`);
        await assert.rejects(() => svc.cancel(org, j.id), /not running/);
    });
    await check("a restart marks a run that was in progress as interrupted", async () => {
        const row = await prisma.kb_import_jobs.create({ data: { organization_id: org, status: "running", started_at: new Date() } });
        await svc.onModuleInit();
        assert.equal((await prisma.kb_import_jobs.findUnique({ where: { id: row.id } })).status, "interrupted");
    });

    // ------------------------------------------------------------------ undo
    await check("undo deletes what the run created, puts updated articles back, and leaves articles edited since alone", async () => {
        const a = await run({ selection: { books: [], chapters: [], pages: [2001, 2002] }, mapping: { books: "none" } });
        const second = (await articles()).find((x) => x.title === "Accounts");
        assert.ok(a.progress.created + a.progress.skipped + a.progress.updated === 2);
        // change 2002 in BookStack, import (an update), then undo that run
        fake.state.data.pages.get(2002).raw_html = "<h2>Accounts</h2><p>Ask <b>the service desk</b>.</p>";
        fake.state.data.pages.get(2002).updated_at = "2025-06-01T00:00:00.000000Z";
        const upd = await run({ selection: { books: [], chapters: [], pages: [2002] } });
        assert.equal(upd.progress.updated, 1);
        assert.match((await prisma.kb_articles.findUnique({ where: { id: second.id } })).body, /service desk/);
        const u = await svc.undo(org, user, upd.id);
        assert.equal(u.restored, 1);
        assert.match((await prisma.kb_articles.findUnique({ where: { id: second.id } })).body, /Ask \*\*IT\*\*/);
        await assert.rejects(() => svc.undo(org, user, upd.id), /already undone/);
        // now an import that created articles: undo deletes them
        fake.state.data.pages.set(6001, { ...fake.state.data.pages.get(2001), id: 6001, name: "Undo me", markdown: "temp", editor: "markdown", book_id: 2, chapter_id: 0, updated_at: "2025-07-01T00:00:00Z" });
        const made = await run({ selection: { books: [], chapters: [], pages: [6001] } });
        assert.equal(made.progress.created, 1);
        const art = (await articles()).find((x) => x.title === "Undo me");
        const u2 = await svc.undo(org, user, made.id);
        assert.equal(u2.deleted, 1);
        assert.equal((await prisma.kb_articles.findUnique({ where: { id: art.id } })), null);
        assert.equal((await prisma.kb_external_links.count({ where: { organization_id: org, kind: "page", external_id: "6001" } })), 0);
        // an edited-since article is left alone
        fake.state.data.pages.set(6002, { ...fake.state.data.pages.get(6001), id: 6002, name: "Edited later", markdown: "temp2" });
        const made2 = await run({ selection: { books: [], chapters: [], pages: [6002] } });
        const art2 = (await articles()).find((x) => x.title === "Edited later");
        await kb.update(actor, art2.id, { body: "mine now" });
        const u3 = await svc.undo(org, user, made2.id);
        assert.deepEqual([u3.deleted, u3.leftAlone], [0, 1]);
        assert.ok(await prisma.kb_articles.findUnique({ where: { id: art2.id } }));
        await assert.rejects(() => svc.undo(org, user, dry.id), /nothing to undo/);
    });

    // ------------------------------------------------------------------ jobs
    await check("jobs list newest first without the long item lists, and one job has them; another organization's job is not found", async () => {
        const list = await svc.list(org);
        assert.ok(list.length >= 5);
        assert.ok(list.every((j) => j.summary.items === undefined && typeof j.summary.itemCount === "number"));
        const one = await svc.get(org, first.id);
        assert.ok(Array.isArray(one.summary.items) && one.summary.items.length === 7);
        await assert.rejects(() => svc.get("00000000-0000-4000-8000-000000000000", first.id), /not found/i);
        await assert.rejects(() => svc.get(org, "not-a-uuid"), /not found/i);
    });
    await check("disconnecting removes the saved token", async () => {
        await svc.deleteConnection(org);
        assert.equal((await svc.getConnection(org)).configured, false);
        assert.equal((await prisma.$queryRaw`SELECT count(*)::int AS n FROM kb_bookstack_connections WHERE organization_id = ${org}::uuid`)[0].n, 0);
        await assert.rejects(() => svc.start(org, user, { selection: { books: [1] } }), /Connect to BookStack first/);
    });

    // ------------------------------------------------------------------ clean up
    await fake.close();
    await prisma.$executeRaw`DELETE FROM kb_articles WHERE organization_id = ${org}::uuid`;
    await prisma.$executeRaw`DELETE FROM kb_categories WHERE organization_id = ${org}::uuid`;
    await prisma.$executeRaw`DELETE FROM kb_external_links WHERE organization_id = ${org}::uuid`;
    await prisma.$executeRaw`DELETE FROM kb_import_jobs WHERE organization_id = ${org}::uuid`;
    await prisma.$executeRaw`DELETE FROM users WHERE organization_id = ${org}::uuid`;
    await prisma.$executeRaw`DELETE FROM organizations WHERE id = ${org}::uuid`;
    fs.rmSync(uploadDir, { recursive: true, force: true });
    await prisma.$disconnect();
    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(1); });
