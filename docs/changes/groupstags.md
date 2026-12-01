# Groups as assignment teams, and ticket tags

Two changes to the service desk, from a tester's questions:

- "Any way to make groups of users, so my techs are IT Support, and another group of techs is Design Technology? When we triage we assign to the Design Technology group and it shows up in their filter."
- "I am not seeing a way to tag tickets, even though the filter asks for tags."
- "Are these groups tied to filters and ticket assignment?"

## The answer to "are these groups tied to filters and ticket assignment?"

Yes, from this change on. The groups in **Administration > Groups** were permission groups only. They are now also **teams**: a ticket can be assigned to a group instead of (or as well as) a person, and the group's members find those tickets in their own filters. It is the same group, not a second concept: the members, the name and the permissions you already set up are what the ticket screens use. Nothing about a group's permissions changes.

- **Assign** a ticket to a group from the ticket page, the ticket list (the assignee dropdown now has People and Groups), the new ticket form, a workflow rule, or an escalation level that targets a group.
- **Filter**: Tickets > Team (a dropdown with *Any team*, *My groups*, one entry per group, *No team*), Filters panel > Team, and the **Views** menu has built-in entries *Assigned to my groups* and *Unassigned in my groups*. Combined with the **Unassigned** tab, picking a team shows what is still waiting in that team ("Unassigned within group X").
- **My tickets** can include the tickets waiting for your groups. Off by default, switched on per person (Filters > "My tickets also include tickets waiting for my groups").
- **Notification**: when a ticket is handed to a group the members are told, as Administration > Ticket emails says: *In-app notice only* (default), *Email all members*, or *Off*.

## What changed

### Teams

- A ticket has a nullable **assigned group** (`tickets.assigned_group_id`) beside its assignee. Migration `20261201_groupstags_assignment_and_tags` (additive; deleting a group takes its tickets out of the team and never deletes a ticket).
- **The rule** (decided, documented here): a person and a team are separate fields, and an edit changes only the field it names.
  - Picking a ticket up (**Assign to me**, or choosing a person) keeps the team on the ticket. The ticket then shows the person, with the team badge beside them.
  - A ticket handed to a group with no person shows as `IT Support (unassigned)` everywhere (list and ticket page).
  - Choosing a group in the list dropdown hands the ticket to the team and clears the person (it waits for someone to take it). On the ticket page the Assignee and Team rows are two fields, so you can set both.
  - Choosing *Unassigned* in the list dropdown clears both.
- **Visibility**: a person limited to some customers also sees tickets handed to a group they are in (the same way they already see tickets assigned to them). Everyone else's visibility is unchanged. Viewing a team's tickets uses the same ticket access rules as before (customer scope, `tickets.read`); a user outside the group still sees a ticket if they could see it otherwise.
- **Filters** (API `GET /api/tickets`): `group=mine|none|<group id>`, combined with `assignee=unassigned` for "waiting in the team". `assignee=me` includes the team's waiting tickets only for a person who chose it (`PUT /api/ticket-prefs {mineIncludesGroups}`); the Whose tickets counts follow the same choice. Saved views store `group` (and `tagMatch`), so views and a view set as "my default" can be team views.
- **Notifications**: `ticket_notices` (the notices shown at the top of the Tickets list) for each member except the person who made the change, and optionally an email through the existing ticket email system: new event **Ticket assigned to a team** (`group_assigned`) in Administration > Ticket emails with the template **`ticket_group_assigned`** (Administration > Templates, "Ticket assigned to a team (its members)"). A three-way setting at the top of Ticket emails writes both the notice setting and the email rule. The ticket's history gets one line ("email sent to N of M people"), not one per member.
- **Escalation**: a level whose target is a group now hands the ticket to that group (the same field) and the member with the fewest open tickets takes it, as before. The history shows the team change and the team is notified per the setting above.
- **Workflows**: the *Assign the ticket* action can name a group.
- **Administration > Groups**: says groups are also assignment teams, shows each group's member count and open tickets (with how many are waiting for a person), and has a colour and a short description (200 characters).
- Audit: ticket updates record `assignedGroupId` and `tags`; group create/update record `color`; the notification setting is `ticket_group_settings.update`; the personal choice is `ticket_prefs.update`.

### Tags

- **Ticket page**: a Tags editor with chips, add and remove, and autocomplete from the organization's tags (type to see matches, Enter or a comma adds, a new tag is made on the spot).
- **Ticket list**: tags show as chips under the title (table and phone cards). The Filters panel's Tags control is now a multi-select with autocomplete, and a switch for *any of* / *all of*. It works from saved views. A link from Administration > Ticket tags (`/tickets?tag=...`) opens the list filtered.
- **New ticket form**: tags and an Assign to (People / Groups) control.
- **Administration > Ticket tags** (new tab): every tag with how many tickets and open tickets use it, a colour, rename, merge several tags into one, delete, add a tag with no tickets. Rename, merge and delete change every ticket that has the tag.
- API: `PUT /api/tickets/:id/tags {tags}` (`tickets.write`) replaces a ticket's tags; `tags` is also accepted by `POST /api/tickets` and `PATCH /api/tickets/:id`; `GET /api/ticket-tags?q=` lists tags with counts and colours (`tickets.read`, counted within what the person may see); `POST /api/ticket-tags`, `/rename`, `/merge`, `/delete` (`settings.write`).
- **Rules**: new tags are trimmed, single-spaced and lower case, 1 to 40 characters, starting with a letter or digit, no commas (the filter separates tags with commas); at most 20 tags on a ticket. A tag that is already on a ticket is kept exactly as stored whatever its spelling, so tags from an import or the demo data (`VIP`, long names) keep working: the filter is case blind and the editor does not duplicate them. History records tag changes (`tags: a, b -> a`).
- Data: `ticket_tags` is unchanged. A colour lives in the new `ticket_tag_defs` (per organization; a tag with no row is a plain tag).

## Step-by-step for the tester

1. **Groups**: Administration > Groups > New group "IT Support", add your techs, pick a colour, Save. Make "Design Technology" the same way (a person can be in both).
2. **Who is told**: Administration > Ticket emails, first card. Leave *In-app notice only*, or choose *Email all members* (needs the tickets mailbox set up).
3. **Assign to a team**: Tickets > New ticket. In *Assign to*, choose Design Technology under Groups. Create. The ticket page shows Team: Design Technology (unassigned).
4. **Triage from the list**: in the ticket list, open a row's assignee dropdown: People, then Groups. Choose a group: the badge appears under the dropdown.
5. **As a member of the team** (sign in as Design Technology tech): the Tickets list shows a notice "A ticket is waiting for Design Technology". Choose Tickets > Team > Design Technology, or Views > Assigned to my groups. Switch to the Unassigned tab with the same Team to see only what nobody has taken.
6. Open the ticket and press **Assign to me**. The Team stays on it; the list now shows your name with the team badge. It left the "waiting" lists.
7. Filters > tick "My tickets also include tickets waiting for my groups", then the My tickets tab: team tickets nobody has taken now show there too.
8. **Escalation to a group**: Administration > Escalation, make L2's target a group, escalate a ticket: it moves to that team and a member takes it.
9. **Tags**: open a ticket, type in Tags, press Enter. Add two or three tags. Tickets > Filters > Tags: pick two, switch between *any* and *all*. Save the filter as a view, reload, apply it.
10. **Tag administration**: Administration > Ticket tags: give a tag a colour (it shows on chips), rename one, tick two and Merge, delete one. Check the tickets changed.
11. As a user with only `tickets.read`: no tag editor, no team control (read only), the tag filter still works.

## Tests

- `backend/test/groupstags-core.cjs` (no database): assignment rule, team and tag filter SQL (bound parameters), notification mode, colour and description validation, tag normalisation and the "keep stored tags" rule, saved view validation, the template and its event, workflow assign to a group, demo-mode and audit classification.
- `backend/test/groupstags-http.e2e.cjs` (real sign-in): colour/description on groups, assignment on create and update (and refusing a group of another organization), the team list, the group filters (my groups, group X, none, unassigned within a group), picking up keeps the team, My tickets with and without the choice, saved views with a team, history and audit, notices for members (not the actor), the three notification modes and the email rule, access for a customer-limited person, escalation to a group, tag set/validation/permissions/organization, tag filter any/all, old mixed-case data, tag list counts within access, colour, rename, merge, delete, audit, permissions.
- `backend/test/templates-engine-http.e2e.cjs` was updated for the new ticket event and template.
- Both new tests are in `.github/workflows/backend-tests.yml`.

## Not proven / not done

- The email to team members was exercised only as far as "the recipients are worked out and the ticket says how many were sent". No mail server is in the test environment, so a real delivery has not been seen. The notice (in-app) path is fully tested.
- No bulk edit exists on the Tickets list, so there is no bulk add/remove of tags or bulk assign to a group; both would be new features of their own.
- The "Unassigned within group" filter is the Team filter plus the Unassigned tab (and a built-in view for "my groups"), not a separate dropdown entry.
- The ticket history shows a person's change as before (ids are not resolved to names for the assignee); the team and tag changes show names.
- A team badge colour is chosen freely (`#rrggbb`); the app does not check the contrast against the theme. The chips use a tinted background and the normal text colour.
- Round-robin or load-based pickup inside a team is not built: a person takes a ticket (Assign to me), or escalation picks the member with the fewest open tickets.
- The `/tickets?tag=` deep link applies one tag.
