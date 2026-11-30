# Support mailbox: shared mailboxes (Microsoft Graph) and threaded ticket emails

Status: built and tested against a fake Microsoft server only. It has never run against real Microsoft 365.

## What changed

1. A third way to connect the support mailbox: **Shared mailbox / app-only (Microsoft Graph)**. A Microsoft 365 shared mailbox has no sign-in, so the existing sign-in mode cannot use it. In this mode an Entra app with application permissions reads and sends as the mailbox. The two existing modes (Microsoft 365 sign-in, IMAP login) are unchanged and still selectable.
2. Ticket emails now form one conversation in the customer's mail program: every mail the system sends has its own Message-ID and continues the thread with In-Reply-To and References, and inbound replies are matched to the ticket by those headers first.

## Settings added (Administration, Support mailbox)

Tenant ID, client ID, client secret (sealed at rest like the other secrets), shared mailbox address, folder to read (default inbox), an optional folder to move handled mail to (otherwise it is marked as read), a "Test connection" button, and a "copy the people on the customer's email (CC)" switch that works in every mode (off by default).

## Microsoft admin steps

1. Entra admin center, App registrations, New registration, single tenant. No redirect URI.
2. API permissions, add Microsoft Graph **Application** permissions **Mail.ReadWrite** and **Mail.Send**, then Grant admin consent. (Skip this if you use RBAC for Applications below.)
3. Certificates and secrets, new client secret, copy the **Value**.
4. Copy the tenant ID, client ID and the shared mailbox's primary address into the settings page.
5. **Limit the app to the shared mailbox.** Without this the app can read every mailbox in the tenant. In Exchange Online PowerShell use one of these (changes can take up to an hour to apply):

Option A, Exchange RBAC for Applications (current method; do not also grant Mail.* in Entra, those grants are tenant wide):

```powershell
Connect-ExchangeOnline
New-ServicePrincipal -AppId <client-id> -ObjectId <enterprise-app-object-id> -DisplayName "ADG RMM"
New-ManagementScope -Name "ADG RMM shared mailbox" -RecipientRestrictionFilter "PrimarySmtpAddress -eq 'shared@yourdomain.com'"
New-ManagementRoleAssignment -App <enterprise-app-object-id> -Role "Application Mail.ReadWrite" -CustomResourceScope "ADG RMM shared mailbox"
New-ManagementRoleAssignment -App <enterprise-app-object-id> -Role "Application Mail.Send" -CustomResourceScope "ADG RMM shared mailbox"
Test-ServicePrincipalAuthorization -Identity <enterprise-app-object-id> -Resource shared@yourdomain.com
```

Option B, ApplicationAccessPolicy (older, still works; needs a mail-enabled security group):

```powershell
Connect-ExchangeOnline
New-DistributionGroup -Name "ADG RMM mailboxes" -Alias adgrmm-mailboxes -Type Security
Add-DistributionGroupMember -Identity adgrmm-mailboxes -Member shared@yourdomain.com
New-ApplicationAccessPolicy -AppId <client-id> -PolicyScopeGroupId adgrmm-mailboxes@yourdomain.com -AccessRight RestrictAccess -Description "ADG RMM: shared mailbox only"
Test-ApplicationAccessPolicy -Identity shared@yourdomain.com -AppId <client-id>
Test-ApplicationAccessPolicy -Identity someone-else@yourdomain.com -AppId <client-id>
```

6. In the settings press **Test connection**. It checks: the app signs in (client credentials, scope `https://graph.microsoft.com/.default`), the mailbox and folder can be opened, the permissions named in the token, and, best effort, whether the app can open other mailboxes (it tries a mailbox you name, other people it is allowed to list, or a made-up address; a refusal means the limit works, success is a warning, and "could not tell" is also a warning). Then turn the mailbox on. Turning on runs the same test and is refused if it fails.

Errors are shown in plain words: wrong or expired secret, unknown app or tenant, admin consent missing, mailbox not found, access denied (consent or policy), throttling (HTTP 429, with the Retry-After time; short waits up to 20 seconds are retried, longer ones wait for the next check), and an expired token (a new one is fetched once and the check continues).

## How it works

* Reading: every minute a Graph delta query on the chosen folder lists only what is new or changed. Pages are followed, the saved delta link is only advanced when every message was handled, an expired link (HTTP 410) restarts safely, and links that do not point to Graph are never followed with the token. Each new message is downloaded as raw MIME (`/messages/{id}/$value`) and goes through the same ingestion code as IMAP mail, so tickets, requesters, skip rules (own mail, bounces, automatic replies, lists), per-sender limits and attachments behave identically. Mail received before the mailbox was turned on is left alone. Attachments and inline images behave as in IMAP mode: they are named in the ticket text, not stored (that is how the existing pipeline works).
* Sending: replies go out as the shared mailbox.
* Threading: see below.

## Threading

* Each outbound ticket reply gets a Message-ID (`adg.t<ticket>.<random>@<mailbox domain>`), saved in `email_messages`. In-Reply-To is the newest saved message of the ticket (sent or received) and References is the first message of the ticket (the root) plus the newest nine, oldest first. The subject keeps the existing style `Re: title [#1234]`.
* Inbound mail is matched in this order: In-Reply-To and References against saved Message-IDs, then the `[#1234]` subject tag, then it becomes a new ticket. A header match is accepted only if the sender is a participant of that ticket (its requester, portal or tray requester, or anyone on the From, To or Cc of its saved mails). A forged In-Reply-To from a stranger is ignored and falls back to the subject rule.
* Cc: with the switch on, the people who were on the customer's latest email are copied, listed once, never the recipient or the mailbox.
* SMTP and IMAP mode: nodemailer headers. Delegated Microsoft sign-in mode: raw MIME through `/me/sendMail` (the JSON form cannot carry In-Reply-To), falling back to the plain JSON form if Microsoft refuses the MIME. Graph app-only mode: the MIME is saved as a draft (`POST /users/{mailbox}/messages` with base64 MIME), which returns the Message-ID Exchange will use, and then sent (`/messages/{id}/send`). The other way to thread through Graph, `createReply` on the original message, needs the original to still be in the mailbox, so it was not used.

## Tester steps

1. Do the Microsoft admin steps above. Choose the Graph mode, fill in the fields, Save, Test connection, Turn on.
2. Send an email with an attachment from a personal address to the shared mailbox. Within a minute or two a ticket appears and the message is marked as read (or moved to your chosen folder).
3. Reply to the ticket as staff with "email the customer". The mail arrives from the shared mailbox with subject `Re: ... [#n]`. Answer it, answer again, reply again: all messages must sit in one conversation in your mail program, and your answers must land on the same ticket.
4. Send an email from a third address that quotes the thread but is not on the ticket: it must become its own ticket.
5. Run the Test connection step with the "another mailbox" field filled in with a mailbox the app should not reach: expect no warning once the policy has applied.
6. Repeat step 3 with IMAP mode and with the Microsoft 365 sign-in mode to check threading there.

## Not proven

* Nothing was run against real Microsoft. The fake server in `backend/test/fake-graph.cjs` follows Microsoft's documentation, but behaviours that differ in real life (for example whether Exchange keeps our Message-ID, how the folder filter on delta queries behaves, throttling headers, how soon a policy applies) are unconfirmed. If Exchange rewrites the Message-ID, the subject tag still threads replies.
* In delegated sign-in mode the Message-ID we generate is saved but cannot be read back from Microsoft.
* The scope check on Test connection is a best effort and can say "could not tell".
* Subject-tag matching (the existing rule) is unchanged and does not require the sender to be a participant: anyone who knows a ticket number can add a reply to it. Only the new header rule checks the sender.
* A message that fails to be turned into a ticket stops the saved reading position from advancing, so it is retried every minute (already handled messages are skipped).
* Tests: `backend/test/support-mailbox-graph.cjs` (new) and `backend/test/support-mailbox.cjs`, both added to the backend test workflow. The settings screen was checked with the TypeScript compiler, lint and a production build, not in a browser.
