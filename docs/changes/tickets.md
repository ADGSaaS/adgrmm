# Tickets: pop-out, inline edit, saved filters, escalation levels, People

Five changes to the service desk, built together. Each section says what changed, where it lives, how to check it step by step, and what is not proven.

## 1. Ticket conversation pop-out and a resizable reply box

What changed
- A **Pop out** button in the header of the ticket page opens the conversation in its own browser window (`/tickets/<id>/popout`). The window has no menus or sidebars: ticket number, title, status, priority, level badge, the conversation (replies, private notes, changes), and the reply box. It fetches the ticket and conversation again every 10 seconds while the window is visible, and straight away when you come back to it. **X** (top right) closes the window; a window not opened by the ticket page goes back to the ticket instead.
- The reply box can be resized: drag the grip above it (up makes it taller, down makes the conversation taller), use the Up/Down arrow keys on the grip, or press **Expand / Collapse**. A dragged height is remembered in the browser.
- The conversation, the reply box and the data hooks moved out of the 1900-line ticket page into `frontend/components/tickets/conversation.tsx` so the page and the pop-out share them.

Where: `frontend/components/tickets/conversation.tsx`, `frontend/app/(dashboard)/tickets/[id]/popout/page.tsx`, `frontend/app/(dashboard)/layout.tsx` (the pop-out path has no chrome, like `?popout=1`).

How to check
1. Open a ticket, click **Pop out**: a small window opens with the conversation and reply box.
2. Add a customer reply to that ticket from elsewhere (or reply from the main window). Within about 10 seconds it appears in the pop-out without a reload.
3. Type a reply in the pop-out and submit it: it appears in both windows.
4. Drag the grip above the reply box, then press Expand. Click X: the window closes and the main window is unaffected.

Not proven: browsers that block pop-up windows (the click is a user gesture, so this should be allowed). The live refresh is polling, not a push channel.

## 2. Change priority and assignee from the ticket list

What changed
- In the ticket list (table and phone cards) priority and assignee are dropdowns for people who hold `tickets.write`; others see the same pills as before. The change is shown at once and saved with `PATCH /api/tickets/:id`; if the server refuses it the old value comes back and a message says why.
- It uses the same route as the details screen, so the permission check (`tickets.write`) and the audit entry (`ticket.update`, with the priority and assignee) are the same. History on the ticket shows the change.
- Security fix on the same route: an assignee has to be a person of the ticket's own organization (a made-up id or someone from another organization is refused with 400).
- Dropdowns are native selects (keyboard and screen reader friendly). On a phone the card's title is the link and the dropdowns sit under it.

How to check
1. Tickets list: change a priority from the row. Reload: it stuck. Open the ticket: History shows it. Administration > Audit Logs shows `ticket.update`.
2. Change the assignee from the row; choose Unassigned.
3. Sign in as a user with only `tickets.read`: the row shows pills, not dropdowns.
4. At 375px width the cards show the two dropdowns under the title.

## 3. Saved views on the Tickets list

Root cause of "saved views are missing on tickets": the Views menu in the top bar belongs to the dashboard's device tables (`DashboardProvider`, kept in the browser's local storage) and is switched on only for `/` and `/customers` (`hasViews` in `top-bar.tsx`). Tickets had no saved state of that kind, and their filters are asked of the server. So tickets get their own views, kept on the server for each person (they follow you to any computer); the dashboard's menu is unchanged.

What changed
- **Filters** button (count of active filters) opens a panel: status (several), priority (several, so "medium or high" works), assignee, customer, tags, date range (created or updated), and "Escalated tickets only". The Whose tickets tabs, queue, SLA and the search box are part of a view too.
- **Views** menu next to it: save the current filters (name, "make it my default", "share with the team"), apply, update a view to the current filters, delete, and a built-in **Escalated tickets** entry. A star marks your default; the default is applied each time you open Tickets (unless a link such as a device or contact filter already narrowed the list).
- Views are per user. A shared view is read only for others, who can use it and make it their own default (the default is stored separately per person). Names are unique per person.
- API: `GET/POST /api/ticket-views`, `PATCH/DELETE /api/ticket-views/:id`. The list query takes `statuses`, `priorities`, `clientId`, `tags`, `createdFrom`, `createdTo`, `dateField`, `escalated`, `level` as well as the existing parameters.

How to check
1. Filters > tick Medium and High: the list shows only those. Views > Save the filters as a view, name it, tick "make it my default".
2. Reload the page: the view is applied ("Showing the view ..."). Show everything clears it.
3. Save another view as shared; sign in as someone else: it is listed as shared, can be applied, cannot be edited or deleted, and can be made their default.
4. Views > Escalated tickets shows only tickets above level 1.

Not proven: tags (a ticket has tags only when they came from an import or the demo data; there is no tag editor on the ticket yet), so the tag filter is only useful for those.

## 4. Escalation with levels (L1 > L2 > L3)

No Escalate button existed in the git history (searched `git log -S escalat`; only SLA breach escalation exists, which moves a ticket to a queue and is unchanged), so this is new.

What changed
- **Administration > Escalation** (new tab, needs `settings.read` to view and `settings.write` to change): turn escalation on; name two or three levels; map each level to a person, a group (the member with the fewest open tickets gets it) or a role (same rule), or to nobody (keeps the assignee); options: raise the priority one step on escalation, require a reason, email the new assignee. Per-customer overrides: a customer can have its own person or team for some levels; levels left out use the defaults.
- **Escalate** (ticket page header and a button in every list row) moves the ticket up one level: it reassigns to the level's person/team, optionally raises the priority, adds the private note `Escalated L1 to L2 by <name>: <reason>`, writes a history row (`ticket_escalations`) and change entries, records an audit entry (`ticket.escalate`) and emails the new assignee (skipped if they escalated it to themselves, if the setting is off, and in the public demo). The level badge shows on the ticket page, the list and the pop-out. An **Escalation** card on the ticket lists every move.
- **De-escalate** moves one level down (same rules, `ticket.deescalate`). The top level cannot be escalated further and level 1 cannot be lowered. Resolved or closed tickets cannot be moved.
- Permissions (Roles screen): `tickets.escalate` (granted to Admin and Operator by the migration) and `tickets.deescalate` (Admin; give it to team leads). Settings use the existing `settings.read`/`settings.write`.
- Email: template key `ticket.escalated` (Administration > Templates, "Ticket escalated (new assignee)") in `email-template-registry.ts`; it is sent through the existing "tickets" mailbox.
- The **Escalated tickets** filter is in the Views menu and the Filters panel (`escalated=1` on the API; `level=1..3` for one level).
- Data: `tickets.escalation_level` (default 1, so existing tickets are level 1), `ticket_escalation_config`, `ticket_escalation_levels`, `ticket_escalations`.

How to check
1. Administration > Escalation: switch on, name L1, L2, L3, send L2 to one person and L3 to another, tick "raise priority" and "reason required". Save.
2. On a ticket, Escalate: without a reason it is refused; with one the ticket moves to L2, its assignee changes, priority goes up, the private note and the Escalation card show it. The new assignee gets the email (if mail is set up).
3. Escalate again to L3; the third time is refused (highest level).
4. As a user with `tickets.escalate` but not `tickets.deescalate` the De-escalate button is absent; as a lead it works. At level 1 it is absent.
5. Give a customer its own L2 person; escalate one of its tickets: it goes to that person, other customers' tickets to the default.
6. Views > Escalated tickets lists the escalated tickets.

Not proven: the email has only been exercised through the template registry test (no mail server in the test environment). A team target picks the member with the fewest open tickets at that moment; there is no round robin memory.

## 5. People of a customer

What changed
- **People** panel on the customer page (open a customer in Customers): the contact list plus requesters its tickets already have (from the mailbox address book and the portal), with a search box, the number of tickets and open tickets per person (matched by contact link or email, linking to the tickets list filtered to that person), role, phone, and add / edit / remove (`customers.write`). A requester only tickets know is marked "From tickets" with an **Add to people** button. Removing a person keeps their tickets.
- API: `GET/POST /api/customers/:client/people`, `PATCH/DELETE .../people/:person` (`:client` is an id or the customer's name). People are the existing `customer_contacts`, so the customer form's contact list and the portal invitations see the same people. The first person added becomes the main contact; one main contact at most; an email can be on a customer's list only once. 50 people per customer, as before.
- The requester picker on the new-ticket form (and on the ticket's requester row) autocompletes: type a name or an email; people from earlier tickets are offered too (choosing one adds them to the list); a typed email with no match offers "Add ... as a new person". Adding a person by email through `POST /api/ticket-contacts` works as before.

How to check
1. Customers > open a customer > People: add a person with an email, edit the role, remove one.
2. Create a ticket for that customer with the person as requester; the ticket count goes up.
3. In a ticket created by email or the portal (or from the Tickets list with a contact), the requester appears under "From tickets" after a reload; Add to people turns it into a person and keeps the count.
4. New ticket > choose the customer > Choose a person: type the first letters of an email; type a new address and use "Add ... as a new person".

## Tests

- `backend/test/tickets-core.cjs` (no database): level rules, per-customer override resolution, priority step, note wording, team pick, settings validation, saved view and list filter validation, person validation, demo-mode and audit classification of every new route, permission keys and the template.
- `backend/test/tickets-http.e2e.cjs` (real sign-in): permissions for escalate and de-escalate, settings, reason rule, L1>L2>L3 and the limits at both ends, the per-customer override, Escalated filter, inline edit with audit and the organization check, saved views (default, shared, unique names, other organization), people (add, search, counts, from tickets, promote, remove, picker, the email route).
- Both are in `.github/workflows/backend-tests.yml`.

## Known leftovers

- The Tags filter has no tag editor to go with it.
- Escalation does not yet appear as a workflow trigger or webhook event of its own (a `ticket.updated` webhook with the change is sent).
- The customer form still has its own contact list section; it saves the whole list, so a form opened before a person was added elsewhere would remove that person on save (the form's existing behaviour).
