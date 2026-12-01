#!/usr/bin/env node
// The unified email template system and the ticket email automations, through the real HTTP API and a small SMTP server that catches mail.
//   * a wording saved before this system existed is kept as it was, and is what is sent,
//   * templates are listed by area, edited as HTML (cleaned when saved), reset, and their history says who changed what,
//   * values are escaped in the sent HTML, the shared frame wraps every email and can be switched off,
//   * each ticket email (received, reply, resolved, closed, assigned) is sent or held back by its setting, for each recipient, and a held-back
//     email is recorded on the ticket; the defaults are what the system did before the settings existed.
//
//   ADG_E2E_ALLOW=1 BASE_URL=http://127.0.0.1:3901 DATABASE_URL=postgres://.../adg_x_e2e JWT_SECRET=... node test/templates-engine-http.e2e.cjs
"use strict";
const net = require("node:net");
const fs = require("node:fs");
const path = require("node:path");
const bcrypt = require("bcryptjs");
const { assert, call, json, runner, setup, uuid } = require("./groupc-helpers.cjs");

function smtpSink() {
    const mails = [];
    const server = net.createServer((sock) => {
        let data = false, buf = "", cur = { to: [], raw: "" };
        sock.write("220 sink ESMTP\r\n");
        sock.on("data", (chunk) => {
            buf += chunk.toString("utf8");
            for (;;) {
                if (data) {
                    const end = buf.indexOf("\r\n.\r\n");
                    if (end < 0) return;
                    cur.raw = buf.slice(0, end); buf = buf.slice(end + 5); data = false;
                    mails.push(cur); cur = { to: [], raw: "" };
                    sock.write("250 queued\r\n"); continue;
                }
                const nl = buf.indexOf("\r\n");
                if (nl < 0) return;
                const line = buf.slice(0, nl); buf = buf.slice(nl + 2);
                const cmd = line.slice(0, 4).toUpperCase();
                if (cmd === "EHLO" || cmd === "HELO") sock.write("250 sink\r\n");
                else if (cmd === "RCPT") { cur.to.push(line.toLowerCase()); sock.write("250 ok\r\n"); }
                else if (cmd === "DATA") { data = true; sock.write("354 go\r\n"); }
                else if (cmd === "QUIT") { sock.write("221 bye\r\n"); sock.end(); }
                else sock.write("250 ok\r\n");
            }
        });
        sock.on("error", () => { });
    });
    return new Promise((resolve) => server.listen(0, "127.0.0.1", () => resolve({ port: server.address().port, mails, close: () => server.close() })));
}
const decoded = (raw) => raw.replace(/=\r\n/g, "").replace(/=([0-9A-F]{2})/g, (_m, h) => String.fromCharCode(parseInt(h, 16)));
const htmlPart = (raw) => decoded(raw.slice(raw.indexOf("Content-Type: text/html")));
const waitFor = async (fn, ms = 8000) => { const end = Date.now() + ms; for (;;) { const v = fn(); if (v) return v; if (Date.now() > end) throw new Error("timed out waiting"); await new Promise((r) => setTimeout(r, 100)); } };
const quiet = () => new Promise((r) => setTimeout(r, 700));

async function main() {
    const { q, org, made, staffUser, cleanup } = await setup();
    const { test, finish } = runner();
    const stamp = Date.now();
    const sink = await smtpSink();
    const PERMS = ["settings.read", "settings.write", "tickets.read", "tickets.write", "audit.read", "customers.read", "customers.write"];
    const admin = await staffUser("eng-admin", PERMS);
    const tech = await staffUser("eng-tech", ["tickets.read", "tickets.write"]);
    const client = (await q(`INSERT INTO clients (organization_id, name) VALUES ($1,$2) RETURNING id`, [org, `TE Customer ${stamp}`])).rows[0].id;
    made.clients.push(client);

    const savedMail = (await q(`SELECT * FROM email_settings`)).rows;
    for (const p of ["alerts", "invites", "password_resets", "reports", "tickets"]) {
        await q(`INSERT INTO email_settings (purpose, enabled, smtp_host, smtp_port, smtp_username, smtp_use_tls, smtp_use_ssl, smtp_from_address)
                 VALUES ($1, true, '127.0.0.1', $2, '', false, false, 'adg@example.test')
                 ON CONFLICT (purpose) DO UPDATE SET enabled = true, smtp_host = '127.0.0.1', smtp_port = $2, smtp_username = '', smtp_password = NULL, smtp_use_tls = false, smtp_use_ssl = false, smtp_from_address = 'adg@example.test'`, [p, sink.port]);
    }
    await q(`DELETE FROM email_templates`);
    await q(`DELETE FROM email_template_versions`);
    await q(`DELETE FROM email_frame`);
    await q(`DELETE FROM ticket_email_rules`);
    const savedBranding = (await q(`SELECT * FROM branding_settings`)).rows;
    await q(`DELETE FROM branding_settings`);
    const savedSupport = (await q(`SELECT * FROM support_mailbox`)).rows;
    await q(`DELETE FROM support_mailbox`);

    const put = (key, body, token = admin.token) => call(`/api/admin/email-templates/${key}`, { method: "PUT", token, body });
    const domain = `eng-${stamp}.example.test`;
    await call("/api/portal-admin/settings", { method: "PUT", token: admin.token, body: { enabled: true, domain } });
    const person = async (label, name) => {
        const email = `${label}-${stamp}@customer.example.test`;
        const id = (await q(`INSERT INTO portal_accounts (organization_id, client_id, email, name, role, status) VALUES ($1,$2,$3,$4,'user','invited') RETURNING id`, [org, client, email, name ?? `${label} Person`])).rows[0].id;
        return { id, email };
    };
    const invite = async (p) => {
        const before = sink.mails.length;
        assert.equal((await call(`/api/portal-admin/accounts/${p.id}/send`, { method: "POST", token: admin.token })).status, 200);
        return sink.mails[before];
    };

    /* ------------------------------ a wording from before this system ------------------------------ */
    console.log("existing customisations");
    await test("a wording saved before this system is kept unchanged, becomes version 1 of its history, and is what is sent", async () => {
        await q(`INSERT INTO email_templates (organization_id, key, subject, body, updated_by) VALUES ($1,'portal_invite','Legacy hello {{name}}','Legacy body for {{name}}: {{link}}',$2)`, [org, admin.id]);
        // The migration is idempotent: running it again over this row must keep the row and add its first version.
        const sql = fs.readFileSync(path.join(__dirname, "..", "prisma", "migrations", "20261130_templates_engine", "migration.sql"), "utf8");
        await q(sql);
        const row = (await q(`SELECT subject, body, body_format, version FROM email_templates WHERE key = 'portal_invite'`)).rows[0];
        assert.deepEqual(row, { subject: "Legacy hello {{name}}", body: "Legacy body for {{name}}: {{link}}", body_format: "text", version: 1 });
        const v = (await q(`SELECT action, version FROM email_template_versions WHERE key = 'portal_invite'`)).rows;
        assert.deepEqual(v, [{ action: "baseline", version: 1 }]);
        const items = (await json("/api/admin/email-templates", { token: admin.token })).items;
        const inv = items.find((i) => i.key === "portal_invite");
        assert.equal(inv.customized, true);
        assert.equal(inv.subject, "Legacy hello {{name}}");
        assert.equal(inv.format, "text");
        const p = await person("legacy");
        const mail = await invite(p);
        const t = decoded(mail.raw);
        assert.match(t, /Subject: Legacy hello legacy Person/);
        assert.match(t, /Legacy body for legacy Person: https:\/\//);
        // The built-in wording of other templates is not touched.
        assert.equal(items.find((i) => i.key === "portal_reset").customized, false);
        await q(`DELETE FROM portal_accounts WHERE id = $1`, [p.id]);
    });

    await test("changing the built-in wording later never overwrites a stored customisation (only overrides are stored)", async () => {
        const stored = (await q(`SELECT count(*)::int AS n FROM email_templates`)).rows[0].n;
        assert.equal(stored, 1, "listing and sending stored nothing for the templates nobody edited");
    });

    /* ------------------------------ the list, editing, history ------------------------------ */
    console.log("templates by area, editing and history");
    await test("every template is listed with its area, recipient and variables; all six areas are used", async () => {
        const items = (await json("/api/admin/email-templates", { token: admin.token })).items;
        const areas = new Set(items.map((i) => i.area));
        for (const a of ["tickets", "billing", "reports", "alerts", "accounts", "system"]) assert.ok(areas.has(a), a);
        for (const i of items) assert.ok(i.areaLabel && i.recipient !== undefined && i.variables.length && i.format, i.key);
        for (const k of ["ticket_received", "ticket_reply", "ticket_resolved", "ticket_closed", "ticket_assigned", "ticket_group_assigned", "chat_transcript", "sla_escalation", "report_delivery", "expiry_notice", "web_monitor", "backup_notice"]) assert.ok(items.some((i) => i.key === k), k);
    });

    await test("an HTML wording is cleaned when saved (no scripts, handlers or unsafe links) and says so", async () => {
        const res = await put("portal_invite", { format: "html", subject: "Welcome {{name}}", body: '<h2>Hi {{name}}</h2><script>alert(1)</script><p onclick="x()">Start <a href="{{link}}">here</a> or <a href="javascript:alert(2)">there</a></p><form action="https://evil.test"><input name="x"></form><img src="https://ok.test/l.png" onerror="y()">' });
        assert.equal(res.status, 200);
        const saved = await res.json();
        assert.equal(saved.format, "html");
        assert.equal(saved.sanitised, true);
        assert.ok(!/script|onclick|javascript:|<form|<input|onerror|evil\.test/.test(saved.body), saved.body);
        assert.ok(saved.body.includes('href="{{link}}"'));
        assert.equal((await put("portal_invite", { format: "html", subject: "x", body: "<p>{{nope}} {{link}}</p>" })).status, 400);
        assert.equal((await put("portal_invite", { format: "html", subject: "x", body: "<p>no link</p>" })).status, 400);
        assert.equal((await put("portal_invite", { format: "html", subject: "x", body: "<p>{{link}}</p>" }, tech.token)).status, 403);
    });

    await test("the preview shows an HTML wording in the frame, flags unknown variables and renders them empty", async () => {
        const r = await json("/api/admin/email-templates/portal_invite/preview", { method: "POST", token: admin.token, body: { format: "html", subject: "Hi{{zzz}}", body: "<p>Go {{name}} {{yyy}} <a href=\"{{link}}\">x</a><script>1</script></p>" } });
        assert.deepEqual(r.unknown.sort(), ["yyy", "zzz"]);
        assert.equal(r.subject, "Hi");
        assert.match(r.html, /Go Jordan Lee/);
        assert.ok(!/<script/.test(r.html));
        assert.match(r.body, /Go Jordan Lee/);
    });

    await test("values are escaped in the HTML that is sent, and a link value cannot be a script", async () => {
        await put("portal_invite", { format: "html", subject: "Welcome {{name}}", body: '<p>Hello {{name}}</p><p><a href="{{link}}">Open</a></p>' });
        const p = await person("hostile", '<img src=x onerror=alert(1)>Eve');
        const mail = await invite(p);
        const html = htmlPart(mail.raw);
        assert.ok(!/<img src=x/i.test(html), html);
        assert.match(html, /&lt;img src=x onerror=alert\(1\)&gt;Eve/);
        assert.match(html, /href="https:\/\/eng-/);
        await q(`DELETE FROM portal_accounts WHERE id = $1`, [p.id]);
    });

    await test("the history says who changed a template and when, newest first; restoring is a normal save", async () => {
        const h = await json("/api/admin/email-templates/portal_invite/history", { token: admin.token });
        assert.deepEqual(h.items.map((i) => i.action), ["save", "save", "baseline"].slice(0, h.items.length));
        assert.ok(h.items.length >= 2);
        assert.equal(h.items[0].version > h.items[1].version, true);
        assert.match(h.items[0].changedBy, /eng-admin/);
        assert.ok(h.items[0].at);
        const baseline = h.items.find((i) => i.action === "baseline");
        assert.equal(baseline.body, "Legacy body for {{name}}: {{link}}");
        const restored = await put("portal_invite", { format: baseline.format, subject: baseline.subject, body: baseline.body, restoredFrom: baseline.id });
        assert.equal(restored.status, 200);
        const h2 = await json("/api/admin/email-templates/portal_invite/history", { token: admin.token });
        assert.equal(h2.items[0].action, "restore");
        assert.equal((await call("/api/admin/email-templates/portal_invite/history", { token: tech.token })).status, 403);
        assert.equal((await call("/api/admin/email-templates/nothing/history", { token: admin.token })).status, 400);
    });

    await test("resetting goes back to the built-in wording, is recorded in the history and the audit log, and a second reset is harmless", async () => {
        const res = await call("/api/admin/email-templates/portal_invite", { method: "DELETE", token: admin.token });
        assert.equal(res.status, 200);
        const back = await res.json();
        assert.deepEqual([back.customized, back.format, back.subject === back.defaultSubject], [false, "text", true]);
        const h = await json("/api/admin/email-templates/portal_invite/history", { token: admin.token });
        assert.equal(h.items[0].action, "reset");
        assert.equal((await call("/api/admin/email-templates/portal_invite", { method: "DELETE", token: admin.token })).status, 200);
        const p = await person("afterreset");
        assert.match(decoded((await invite(p)).raw), /You have been invited to the customer portal/);
        await q(`DELETE FROM portal_accounts WHERE id = $1`, [p.id]);
        const actions = (await q(`SELECT action FROM audit_events WHERE action LIKE 'email_template.%'`)).rows.map((r) => r.action);
        for (const a of ["email_template.update", "email_template.reset"]) assert.ok(actions.includes(a), a);
    });

    /* ------------------------------ the frame ------------------------------ */
    console.log("the shared frame");
    await test("every email is wrapped in one frame: text and HTML parts, Branding's colour and logo, the company details", async () => {
        await q(`INSERT INTO branding_settings (id, primary_color, logo_light_url) VALUES (1, '#0a7d33', 'https://cdn.example.test/logo.png')`);
        await q(`INSERT INTO company_profile (id, name, address1, phone) VALUES (1, 'Acme IT Ltd', '1 High Street', '+1 555 0100') ON CONFLICT (id) DO UPDATE SET address1 = '1 High Street', phone = '+1 555 0100'`);
        const p = await person("framed");
        const mail = await invite(p);
        const raw = decoded(mail.raw);
        assert.match(raw, /multipart\/alternative/);
        assert.match(raw, /Content-Type: text\/plain[\s\S]*Hello framed Person,/);
        const html = htmlPart(mail.raw);
        for (const part of ["#0a7d33", "https://cdn.example.test/logo.png", "1 High Street"]) assert.ok(html.includes(part), part);
        await q(`DELETE FROM portal_accounts WHERE id = $1`, [p.id]);
    });

    await test("the frame is edited in one place: signature and footer note appear in every email, the preview shows them, bad input is refused", async () => {
        const res = await call("/api/admin/email-frame", { method: "PUT", token: admin.token, body: { enabled: true, accentColor: "#112233", signature: "Warm regards, the Acme team", footerNote: "You receive this because you asked us for help.", headerHtml: '<div>{{org_name}}<script>1</script></div>' } });
        assert.equal(res.status, 200);
        const f = await res.json();
        assert.equal(f.effective.accent, "#112233");
        assert.ok(!/script/.test(f.saved.headerHtml));
        const pre = await json("/api/admin/email-frame/preview", { method: "POST", token: admin.token, body: { signature: "Draft signature" } });
        assert.match(pre.html, /Draft signature/);
        const p = await person("sig");
        const mail = await invite(p);
        assert.match(decoded(mail.raw), /Warm regards, the Acme team/);
        assert.match(htmlPart(mail.raw), /#112233/);
        for (const bad of [{ accentColor: "red" }, { logoUrl: "javascript:alert(1)" }, { signature: "x".repeat(1001) }]) assert.equal((await call("/api/admin/email-frame", { method: "PUT", token: admin.token, body: bad })).status, 400);
        assert.equal((await call("/api/admin/email-frame", { method: "PUT", token: tech.token, body: {} })).status, 403);
        assert.equal((await call("/api/admin/email-frame", { token: tech.token })).status, 403);
        await q(`DELETE FROM portal_accounts WHERE id = $1`, [p.id]);
    });

    await test("with the frame switched off an unedited email goes out as plain text, exactly as before", async () => {
        await call("/api/admin/email-frame", { method: "PUT", token: admin.token, body: { enabled: false } });
        const p = await person("plain");
        const mail = await invite(p);
        const raw = decoded(mail.raw);
        assert.ok(!/text\/html/.test(raw), "no HTML part");
        assert.match(raw, /Hello plain Person,/);
        await q(`DELETE FROM portal_accounts WHERE id = $1`, [p.id]);
        const reset = await call("/api/admin/email-frame", { method: "DELETE", token: admin.token });
        assert.equal(reset.status, 200);
        assert.equal((await reset.json()).saved.enabled, true);
    });

    await test("a test email is sent in the frame with a note that it is a test; the actions are audited", async () => {
        const before = sink.mails.length;
        const r = await json("/api/admin/email-templates/ticket_closed/test", { method: "POST", token: admin.token, body: { to: "me@example.test" } });
        assert.equal(r.ok, true, r.message);
        const mail = sink.mails[before];
        assert.match(decoded(mail.raw), /Subject: \[Test\] .*Closed: Printer offline in reception/);
        assert.match(htmlPart(mail.raw), /This is a test with sample values/);
        const actions = (await q(`SELECT action FROM audit_events WHERE action LIKE 'email_frame.%' OR action = 'email_template.test'`)).rows.map((x) => x.action);
        for (const a of ["email_frame.update", "email_frame.reset", "email_template.test"]) assert.ok(actions.includes(a), a);
    });

    /* ------------------------------ ticket emails ------------------------------ */
    console.log("ticket email automations");
    const box = "support@example.test";
    await q(`INSERT INTO support_mailbox (organization_id, enabled, source, mailbox_address) VALUES ($1, true, 'imap', $2)`, [org, box]);
    let n = 900000 + (stamp % 90000);
    const requester = `req-${stamp}@customer.example.test`;
    const contact = (await q(`INSERT INTO contacts (organization_id, name, email) VALUES ($1,'Rita Requester',$2) RETURNING id`, [org, requester])).rows[0].id;
    const newTicket = async (extra = {}) => {
        const id = uuid();
        await q(`INSERT INTO tickets (id, organization_id, ticket_number, subject, status, priority, requester_contact_id, client_id, assignee_user_id) VALUES ($1,$2,$3,$4,'open','normal',$5,$6,$7)`,
            [id, org, ++n, `GC Engine ticket ${n}`, contact, extra.client === null ? null : client, extra.assignee ?? null]);
        return { id, number: n };
    };
    const matrix = async (scope) => json(`/api/admin/ticket-emails${scope ? `?scope=${scope}` : ""}`, { token: admin.token });
    const rule = (m, e) => m.events.find((x) => x.event === e);
    const setRule = (event, body, token = admin.token) => call(`/api/admin/ticket-emails/${event}`, { method: "PUT", token, body });
    const notes = async (id) => (await q(`SELECT body FROM ticket_activity WHERE ticket_id = $1 AND author = 'Email' ORDER BY created_at`, [id])).rows.map((r) => r.body);
    const reply = (id, notify = true) => call(`/api/tickets/${id}/reply`, { method: "POST", token: tech.token, body: { body: "We fixed it.", notifyCustomer: notify } });
    const setStatus = (id, status) => call(`/api/tickets/${id}`, { method: "PATCH", token: tech.token, body: { status } });

    await test("the matrix lists every event with defaults equal to today's behaviour and a template for each", async () => {
        const m = await matrix();
        assert.deepEqual(m.events.map((e) => e.event), ["received", "reply", "resolved", "closed", "assigned", "group_assigned"]);
        assert.deepEqual(m.events.map((e) => [e.event, e.rule.enabled, e.source]), [["received", false, "default"], ["reply", true, "default"], ["resolved", false, "default"], ["closed", false, "default"], ["assigned", false, "default"], ["group_assigned", false, "default"]]);
        assert.equal(rule(m, "reply").rule.toRequester, true);
        assert.deepEqual(m.templates.map((t) => t.key), ["ticket_received", "ticket_reply", "ticket_resolved", "ticket_closed", "ticket_assigned", "ticket_group_assigned"]);
        assert.equal((await call("/api/admin/ticket-emails", { token: tech.token })).status, 403);
        assert.equal((await call("/api/admin/ticket-emails")).status, 401);
    });

    await test("with nothing configured: a reply with Notify the customer is emailed, and resolving or closing sends nothing", async () => {
        const t = await newTicket();
        const before = sink.mails.length;
        assert.equal((await reply(t.id)).status, 201);
        const mail = await waitFor(() => sink.mails[before]);
        assert.match(mail.to[0], new RegExp(requester));
        const raw = decoded(mail.raw);
        assert.match(raw, new RegExp(`Subject: Re: GC Engine ticket ${t.number} \\[#${t.number}\\]`));
        assert.match(raw, /We fixed it\.\r\n\r\n[^\r]*eng-tech/);
        assert.match(htmlPart(mail.raw), /We fixed it\./);
        // no note on the ticket about a held-back email: nothing was held back
        assert.ok(!(await notes(t.id)).some((b) => /not sent/.test(b)));
        const after = sink.mails.length;
        await reply(t.id, false);
        await setStatus(t.id, "resolved");
        await setStatus(t.id, "closed");
        await quiet();
        assert.equal(sink.mails.length, after, "no reply without the tick, nothing on resolve or close");
        assert.deepEqual((await notes(t.id)).filter((b) => /not sent/.test(b)), []);
    });

    await test("switching the reply email off keeps it inside the ticket and says so on the ticket; switching it on again restores it", async () => {
        assert.equal((await setRule("reply", { enabled: false, toRequester: true, templateKey: "ticket_reply" })).status, 200);
        const t = await newTicket();
        const before = sink.mails.length;
        const res = await reply(t.id);
        assert.equal(res.status, 201);
        const body = await res.json();
        assert.equal(body.emailed.sent, false);
        assert.match(body.emailed.reason, /"Reply sent" is switched off/);
        await quiet();
        assert.equal(sink.mails.length, before);
        assert.ok((await notes(t.id)).some((b) => /Email not sent: "Reply sent" is switched off in Administration > Ticket emails/.test(b)));
        assert.equal(rule(await matrix(), "reply").source, "global");
        assert.equal((await setRule("reply", { enabled: true, toRequester: true, templateKey: "ticket_reply" })).status, 200);
        await reply(t.id);
        await waitFor(() => sink.mails.length > before);
    });

    await test("the reply recipient set: requester only, extra addresses only, or none (refused)", async () => {
        const t = await newTicket();
        let before = sink.mails.length;
        await setRule("reply", { enabled: true, toRequester: false, extraAddresses: ["copy@example.test"], templateKey: "ticket_reply" });
        const res = await (await reply(t.id)).json();
        assert.equal(res.emailed.sent, false);
        await waitFor(() => sink.mails.length > before);
        assert.match(sink.mails[before].to[0], /copy@example\.test/);
        assert.ok(!sink.mails.slice(before).some((m) => m.to[0].includes(requester)), "the requester was not written to");
        assert.equal((await setRule("reply", { enabled: true, toRequester: false, templateKey: "ticket_reply" })).status, 400);
        before = sink.mails.length;
        await setRule("reply", { enabled: true, toRequester: true, extraAddresses: ["copy@example.test"], templateKey: "ticket_reply" });
        await reply(t.id);
        await waitFor(() => sink.mails.length >= before + 2);
        const to = sink.mails.slice(before).map((m) => m.to[0]).join(" ");
        assert.ok(to.includes(requester) && to.includes("copy@example.test"));
        await call("/api/admin/ticket-emails/reply", { method: "DELETE", token: admin.token });
        assert.equal(rule(await matrix(), "reply").source, "default");
    });

    await test("closed and resolved: off sends nothing; on sends the chosen template to the chosen recipients; each is its own switch", async () => {
        await setRule("closed", { enabled: true, toRequester: true, templateKey: "ticket_closed" });
        const t = await newTicket();
        let before = sink.mails.length;
        await setStatus(t.id, "resolved");
        await quiet();
        assert.equal(sink.mails.length, before, "resolved is still off");
        await setStatus(t.id, "closed");
        const mail = await waitFor(() => sink.mails[before]);
        assert.match(mail.to[0], new RegExp(requester));
        assert.match(decoded(mail.raw), new RegExp(`Subject: .*Closed: GC Engine ticket ${t.number} \\[#${t.number}\\]`));
        assert.ok((await notes(t.id)).some((b) => /Ticket closed email sent to /.test(b)));

        // resolved with another template and the assignee too
        await q(`UPDATE tickets SET assignee_user_id = $2, status = 'open' WHERE id = $1`, [t.id, tech.id]);
        await setRule("resolved", { enabled: true, toRequester: true, toAssignee: true, templateKey: "ticket_closed" });
        before = sink.mails.length;
        await setStatus(t.id, "resolved");
        await waitFor(() => sink.mails.length >= before + 2);
        const got = sink.mails.slice(before).map((m) => m.to[0]).join(" ");
        assert.ok(got.includes(requester) && got.includes(tech.email.toLowerCase()), got);
        assert.match(decoded(sink.mails[before].raw), /Closed: GC Engine ticket/, "the picked template is used");

        // a status that does not change sends nothing
        before = sink.mails.length;
        await setStatus(t.id, "resolved");
        await quiet();
        assert.equal(sink.mails.length, before);
    });

    await test("an event an administrator switched off says so on the ticket; one nobody configured stays quiet", async () => {
        await setRule("closed", { enabled: false, toRequester: true, templateKey: "ticket_closed" });
        const t = await newTicket();
        const before = sink.mails.length;
        await setStatus(t.id, "closed");
        await quiet();
        assert.equal(sink.mails.length, before);
        const ns = await notes(t.id);
        assert.ok(ns.some((b) => /Email not sent: "Ticket closed" is switched off/.test(b)), ns.join("|"));
        const t2 = await newTicket();
        await call("/api/admin/ticket-emails/closed", { method: "DELETE", token: admin.token });
        await call("/api/admin/ticket-emails/resolved", { method: "DELETE", token: admin.token });
        await setStatus(t2.id, "resolved");
        await setStatus(t2.id, "closed");
        assert.deepEqual(await notes(t2.id), []);
    });

    await test("a ticket with no requester address records why nothing was sent", async () => {
        await setRule("closed", { enabled: true, toRequester: true, templateKey: "ticket_closed" });
        const t = await newTicket();
        await q(`UPDATE tickets SET requester_contact_id = NULL WHERE id = $1`, [t.id]);
        const before = sink.mails.length;
        await setStatus(t.id, "closed");
        await quiet();
        assert.equal(sink.mails.length, before);
        assert.ok((await notes(t.id)).some((b) => /no recipient with an email address/.test(b)));
        await call("/api/admin/ticket-emails/closed", { method: "DELETE", token: admin.token });
    });

    await test("assigned: goes to the technician the ticket is assigned to, never to the person who assigned it to themselves", async () => {
        await setRule("assigned", { enabled: true, toAssignee: true, templateKey: "ticket_assigned" });
        const t = await newTicket();
        let before = sink.mails.length;
        assert.equal((await call(`/api/tickets/${t.id}`, { method: "PATCH", token: tech.token, body: { assigneeUserId: admin.id } })).status, 200);
        const mail = await waitFor(() => sink.mails[before]);
        assert.match(mail.to[0], new RegExp(admin.email.toLowerCase()));
        assert.match(decoded(mail.raw), new RegExp(`Subject: Ticket #${t.number} assigned to you`));
        before = sink.mails.length;
        await call(`/api/tickets/${t.id}`, { method: "PATCH", token: tech.token, body: { assigneeUserId: tech.id } });
        await quiet();
        assert.equal(sink.mails.length, before, "self-assignment sends nothing");
        await call("/api/admin/ticket-emails/assigned", { method: "DELETE", token: admin.token });
    });

    await test("a customer's own setting wins over the global one, and removing it falls back", async () => {
        await setRule("closed", { enabled: true, toRequester: true, templateKey: "ticket_closed" });
        assert.equal((await setRule("closed", { scope: client, enabled: false, toRequester: true, templateKey: "ticket_closed" })).status, 200);
        const m = await matrix(client);
        assert.deepEqual([rule(m, "closed").source, rule(m, "closed").rule.enabled], ["customer", false]);
        assert.ok(m.overrides.some((o) => o.clientId === client && o.events.includes("closed")));
        const t = await newTicket();
        const other = await newTicket({ client: null });
        const before = sink.mails.length;
        await setStatus(t.id, "closed");
        await setStatus(other.id, "closed");
        await waitFor(() => sink.mails.length > before);
        await quiet();
        assert.equal(sink.mails.length, before + 1, "only the ticket of the customer without the override was emailed");
        assert.ok((await notes(t.id)).some((b) => /switched off .* for this customer/.test(b)));
        const gone = await (await call(`/api/admin/ticket-emails/closed?scope=${client}`, { method: "DELETE", token: admin.token })).json();
        assert.equal(rule(gone, "closed").source, "global");
        assert.equal((await setRule("closed", { scope: uuid(), enabled: true, toRequester: true, templateKey: "ticket_closed" })).status, 400);
        await call("/api/admin/ticket-emails/closed", { method: "DELETE", token: admin.token });
    });

    await test("the rules are checked and need the settings right; they are audited", async () => {
        assert.equal((await setRule("closed", { enabled: true, templateKey: "alert", toRequester: true })).status, 400);
        assert.equal((await setRule("closed", { enabled: true, toRequester: false, templateKey: "ticket_closed" })).status, 400);
        assert.equal((await setRule("sleeping", { enabled: false })).status, 400);
        assert.equal((await setRule("closed", { enabled: false }, tech.token)).status, 403);
        const actions = (await q(`SELECT action FROM audit_events WHERE action LIKE 'ticket_email.%'`)).rows.map((r) => r.action);
        for (const a of ["ticket_email.update", "ticket_email.reset"]) assert.ok(actions.includes(a), a);
    });

    await test("received: a ticket opened from the client portal is acknowledged when switched on, never when off; staff-made tickets are not", async () => {
        const PASS = "Correct-horse-9!";
        const email = `portal-ack-${stamp}@customer.example.test`;
        await q(`INSERT INTO portal_accounts (organization_id, client_id, email, name, role, status, password_hash) VALUES ($1,$2,$3,'Pia Portal','user','active',$4)`, [org, client, email, await bcrypt.hash(PASS, 4)]);
        const login = await call("/api/portal/auth/login", { method: "POST", body: { email, password: PASS } });
        const tok = (login.headers.getSetCookie?.() ?? []).map((c) => c.match(/^portal_token=([^;]*)/)?.[1]).find(Boolean);
        assert.ok(tok, "portal sign-in");
        const open = (subject) => call("/api/portal/tickets", { method: "POST", portal: tok, body: { subject, description: "Help" } });
        let before = sink.mails.length;
        assert.equal((await open("GC ack off")).status, 201);
        await quiet();
        assert.equal(sink.mails.length, before, "off by default");

        await setRule("received", { enabled: true, toRequester: true, templateKey: "ticket_received" });
        assert.equal((await open("GC ack on")).status, 201);
        const mail = await waitFor(() => sink.mails[before]);
        assert.match(mail.to[0], new RegExp(email));
        const raw = decoded(mail.raw);
        assert.match(raw, /Subject: .*We received your request \[#\d+\]/);
        assert.match(raw, /We have opened ticket #\d+ for you: GC ack on/);

        before = sink.mails.length;
        assert.equal((await call("/api/tickets", { method: "POST", token: tech.token, body: { subject: "GC staff made", clientId: client } })).status, 201);
        await quiet();
        assert.equal(sink.mails.length, before, "a ticket a technician opened is not acknowledged");
        await call("/api/admin/ticket-emails/received", { method: "DELETE", token: admin.token });
    });

    // ------------------------------------------------------------------ clean up
    await q(`DELETE FROM email_templates`);
    await q(`DELETE FROM email_template_versions`);
    await q(`DELETE FROM email_frame`);
    await q(`DELETE FROM ticket_email_rules`);
    await q(`DELETE FROM branding_settings`);
    for (const r of savedBranding) {
        const cols = Object.keys(r);
        await q(`INSERT INTO branding_settings (${cols.join(",")}) VALUES (${cols.map((_c, i) => `$${i + 1}`).join(",")})`, cols.map((c) => r[c]));
    }
    await q(`DELETE FROM support_mailbox`);
    for (const r of savedSupport) {
        const cols = Object.keys(r);
        await q(`INSERT INTO support_mailbox (${cols.join(",")}) VALUES (${cols.map((_c, i) => `$${i + 1}`).join(",")})`, cols.map((c) => r[c]));
    }
    await q(`DELETE FROM portal_accounts WHERE client_id = $1`, [client]);
    await q(`DELETE FROM portal_settings`);
    await q(`DELETE FROM contacts WHERE id = $1`, [contact]);
    await q(`DELETE FROM email_settings`);
    for (const r of savedMail) {
        const cols = Object.keys(r);
        await q(`INSERT INTO email_settings (${cols.join(",")}) VALUES (${cols.map((_c, i) => `$${i + 1}`).join(",")})`, cols.map((c) => r[c]));
    }
    sink.close();
    await cleanup();
    finish();
}

main().catch((e) => { console.error(e); process.exit(1); });
