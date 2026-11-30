// Support mailbox: Microsoft Graph with application permissions (shared mailboxes) and threaded ticket emails.
// Microsoft is replaced by test/fake-graph.cjs, a stand-in that follows the documented behaviour. NOTHING HERE WAS RUN AGAINST REAL MICROSOFT.
// Usage, from backend/ after building: ADG_E2E_ALLOW=1 DATABASE_URL=postgres://.../adg_e2e node test/support-mailbox-graph.cjs
"use strict";
const path = require("node:path");
const assert = require("node:assert/strict");
const dist = (p) => require(path.join(__dirname, "..", "dist", p));

process.env.ADG_E2E_ALLOW = process.env.ADG_E2E_ALLOW || "1";
process.env.JWT_SECRET ||= "e2e-only-not-a-real-secret-e2e-only-not-a-real-secret";
process.env.DATA_ENCRYPTION_KEY ||= "e2e-only-data-key";

const threading = dist("support-mailbox/threading.js");
const mimeLib = dist("support-mailbox/mime.js");
const ms = dist("support-mailbox/microsoft.js");
const graphLib = dist("support-mailbox/graph.js");
const rules = dist("support-mailbox/mail-rules.js");

let passed = 0, failed = 0;
async function check(name, fn) {
    try { await fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

const CLIENT = "11111111-2222-3333-4444-555555555555";
const TENANT = "contoso.test";
const SECRET = "very-secret-client-value-9f3a";
const SHARED = "shared@msp.test";

let counter = 0;
const rawMail = ({ from, to = SHARED, cc = [], subject = "Printer is down", body = "It will not print.", id, inReplyTo, references = [], extra = [], parts } = {}) => {
    const mid = id ?? `m${++counter}-${Math.random().toString(36).slice(2, 8)}@customer.test`;
    const head = [
        `From: ${from}`, `To: ${to}`, ...(cc.length ? [`Cc: ${cc.join(", ")}`] : []), `Subject: ${subject}`,
        `Date: Tue, 24 Nov 2026 10:00:00 +0000`, `Message-ID: <${mid}>`,
        ...(inReplyTo ? [`In-Reply-To: <${inReplyTo}>`] : []),
        ...(references.length ? [`References: ${references.map((r) => `<${r}>`).join(" ")}`] : []),
        ...extra, `MIME-Version: 1.0`,
    ];
    if (parts) return { id: mid, raw: Buffer.from([...head, `Content-Type: multipart/related; boundary="b1"`, ``, ...parts, `--b1--`, ``].join("\r\n")) };
    return { id: mid, raw: Buffer.from([...head, `Content-Type: text/plain; charset=utf-8`, ``, body].join("\r\n")) };
};

// Raw MIME headers of a sent message, unfolded.
const headersOf = (raw) => {
    const head = raw.split(/\r?\n\r?\n/)[0].replace(/\r?\n[ \t]+/g, " ");
    const out = {};
    for (const line of head.split(/\r?\n/)) { const i = line.indexOf(":"); if (i > 0) out[line.slice(0, i).toLowerCase()] = line.slice(i + 1).trim(); }
    return out;
};

(async () => {
    // ---- Rules without a database ----
    await check("threading: the thread root is the first message, In-Reply-To the newest, References oldest first", () => {
        const t = (id, min) => ({ messageId: id, at: new Date(2026, 10, 24, 10, min) });
        assert.deepEqual(threading.threadHeaders([]), { references: [] });
        assert.deepEqual(threading.threadHeaders([t("a@x", 0)]), { inReplyTo: "a@x", references: ["a@x"] });
        const h = threading.threadHeaders([t("c@x", 20), t("a@x", 0), t("b@x", 10), { messageId: null, at: new Date() }]);
        assert.equal(h.inReplyTo, "c@x");
        assert.deepEqual(h.references, ["a@x", "b@x", "c@x"]);
        const many = Array.from({ length: 30 }, (_, i) => t(`m${i}@x`, i));
        const long = threading.threadHeaders(many, 9);
        assert.equal(long.references[0], "m0@x");
        assert.equal(long.references.length, 10);
        assert.equal(long.inReplyTo, "m29@x");
    });
    await check("threading: the copy list has no duplicates, never the recipient or the mailbox", () => {
        const l = threading.copyList({ to: "Pat@c.test", mailbox: "support@msp.test", candidates: ["pat@c.test", "A@c.test", "a@c.test", "support@msp.test", "not an address", "", "b@c.test"] });
        assert.deepEqual(l, ["a@c.test", "b@c.test"]);
        assert.equal(threading.copyList({ to: "p@c.test", mailbox: "s@m.test", candidates: Array.from({ length: 50 }, (_, i) => `x${i}@c.test`) }).length, 20);
        assert.equal(threading.messageIdDomain("Support <s@MSP.test>"), "msp.test");
        assert.equal(threading.messageIdDomain("nonsense"), "adg-rmm.invalid");
        assert.match(threading.newMessageId("msp.test", 12, "abc"), /^adg\.t12\.abc@msp\.test$/);
    });
    await check("the MIME carries Message-ID, In-Reply-To and References, and the subject stays in the existing style", async () => {
        const raw = (await mimeLib.buildMime({ from: SHARED, to: "pat@c.test", cc: ["a@c.test"], subject: rules.replySubject(7, "Printer"), text: "Hello", messageId: "id2@msp.test", inReplyTo: "id1@c.test", references: ["id0@c.test", "id1@c.test"] })).toString();
        const h = headersOf(raw);
        assert.equal(h["message-id"], "<id2@msp.test>");
        assert.equal(h["in-reply-to"], "<id1@c.test>");
        assert.equal(h["references"], "<id0@c.test> <id1@c.test>");
        assert.equal(h.subject, "Re: Printer [#7]");
        assert.equal(h.cc, "a@c.test");
        assert.equal(Buffer.from(mimeLib.mimeBase64(Buffer.from("x")), "base64").toString(), "x");
    });
    await check("Microsoft's sign-in errors are explained", () => {
        const e = (m, c = "x") => new ms.MicrosoftAuthError(m, c);
        assert.match(ms.explainAuthError(e("AADSTS7000215: Invalid client secret", "invalid_client")), /client secret/i);
        assert.match(ms.explainAuthError(e("AADSTS7000222: expired")), /expired/);
        assert.match(ms.explainAuthError(e("AADSTS700016: not found")), /application \(client\) ID/);
        assert.match(ms.explainAuthError(e("AADSTS90002: Tenant not found")), /tenant/);
        assert.match(ms.explainAuthError(e("AADSTS65001: consent")), /admin consent/i);
    });
    await check("Graph errors are explained, with the retry time for throttling", () => {
        const g = (status, code, ra) => new graphLib.GraphError("m", status, code, ra);
        assert.match(graphLib.explainGraphError(g(429, "TooManyRequests", 30), SHARED), /limiting.*30 seconds/);
        assert.match(graphLib.explainGraphError(g(403, "ErrorAccessDenied"), SHARED), /admin consent|policy/i);
        assert.match(graphLib.explainGraphError(g(404, "ErrorInvalidUser"), SHARED), /was not found/);
        assert.match(graphLib.explainGraphError(g(401, "InvalidAuthenticationToken"), SHARED), /token/);
    });

    // ---- The service, with the fake Microsoft ----
    const fake = await require("./fake-graph.cjs").start();
    process.env.SUPPORT_MAILBOX_LOGIN_BASE_URL = fake.loginUrl;
    process.env.SUPPORT_MAILBOX_GRAPH_BASE_URL = fake.url;
    fake.addApp(CLIENT, { tenant: TENANT, secret: SECRET, scope: [SHARED] });
    fake.addMailbox(SHARED);
    fake.addMailbox("someone.else@msp.test");

    const { PrismaService } = dist("storage/prisma.service.js");
    const { SupportMailboxService } = dist("support-mailbox/support-mailbox.service.js");
    const { SmtpService } = dist("smtp/smtp.service.js");
    const prisma = new PrismaService();
    const sentSmtp = [];
    const smtpSettings = { imap_host: "", imap_username: "", imap_password: null, smtp_from_address: "" };
    const smtpRepo = { getAllRaw: async () => ({ tickets: { ...smtpSettings, imap_port: 993, imap_use_ssl: true } }) };
    const smtp = { sendPlain: async (purpose, to, subject, text, html, thread) => { sentSmtp.push({ purpose, to, subject, text, html, thread }); return { ok: true, result: "Sent" }; } };
    const svc = new SupportMailboxService(prisma, smtpRepo, smtp, { emitTicket: async () => {} });
    graphLib.graphRuntime.sleep = async (ms2) => { sleeps.push(ms2); };
    const sleeps = [];

    await prisma.organizations.upsert({ where: { slug: "default" }, create: { name: "Default Organization", slug: "default" }, update: {} });
    const org = (await prisma.$queryRaw`SELECT id::text AS id FROM organizations ORDER BY created_at LIMIT 1`)[0].id;
    const stamp = Date.now().toString(36);
    const made = { tickets: [] };
    const cust = (n) => `${n}-${stamp}@customer.test`;
    const box = { organization_id: org, mailbox_address: SHARED };
    const tick = async (res) => { if (res.ticketId) made.tickets.push(res.ticketId); return res; };

    try {
        await prisma.support_mailbox.deleteMany({ where: { organization_id: org } });

        // ---- Settings and the test button ----
        await check("setup: Graph mode checks its fields and keeps the client secret sealed", async () => {
            await assert.rejects(() => svc.save(org, { source: "graph", mailboxAddress: "not an address" }), /not valid/);
            await assert.rejects(() => svc.save(org, { source: "graph", enabled: true }), /Fill in the tenant ID/);
            await assert.rejects(() => svc.save(org, { source: "graph", graphFolder: "bad\nname" }), /control characters/);
            const st = await svc.save(org, { source: "graph", tenantId: TENANT, clientId: CLIENT, clientSecret: SECRET, mailboxAddress: SHARED.toUpperCase() });
            assert.equal(st.source, "graph");
            assert.equal(st.mailboxAddress, SHARED);
            assert.equal(st.connected, true);
            assert.equal(st.enabled, false);
            assert.ok(!JSON.stringify(st).includes(SECRET));
            const row = await prisma.support_mailbox.findUnique({ where: { organization_id: org } });
            assert.ok(row.client_secret.startsWith("enc:v1:"), "the secret is sealed");
            assert.ok(!row.client_secret.includes(SECRET));
        });

        await check("test connection: the right setup passes, reads the folder, and sees that the app is limited to the mailbox", async () => {
            const r = await svc.testGraph(org, {});
            assert.equal(r.ok, true, JSON.stringify(r));
            assert.equal(r.limited, true);
            assert.deepEqual(r.warnings, []);
            assert.ok(r.steps.some((s) => /Open the mailbox/.test(s.name) && s.ok));
            assert.match(r.message, /no other/);
        });

        await check("test connection: wrong secret, unknown app, unknown tenant and a missing mailbox give readable messages", async () => {
            assert.match((await svc.testGraph(org, { clientSecret: "wrong" })).message, /refused the client secret/);
            assert.match((await svc.testGraph(org, { clientId: "99999999-2222-3333-4444-555555555555" })).message, /does not know this application/);
            assert.match((await svc.testGraph(org, { tenantId: "other.test" })).message, /tenant/i);
            fake.state.scope.get(CLIENT).add("ghost@msp.test");
            const ghost = await svc.testGraph(org, { mailboxAddress: "ghost@msp.test" });
            assert.equal(ghost.ok, false);
            assert.match(ghost.message, /was not found/);
            const denied = await svc.testGraph(org, { mailboxAddress: "someone.else@msp.test" });
            assert.equal(denied.ok, false);
            assert.match(denied.message, /not allowed to use the mailbox/);
            await assert.rejects(() => svc.testGraph(org, { tenantId: "a/../b" }), /tenant/i);
        });

        await check("test connection: an app that can open other mailboxes is warned about; missing permissions are named", async () => {
            const OPEN = "aaaaaaaa-2222-3333-4444-555555555555";
            fake.addApp(OPEN, { tenant: TENANT, secret: "open-secret" }); // no access policy: every mailbox
            const r = await svc.testGraph(org, { clientId: OPEN, clientSecret: "open-secret", probeMailbox: "someone.else@msp.test" });
            assert.equal(r.ok, true);
            assert.equal(r.limited, false);
            assert.ok(r.warnings.some((w) => /also open the mailbox someone\.else@msp\.test/.test(w)), r.warnings.join("|"));
            // the same, found by listing people, when no mailbox is named
            fake.state.users = [SHARED, "someone.else@msp.test"];
            const r2 = await svc.testGraph(org, { clientId: OPEN, clientSecret: "open-secret" });
            assert.equal(r2.limited, false);
            fake.state.users = null;
            const NOSEND = "bbbbbbbb-2222-3333-4444-555555555555";
            fake.addApp(NOSEND, { tenant: TENANT, secret: "ns", roles: ["Mail.Read"], scope: [SHARED] });
            const r3 = await svc.testGraph(org, { clientId: NOSEND, clientSecret: "ns" });
            assert.ok(r3.warnings.some((w) => /Mail\.Send/.test(w)) && r3.warnings.some((w) => /Mail\.ReadWrite/.test(w)));
            const NOROLES = "cccccccc-2222-3333-4444-555555555555";
            fake.addApp(NOROLES, { tenant: TENANT, secret: "nr", roles: [], scope: [SHARED] });
            assert.ok((await svc.testGraph(org, { clientId: NOROLES, clientSecret: "nr" })).warnings.some((w) => /RBAC/.test(w)));
        });

        await check("turning on is refused when the test fails, and nothing leaks the secret into the error", async () => {
            await assert.rejects(() => svc.save(org, { enabled: true, clientSecret: "wrong-secret-zzz" }), (e) => /refused the client secret/.test(e.message) && !e.message.includes("wrong-secret-zzz"));
            await svc.save(org, { clientSecret: SECRET });
            assert.equal((await svc.status(org)).enabled, false);
        });

        // Mail that arrived before the mailbox was turned on is left alone.
        fake.deliver(SHARED, rawMail({ from: cust("old"), subject: "Old mail" }).raw, { receivedAt: new Date(Date.now() - 5 * 86_400_000) });

        await check("turning on works after a passing test, and starts the clock", async () => {
            const st = await svc.save(org, { enabled: true });
            assert.equal(st.enabled, true);
            const row = await prisma.support_mailbox.findUnique({ where: { organization_id: org } });
            assert.ok(row.connected_at);
            assert.equal(row.graph_delta_link, null);
        });

        // ---- Reading ----
        let first;
        await check("reading: a new message becomes a ticket through the same rules, with its attachment and inline image listed", async () => {
            const m = rawMail({
                from: `Pat Customer <${cust("pat")}>`, subject: "Re: Printer is down", id: `first-${stamp}@customer.test`,
                parts: [
                    `--b1`, `Content-Type: text/plain; charset=utf-8`, ``, `The printer will not print.\r\n\r\nOn Mon, 23 Nov 2026, Bob <b@x.test> wrote:\r\n> earlier`,
                    `--b1`, `Content-Type: image/png; name="logo.png"`, `Content-Disposition: inline; filename="logo.png"`, `Content-ID: <logo1>`, `Content-Transfer-Encoding: base64`, ``, `iVBORw0KGgo=`,
                    `--b1`, `Content-Type: application/pdf; name="invoice.pdf"`, `Content-Disposition: attachment; filename="invoice.pdf"`, `Content-Transfer-Encoding: base64`, ``, `JVBERi0xLjQK`,
                ],
            });
            const gid = fake.deliver(SHARED, m.raw);
            const out = await svc.pollOne(org);
            assert.deepEqual(out, { read: 1, tickets: 1, replies: 0, skipped: 0 });
            first = await prisma.email_messages.findFirst({ where: { message_id: `first-${stamp}@customer.test` }, include: { tickets: { include: { contacts: true } } } });
            made.tickets.push(first.ticket_id);
            assert.equal(first.tickets.subject, "Printer is down");
            assert.match(first.tickets.description, /^The printer will not print\./);
            assert.doesNotMatch(first.tickets.description, /earlier/);
            assert.match(first.tickets.description, /2 attachments in the email were not imported: logo\.png, invoice\.pdf/);
            assert.equal(first.tickets.contacts.email, cust("pat"));
            // marked as processed
            assert.equal(fake.state.mailboxes.get(SHARED).messages.get(gid).isRead, true);
            assert.ok(!(await prisma.tickets.findFirst({ where: { organization_id: org, subject: "Old mail" } })), "mail from before the connection is not turned into tickets");
            const row = await prisma.support_mailbox.findUnique({ where: { organization_id: org } });
            assert.match(row.graph_delta_link, /deltatoken=d\d+/);
            assert.ok(row.last_polled_at);
        });

        await check("reading: nothing is read twice, and only what is new is fetched", async () => {
            fake.state.log.length = 0;
            assert.deepEqual(await svc.pollOne(org), { read: 0, tickets: 0, replies: 0, skipped: 0 });
            assert.equal(fake.requests(/\$value/).length, 0);
            // the message we marked as read shows up in the next delta as a change, and is not fetched again
            fake.deliver(SHARED, rawMail({ from: cust("two"), subject: "Second problem" }).raw);
            fake.state.log.length = 0;
            const out = await svc.pollOne(org);
            assert.equal(out.tickets, 1);
            assert.equal(fake.requests(/\$value/).length, 1);
            made.tickets.push((await prisma.tickets.findFirst({ where: { organization_id: org, subject: "Second problem" } })).id);
        });

        await check("reading: many messages come in over several pages, each handled once", async () => {
            for (let i = 0; i < 30; i++) fake.deliver(SHARED, rawMail({ from: cust(`bulk${i}`), subject: `Bulk ${i}` }).raw);
            fake.state.log.length = 0;
            const out = await svc.pollOne(org);
            assert.equal(out.tickets, 30);
            assert.ok(fake.requests(/messages\/delta/).length >= 2, "more than one page");
            const n = await prisma.tickets.count({ where: { organization_id: org, subject: { startsWith: "Bulk " } } });
            assert.equal(n, 30);
            for (const t of await prisma.tickets.findMany({ where: { organization_id: org, subject: { startsWith: "Bulk " } }, select: { id: true } })) made.tickets.push(t.id);
            assert.equal((await svc.pollOne(org)).read, 0);
        });

        await check("reading: automatic replies and the mailbox's own mail make no tickets", async () => {
            fake.deliver(SHARED, rawMail({ from: cust("ooo"), subject: "Automatic reply: away", extra: ["Auto-Submitted: auto-replied"] }).raw);
            fake.deliver(SHARED, rawMail({ from: SHARED, subject: "From myself" }).raw);
            const out = await svc.pollOne(org);
            assert.deepEqual(out, { read: 2, tickets: 0, replies: 0, skipped: 2 });
        });

        await check("reading: a chosen folder moves processed mail out of the inbox and it is not read again", async () => {
            await svc.save(org, { graphProcessedFolder: "Processed" });
            const gid = fake.deliver(SHARED, rawMail({ from: cust("mv"), subject: "To be moved" }).raw);
            const out = await svc.pollOne(org);
            assert.equal(out.tickets, 1);
            assert.equal(fake.state.mailboxes.get(SHARED).messages.get(gid).folder, "AAMkProcessed");
            fake.state.log.length = 0;
            assert.equal((await svc.pollOne(org)).read, 0, "the move shows as a removal and is skipped");
            made.tickets.push((await prisma.tickets.findFirst({ where: { organization_id: org, subject: "To be moved" } })).id);
            await svc.save(org, { graphProcessedFolder: "" });
        });

        await check("reading: Microsoft throttling is retried when short, and reported with the wait when long", async () => {
            fake.deliver(SHARED, rawMail({ from: cust("thr"), subject: "Throttled once" }).raw);
            sleeps.length = 0;
            fake.throttleNext(1, 2, /delta/);
            const out = await svc.pollOne(org);
            assert.equal(out.tickets, 1, "the retry went through");
            assert.deepEqual(sleeps, [2000]);
            made.tickets.push((await prisma.tickets.findFirst({ where: { organization_id: org, subject: "Throttled once" } })).id);
            fake.throttleNext(10, 120, /delta/);
            await assert.rejects(() => svc.pollOne(org), /limiting how fast.*120 seconds/);
            assert.match((await svc.status(org)).lastError, /limiting/);
            fake.throttleNext(0);
            await svc.pollOne(org);
            assert.equal((await svc.status(org)).lastError, null);
        });

        await check("reading: an expired token is replaced and the check goes on", async () => {
            const before = fake.state.tokenCalls;
            fake.revokeAllTokens();
            fake.deliver(SHARED, rawMail({ from: cust("tok"), subject: "After token expiry" }).raw);
            const out = await svc.pollOne(org);
            assert.equal(out.tickets, 1);
            assert.equal(fake.state.tokenCalls, before + 1);
            made.tickets.push((await prisma.tickets.findFirst({ where: { organization_id: org, subject: "After token expiry" } })).id);
        });

        await check("reading: a reading position Microsoft no longer knows starts again without repeating tickets", async () => {
            await prisma.support_mailbox.update({ where: { organization_id: org }, data: { graph_delta_link: `${fake.url}/users/${SHARED}/mailFolders/inbox/messages/delta?$deltatoken=garbage` } });
            const before = await prisma.tickets.count({ where: { organization_id: org } });
            const out = await svc.pollOne(org);
            assert.equal(out.tickets, 0);
            assert.equal(await prisma.tickets.count({ where: { organization_id: org } }), before);
            assert.match((await prisma.support_mailbox.findUnique({ where: { organization_id: org } })).graph_delta_link, /deltatoken=d\d+/);
        });

        await check("reading: a link that does not point to Graph is never followed with the token", async () => {
            await prisma.support_mailbox.update({ where: { organization_id: org }, data: { graph_delta_link: "http://evil.test/steal?$deltatoken=d1" } });
            await assert.rejects(() => svc.pollOne(org), /does not point to Graph|Microsoft Graph said/);
            assert.equal(fake.requests(/evil/).length, 0);
            await prisma.support_mailbox.update({ where: { organization_id: org }, data: { graph_delta_link: null } });
            await svc.pollOne(org);
        });

        await check("errors and status never contain the secret or a token", async () => {
            const st = JSON.stringify(await svc.status(org));
            assert.ok(!st.includes(SECRET));
            const row = await prisma.support_mailbox.findUnique({ where: { organization_id: org } });
            assert.ok(!String(row.last_error ?? "").includes(SECRET));
            const act = await prisma.ticket_activity.findMany({ where: { ticket_id: first.ticket_id } });
            assert.ok(!JSON.stringify(act).includes(SECRET));
        });

        // ---- Sending and the thread ----
        const sentRaw = () => fake.state.sent[fake.state.sent.length - 1];
        let ours1, ours2;

        await check("sending (Graph): the reply goes out as the shared mailbox with a Message-ID and continues the customer's thread", async () => {
            fake.state.sent.length = 0;
            const r = await svc.sendReply(org, first.ticket_id, "We are on it.", "Alex Tech");
            assert.deepEqual(r, { sent: true, to: cust("pat") });
            const s = sentRaw();
            assert.equal(s.mailbox, SHARED);
            assert.equal(s.viaDraft, true);
            const h = headersOf(s.raw);
            assert.match(h.from, /shared@msp\.test/);
            assert.equal(h.to, cust("pat"));
            assert.equal(h.subject, `Re: Printer is down [#${first.tickets.ticket_number}]`);
            assert.equal(h["in-reply-to"], `<first-${stamp}@customer.test>`);
            assert.equal(h["references"], `<first-${stamp}@customer.test>`);
            ours1 = /^<(.+)>$/.exec(h["message-id"])[1];
            assert.match(ours1, /^adg\.t\d+\.[0-9a-f]{24}@msp\.test$/);
            const row = await prisma.email_messages.findFirst({ where: { ticket_id: first.ticket_id, direction: "outbound" } });
            assert.equal(row.message_id, ours1, "the id is saved with the ticket");
            assert.equal(row.payload.via, "graph");
        });

        await check("thread: three replies in a row chain In-Reply-To and References through the stored ids", async () => {
            // the customer answers our mail: found by its headers only (no tag in the subject)
            const c2 = rawMail({ from: cust("pat"), subject: "Printer is down", body: "Thanks, still not working.", inReplyTo: ours1, references: [`first-${stamp}@customer.test`, ours1] });
            fake.deliver(SHARED, c2.raw);
            const out = await svc.pollOne(org);
            assert.deepEqual([out.tickets, out.replies], [0, 1]);
            fake.state.sent.length = 0;
            await svc.sendReply(org, first.ticket_id, "Please restart it.", "Alex Tech");
            const h2 = headersOf(sentRaw().raw);
            ours2 = /^<(.+)>$/.exec(h2["message-id"])[1];
            assert.equal(h2["in-reply-to"], `<${c2.id}>`);
            assert.equal(h2["references"], `<first-${stamp}@customer.test> <${ours1}> <${c2.id}>`);
            const c3 = rawMail({ from: cust("pat"), subject: "Re: Printer is down", body: "Restarted, works.", inReplyTo: ours2, references: [`first-${stamp}@customer.test`, ours1, c2.id, ours2] });
            fake.deliver(SHARED, c3.raw);
            assert.equal((await svc.pollOne(org)).replies, 1);
            await svc.sendReply(org, first.ticket_id, "Glad to hear it.", "Alex Tech");
            const h3 = headersOf(sentRaw().raw);
            assert.equal(h3["in-reply-to"], `<${c3.id}>`);
            assert.equal(h3["references"], `<first-${stamp}@customer.test> <${ours1}> <${c2.id}> <${ours2}> <${c3.id}>`);
            const ids = (await prisma.email_messages.findMany({ where: { ticket_id: first.ticket_id }, select: { message_id: true } })).map((x) => x.message_id);
            assert.equal(new Set(ids).size, ids.length, "no id is used twice");
            assert.equal(ids.length, 6);
            const mine = await prisma.tickets.findUnique({ where: { id: first.ticket_id } });
            assert.equal(mine.status, "open");
        });

        await check("matching: by the tag in the subject alone", async () => {
            const r = await tick(await svc.processRaw(box, rawMail({ from: cust("pat"), subject: `Re: Printer is down [#${first.tickets.ticket_number}]`, body: "tag only" }).raw, new Date()));
            assert.deepEqual([r.action, r.ticketId], ["reply", first.ticket_id]);
        });

        await check("matching: unrelated mail makes a new ticket", async () => {
            const r = await tick(await svc.processRaw(box, rawMail({ from: cust("fresh"), subject: "Something else entirely" }).raw, new Date()));
            assert.equal(r.action, "ticket");
            assert.notEqual(r.ticketId, first.ticket_id);
        });

        await check("matching: a forged In-Reply-To from a stranger does not add to someone else's ticket", async () => {
            const before = await prisma.ticket_activity.count({ where: { ticket_id: first.ticket_id } });
            const r = await tick(await svc.processRaw(box, rawMail({ from: cust("stranger"), subject: "Hello", body: "injected", inReplyTo: ours1, references: [`first-${stamp}@customer.test`, ours1] }).raw, new Date()));
            assert.equal(r.action, "ticket", "it became its own ticket");
            assert.notEqual(r.ticketId, first.ticket_id);
            assert.equal(await prisma.ticket_activity.count({ where: { ticket_id: first.ticket_id } }), before);
        });

        await check("matching: someone who was copied on the thread may answer into it", async () => {
            const cc = cust("colleague");
            const c4 = rawMail({ from: cust("pat"), subject: "Printer is down", body: "Adding my colleague.", cc: [cc], inReplyTo: ours2 });
            const r1 = await tick(await svc.processRaw(box, c4.raw, new Date()));
            assert.equal(r1.action, "reply");
            const r2 = await tick(await svc.processRaw(box, rawMail({ from: cc, subject: "Re: Printer is down", body: "Me too.", inReplyTo: c4.id }).raw, new Date()));
            assert.deepEqual([r2.action, r2.ticketId], ["reply", first.ticket_id]);
        });

        await check("reply all: the people on the customer's email are copied once, never the requester or the mailbox", async () => {
            await svc.save(org, { replyAll: true });
            const a = cust("a"), b = cust("b"), p = cust("pat");
            const t = await tick(await svc.processRaw(box, rawMail({ from: `Pat <${p}>`, to: `${SHARED}, ${a}`, cc: [a.toUpperCase(), b, p, SHARED], subject: "Group thread" }).raw, new Date()));
            fake.state.sent.length = 0;
            const r = await svc.sendReply(org, t.ticketId, "Reply to all.", "Alex");
            assert.equal(r.sent, true);
            const h = headersOf(sentRaw().raw);
            assert.equal(h.to, p);
            const ccs = h.cc.split(/,\s*/).map((x) => x.toLowerCase()).sort();
            assert.deepEqual(ccs, [a, b].sort());
            const row = await prisma.email_messages.findFirst({ where: { ticket_id: t.ticketId, direction: "outbound" } });
            assert.deepEqual([...row.cc_addresses].sort(), [a, b].sort());
            await svc.save(org, { replyAll: false });
            fake.state.sent.length = 0;
            await svc.sendReply(org, t.ticketId, "Only you.", "Alex");
            assert.equal(headersOf(sentRaw().raw).cc, undefined);
        });

        await check("sending (Graph): errors are explained and leave a note on the ticket", async () => {
            fake.state.draftSendFails = { status: 403, code: "ErrorAccessDenied" };
            const r = await svc.sendReply(org, first.ticket_id, "Hello", "Alex");
            assert.equal(r.sent, false);
            assert.match(r.reason, /not allowed to use the mailbox/);
            fake.state.draftSendFails = null;
            assert.ok(await prisma.ticket_activity.findFirst({ where: { ticket_id: first.ticket_id, is_internal: true, body: { contains: "could not be emailed" } } }));
        });

        // ---- SMTP and the delegated Microsoft path ----
        await check("sending (SMTP): nodemailer gets Message-ID, In-Reply-To, References and Cc in angle brackets", async () => {
            const repo = { getAllRaw: async () => ({ tickets: { smtp_host: "smtp.test", smtp_port: 587, smtp_from_address: "tickets@msp.test", smtp_username: "", smtp_password: null } }) };
            const real = new SmtpService(repo, { get: async () => null });
            let opts;
            real.nodemailerTransport = () => ({ sendMail: async (o) => { opts = o; } });
            const r = await real.sendPlain("tickets", "pat@c.test", "Re: x [#1]", "hi", undefined, { messageId: "n2@msp.test", inReplyTo: "n1@c.test", references: ["n0@c.test", "n1@c.test"], cc: ["a@c.test"] });
            assert.equal(r.ok, true);
            assert.equal(r.messageId, "n2@msp.test");
            assert.equal(opts.messageId, "<n2@msp.test>");
            assert.equal(opts.inReplyTo, "<n1@c.test>");
            assert.deepEqual(opts.references, ["<n0@c.test>", "<n1@c.test>"]);
            assert.deepEqual(opts.cc, ["a@c.test"]);
            await real.sendPlain("tickets", "pat@c.test", "s", "t");
            assert.equal(opts.messageId, undefined, "mail that is not part of a conversation is sent as before");
        });

        await check("sending (IMAP mode): replies carry the thread through SMTP, and the id is stored", async () => {
            Object.assign(smtpSettings, { imap_host: "imap.msp.test", imap_username: "tickets@msp.test", imap_password: "enc:placeholder", smtp_from_address: "Tickets <tickets@msp.test>" });
            await prisma.support_mailbox.update({ where: { organization_id: org }, data: { source: "imap", mailbox_address: "tickets@msp.test" } });
            sentSmtp.length = 0;
            const r = await svc.sendReply(org, first.ticket_id, "Via SMTP.", "Alex");
            assert.equal(r.sent, true);
            const t = sentSmtp[0].thread;
            assert.match(t.messageId, /@msp\.test$/);
            assert.ok(t.inReplyTo && t.references[0] === `first-${stamp}@customer.test`);
            assert.ok(await prisma.email_messages.findFirst({ where: { ticket_id: first.ticket_id, message_id: t.messageId } }));
            await prisma.support_mailbox.update({ where: { organization_id: org }, data: { source: "graph", mailbox_address: SHARED } });
        });

        await check("sending (delegated Microsoft sign-in): MIME with the thread headers; plain JSON when Microsoft refuses the MIME", async () => {
            fake.delegatedToken = "delegated-token";
            fake.state.sent.length = 0;
            await ms.graphSendMail("delegated-token", { to: "pat@c.test", subject: "Re: x [#1]", text: "hi", messageId: "d2@msp.test", inReplyTo: "d1@c.test", references: ["d0@c.test", "d1@c.test"], from: SHARED });
            const h = headersOf(fake.state.sent[0].raw);
            assert.equal(h["message-id"], "<d2@msp.test>");
            assert.equal(h["in-reply-to"], "<d1@c.test>");
            assert.equal(h["references"], "<d0@c.test> <d1@c.test>");
            fake.rejectMime = true;
            fake.state.sent.length = 0;
            await ms.graphSendMail("delegated-token", { to: "pat@c.test", subject: "Re: x [#1]", text: "hi", messageId: "d3@msp.test", inReplyTo: "d1@c.test", from: SHARED });
            assert.equal(fake.state.sent[0].json.message.subject, "Re: x [#1]");
            fake.rejectMime = false;
            await assert.rejects(() => ms.graphSendMail("wrong", { to: "p@c.test", subject: "s", text: "t" }), /token/i);
        });

        // ---- Switching modes, disconnecting, sealing at rest ----
        await check("modes: the existing modes are untouched, and leaving Graph mode turns reading off", async () => {
            const st = await svc.save(org, { source: "microsoft" });
            assert.equal(st.source, "microsoft");
            assert.equal(st.enabled, false);
            assert.equal(st.connected, false);
            const g = await svc.save(org, { source: "graph", mailboxAddress: SHARED });
            assert.equal(g.enabled, false, "switching to Graph does not turn it on by itself");
            assert.equal(g.mailboxAddress, SHARED);
        });

        await check("disconnect in Graph mode turns it off and keeps the settings", async () => {
            await svc.save(org, { enabled: true });
            const st = await svc.disconnect(org);
            assert.equal(st.enabled, false);
            assert.equal(st.source, "graph");
            assert.equal(st.mailboxAddress, SHARED);
            assert.equal(st.hasClientSecret, true);
        });

        await check("secrets at rest: a plain client secret left by an older save is sealed at the next start", async () => {
            const { SecretsAtRestService } = dist("common/secrets-at-rest.service.js");
            const { decryptSecret } = dist("common/secret-box.js");
            await prisma.support_mailbox.update({ where: { organization_id: org }, data: { client_secret: "plain-leftover", refresh_token: "plain-refresh" } });
            await new SecretsAtRestService(prisma).encryptExisting();
            const row = await prisma.support_mailbox.findUnique({ where: { organization_id: org } });
            assert.ok(row.client_secret.startsWith("enc:v1:") && row.refresh_token.startsWith("enc:v1:"));
            assert.equal(decryptSecret(row.client_secret), "plain-leftover");
        });
    } finally {
        await prisma.$executeRawUnsafe(`DELETE FROM email_messages WHERE channel_id IN (SELECT id FROM email_channels WHERE organization_id = '${org}' AND name = 'Support mailbox')`);
        await prisma.$executeRawUnsafe(`DELETE FROM email_channels WHERE organization_id = '${org}' AND name = 'Support mailbox'`);
        const all = await prisma.tickets.findMany({ where: { organization_id: org, OR: [{ contacts: { email: { contains: stamp } } }, { id: { in: made.tickets } }] }, select: { id: true } });
        for (const t of all) await prisma.tickets.delete({ where: { id: t.id } }).catch(() => undefined);
        await prisma.$executeRawUnsafe(`DELETE FROM contacts WHERE organization_id = '${org}' AND email::text LIKE '%${stamp}@%'`);
        await prisma.support_mailbox.deleteMany({ where: { organization_id: org } });
        await prisma.$disconnect();
        await fake.close();
    }

    console.log(`\n${passed} passed, ${failed} failed`);
    process.exit(failed ? 1 : 0);
})();
