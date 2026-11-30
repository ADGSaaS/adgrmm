# Unified email templates and ticket email automations

Branch `feat-templates`. Owner decision: all email templates look like one family, and MSP admins can change them at will. Nobody but the MSP changes the look of their emails, so everything here is a system the MSP edits; nothing an MSP already customised is overwritten.

## What changed

1. **One template engine and one registry.** Every email the RMM sends by itself is a registry entry (`backend/src/templates/email-template-registry.ts`) with a stable key, name, description, when it is sent, recipient, mailbox purpose, subject, body, and the variables with sample values. All of them render through `EmailTemplatesService.render()` into a plain text part and an HTML part. A feature adds an email by appending one entry to `EMAIL_TEMPLATES`; the new `area` and `recipient` fields are optional (the area is worked out from the key when missing).
2. **One shared frame** (logo, accent colour, header, signature, company details, footer note) around every email, edited once in Administration > Templates > Shared frame. Logo and accent colour default to Branding, name and address to the company profile, header and footer HTML to Branding's Email Header and Footer when the MSP wrote their own (the stock text is ignored).
3. **Admin page** (Administration > Communications > Templates > Email templates): emails grouped by area (Tickets, Billing, Reports, Alerts, Accounts, System), plain text or HTML editor with a variable insertion helper, unknown variables flagged, live preview (the real email in a sandboxed frame, and the plain text part), send a test to yourself, reset one template, version history with who and when (and "use this version"), and the shared frame editor.
4. **Ticket emails** (Administration > Advanced > Ticket emails): a grid of event x recipient for received, reply sent, resolved, closed and assigned. Each event has its own switch, recipients (requester, assignee, extra addresses), and template (any of the five ticket templates). A customer can have settings of their own that override the global ones.
5. Safety: variable values are HTML-escaped; stored HTML is cleaned by an allow-list sanitiser (no scripts, handlers, frames, forms, styles, `javascript:`/`data:` links) when saved and again after the values are filled in (so a link made from a value is checked too); unknown variables render empty and cannot be saved.

## Preserving what MSPs already customised

- Only overrides are stored (`email_templates`); a template without a row uses the built-in wording, so a change to a default never touches a saved one.
- The migration `20261130_templates_engine` only adds columns and tables. Existing rows keep their text and get `body_format = 'text'`; each becomes version 1 of its history (`baseline`). A plain text wording keeps working exactly: it is rendered to HTML paragraphs, and its plain text part is the same text as before.
- Nothing is sent that was not sent before, except that emails now also carry an HTML part inside the frame. To get the old plain-only emails back, switch the frame off (Shared frame > "Wrap emails in the frame"); unedited emails then go out as plain text exactly as before.

## Inventory of every email

| Key | Area | Sent when | Recipient | Mailbox |
| --- | --- | --- | --- | --- |
| `portal_invite` | Accounts | A customer's person is invited to the portal | That person | invites |
| `portal_reset` | Accounts | Portal password reset requested | That person | password resets |
| `alert` | Alerts | Alert opens, reminds, resolves, or channel test | Email notification channel | alerts |
| `expiry_notice` (new) | Alerts | Asset records about to expire (30, 7, 1 days) | Email notification channels | alerts |
| `web_monitor` (new) | Alerts | A certificate, domain or DNS monitor fails or recovers | Email notification channels | alerts |
| `invoice` | Billing | An invoice or quote is emailed | Customer billing contact | reports |
| `report_delivery` (new) | Reports | A scheduled report or Send now | Schedule recipients | reports |
| `ticket_received` (new) | Tickets | Ticket arrives by email or portal (off by default) | Requester | tickets |
| `ticket_reply` (new) | Tickets | Technician replies with Notify the customer (on, as before) | Requester | tickets / support mailbox |
| `ticket_resolved` (new) | Tickets | Status becomes Resolved (off by default) | Requester, assignee, extras | tickets |
| `ticket_closed` (new) | Tickets | Status becomes Closed (off by default) | Requester, assignee, extras | tickets |
| `ticket_assigned` (new) | Tickets | Ticket assigned to a technician (off by default) | Assignee | tickets |
| `visit_tech`, `visit_customer` | Tickets | A visit is booked, changed or cancelled | Technicians, customer contact | tickets |
| `survey_request`, `survey_low_score` | Tickets | After resolve/close; low score | Requester, chosen staff | tickets, alerts |
| `chat_transcript` (new) | Tickets | A chat with support ends | The person who chatted | tickets |
| `sla_escalation` (new) | Tickets | SLA warning or breach | Staff chosen in the SLA policy | alerts |
| `backup_notice` (new) | System | A backup finishes, when the server's SMTP_TO environment is set | The operator address | server environment |

Not sent by the RMM (so no template): staff user invites and password reset emails do not exist yet (roadmap), two-factor codes are app based, warranty mails do not exist, and the endpoint backup and Microsoft 365 features send no email. The raw SMTP "test connection" message from Administration > SMTP is a diagnostic and stays plain. The backup notice uses the operator's SMTP environment rather than the Email settings (as before) and gets the template and frame, but its sending is unchanged.

## Ticket email defaults (today's behaviour)

Before this change the system emailed the requester only when a technician replied with Notify the customer ticked. That is the default now: Reply sent is on to the requester, everything else is off. Surveys keep their own settings (Surveys tab), SLA escalations stay in the SLA policy. Received is sent for tickets that arrive by email or from the client portal, not for tickets a technician opens. Assigned is not sent when someone assigns a ticket to themselves.

When a setting holds an email back, the ticket's history gets a note ("Email not sent: ... is switched off in Administration > Ticket emails"). For an event nobody has configured (still on its default, off) nothing is written, so the timelines of existing installs do not change. When an email is sent, the history says to whom.

## How to test it (step by step)

1. Open Administration > Communications > Templates, choose "Email templates". The list on the left is grouped by area. Click "Shared frame (all emails)", set a signature and a footer note, check the preview, Save.
2. Click "Customer portal invitation". Switch "Written as" to HTML, edit the text, click a variable chip to insert it. Type a made-up variable such as `{{nope}}`: it is flagged and Save is disabled; remove it. Enter your address in "Send a test to" and press Send test: the email arrives in the frame with a test note.
3. Paste `<script>alert(1)</script>` into the HTML and press Save: the page says markup was removed, and the script is gone when it reloads.
4. Open History: each save is listed with who and when; "Use this version" loads an older one into the editor. Press "Use built-in wording" to reset; the history keeps the old text.
5. Open Administration > Advanced > Ticket emails. Check that only "Reply sent" is on. Turn on "Ticket closed" (requester ticked), Save, close a test ticket: the requester gets the email and the ticket history says it was sent. Switch it off and close another: no email, and the history says it was switched off.
6. Pick another customer under "Settings for", turn Closed off for them only and save; closing their ticket sends nothing, closing another customer's still does. "Use default" removes the override.
7. Turn on "Ticket received", open a ticket from the client portal (or send an email to the support mailbox): the acknowledgement arrives with the ticket number in the subject.
8. Look at the page at 375 px wide: the Ticket emails grid scrolls sideways inside its box; the Templates page stacks the list above the editor.

## Tests

- `backend/test/email-html.cjs`: escaping, sanitiser (script, handlers, forms, iframes, styles, `javascript:`/`data:` links, split-scheme tricks), frame, every registered template renders with its sample data in both formats with and without the frame and has no leftover variable, ticket email defaults, precedence and validation.
- `backend/test/templates-engine-http.e2e.cjs`: preservation of a pre-existing customised wording across the migration (and that it is still what is sent), areas, HTML saving and cleaning, escaping in sent HTML, history and restore, reset, frame (shared across emails, switched off = plain text as before), audit events, permissions, and every ticket email event and recipient: sent or held back, timeline notes, per-customer override, defaults equal to before.
- `backend/test/templates-http.e2e.cjs` (existing) adjusted: the preview now flags unknown variables instead of refusing; the sent alert is a multipart message.
- `backend/test/demo-mode-rules.cjs`: the templates, frame and ticket email settings can be read in the demo and every write is refused.
- Added to `.github/workflows/backend-tests.yml`.

## Decisions

- No new HTML sanitising dependency: a small allow-list sanitiser, tested against common bypasses, is used in `email-html.ts`.
- The frame lives in its own table with Branding as the fallback, rather than reusing Branding's header and footer fields alone, so the signature, details and footer note have a home and the stock Branding text does not leak into every email.
- Per-customer overrides were cheap for ticket emails (one `scope` column), so they exist there. Per-customer overrides of a template's wording were not built.
- The SMTP service only gained an optional `html` argument on `sendPlain` and `sendWithAttachment`; the signatures are otherwise unchanged. New email types register by appending to the registry (the tickets work can add `ticket.escalated` that way).

## Not proven / known limits

- Mail was only checked against a local test SMTP server; rendering in real clients (Outlook, Gmail, dark mode) was not checked.
- The Received, Resolved, Closed and Assigned emails are sent through the SMTP "tickets" mailbox (falling back to the alerts one). An install that sends only through a Microsoft (Graph) support mailbox has no SMTP login there, so these emails fail and the ticket history says why. The reply email still uses the support mailbox's own transport (Graph or SMTP) and is HTML only over SMTP; over Graph it stays plain text.
- Status changes made outside the ticket update path (the tray's "mark as solved", auto repair, a customer replying to a resolved ticket) do not send Resolved or Closed emails.
- The backup notice HTML goes out only where the operator's environment SMTP is set; it was not run end to end.
- Per-customer wording overrides and a CC list taken from the ticket (tickets have no CC list) do not exist; "Also copy to" takes fixed addresses.
