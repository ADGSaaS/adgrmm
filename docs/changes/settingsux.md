# Settings pages in category tabs

Long settings pages are now split into **category tabs** under the page title, so each tab is about two screens or less instead of one long scroll.

## What it looks like

* A row of tabs under the page header (for example SMTP: Sending, Receiving, Domain authentication). One line of help under the row says what the open tab holds. On a phone the row scrolls sideways.
* The open tab is in the address as `?section=...` (`/administration?tab=smtp&section=receiving`), so a link or a reload lands on the same tab. The last tab used on each page is remembered in the browser (local storage; if it is blocked the page still works). With nothing in the address or memory the first tab opens.
* Tabs are real WAI-ARIA tabs (arrow keys, Home and End, one tab stop). A tab's content is built the first time it is opened and then **stays in the page, hidden**, so a half-edited form survives a trip to another tab and back. Nothing is saved or discarded by switching tabs.
* One Save per form stays outside the tabs, so it is never hidden behind a category (Branding, Security policies, Client portal, Single sign-on, Backups). Where a save belongs only to some tabs (Security policies, Client portal), the bar is shown on those tabs only, with a reminder if edits are waiting.
* Nothing about what a control does, its permission, its request or its label changed; blocks were only moved.

## Where it is used

Administration pages: SMTP, Branding, Security Policies, SSO, Agents, Secrets, Ticketing, Integrations, Ticket emails, Client Portal, Compliance, Backups. Account already had tabs; the policy, customer and alert editors already open as dialogs with their own section lists, so they were left alone.

Shared pieces: `frontend/components/section-tabs.tsx` (the component) and `frontend/lib/section-tabs.ts` (address and keyboard helpers, tested by `frontend/test/section-tabs.test.mjs`, which runs in the Backend tests workflow).

## Links

* `/administration?tab=<page>` links all still work. A link may add `&section=<tab>` to land on one tab (the Auto repair "Settings" link, the assets "switch" link and the Integrations "Manage webhooks" link do).
* The Administration page now also follows a `?tab=` link while it is already open (before, it read the address only when it first loaded), and drops `?section=` when you move to another page.
* The old in-page link `#webhooks` on the Integrations page now opens the Webhooks tab.
* Keys: smtp: sending, receiving, dkim. branding: colours, logos, login, emails, css. security_policies: passwords, signin, network, baselines. sso: provider, access, sessions. agents: installs, tray, repair, releases. secrets: application, database, security, email, agents (and other). ticketing: canned, presets, custom, general. integrations: overview, assets, webhooks. ticket_emails: events, teams. client_portal: address, content, people. backups: what, destinations, notifications, history. compliance: one key per area.

## Heights

Page height in pixels at 1280x800 desktop and 375x812 phone, dark theme. Measured in a real browser against a freshly migrated, empty database, so lists are short; pages that list many rows will be longer. "After" is the tallest tab. At 800 pixels a viewport, 2.5 viewports is 2000 and 2 is 1600.

| Page | Before desktop | Before phone | After desktop (tallest tab) | After phone | Tabs |
|---|---|---|---|---|---|
| Company | 1246 (1.6x) | 2149 | unchanged | unchanged | one or two screens, left as it is |
| Branding | 2618 (3.3x) | 4387 | **1122 (1.4x)** | 1797 | Colours, Logos and favicon, Login page, Emails, Custom CSS |
| Localization | 1074 (1.3x) | 2030 | unchanged | unchanged | one or two screens, left as it is |
| Support & Legal | 1288 (1.6x) | 1748 | unchanged | unchanged | one or two screens, left as it is |
| Users | 637 (0.8x) | 1008 | unchanged | unchanged | one or two screens, left as it is |
| Roles | 878 (1.1x) | 1232 | unchanged | unchanged | one or two screens, left as it is |
| Groups | 632 (0.8x) | 932 | unchanged | unchanged | one or two screens, left as it is |
| Customer access | 468 (0.6x) | 720 | unchanged | unchanged | one or two screens, left as it is |
| SSO | 1436 (1.8x) | 2123 | **1067 (1.3x)** | 1478 | Provider, Who can sign in, Sessions |
| Security Policies | 3416 (4.3x) | 5018 | **1552 (1.9x)** | 2181 | Passwords and sessions, Sign-in, Network access, Baseline profiles |
| Session Mgmt | 529 (0.7x) | 681 | unchanged | unchanged | one or two screens, left as it is |
| Roles Matrix | 930 (1.2x) | 1067 | unchanged | unchanged | one or two screens, left as it is |
| SMTP | 2231 (2.8x) | 3268 | **1385 (1.7x)** | 1970 | Sending (SMTP), Receiving (IMAP and POP), Domain authentication (DKIM) |
| Support Mailbox | 1051 (1.3x) | 1616 | unchanged | unchanged | one or two screens, left as it is |
| Templates | 590 (0.7x) | 758 | unchanged | unchanged | one or two screens, left as it is |
| Surveys | 934 (1.2x) | 1470 | unchanged | unchanged | one or two screens, left as it is |
| System | 1336 (1.7x) | 1938 | unchanged | unchanged | one or two screens, left as it is |
| Updates | 1215 (1.5x) | 1919 | unchanged | unchanged | one or two screens, left as it is |
| Database | 1257 (1.6x) | 1801 | unchanged | unchanged | one or two screens, left as it is |
| Storage | 1421 (1.8x) | 2903 | unchanged | unchanged | one or two screens, left as it is |
| Backups | 1548 (1.9x) | 2308 | **896 (1.1x)** | 1288 | What and when, Destinations, Notifications, History |
| Agents | 3513 (4.4x) | 5737 | **1379 (1.7x)** | 2317 | Install keys and updates, Tray app, Auto repair, Releases |
| Data Migrations | 1034 (1.3x) | 1102 | unchanged | unchanged | one or two screens, left as it is |
| Install keys | 508 (0.6x) | 688 | unchanged | unchanged | one or two screens, left as it is |
| Diagnostics | 966 (1.2x) | 1544 | unchanged | unchanged | one or two screens, left as it is |
| Helpdesk import | 552 (0.7x) | 768 | unchanged | unchanged | one or two screens, left as it is |
| Audit Logs | 516 (0.6x) | 1102 | unchanged | unchanged | one or two screens, left as it is |
| Integrations | 1956 (2.4x) | 3558 | **1448 (1.8x)** | 2842 | Connections, Asset manager, Webhooks |
| Secrets | 6544 (8.2x) | 13250 | **1828 (2.3x)** | 3376 | Application, Database, Security, Email, Agents and remote console |
| Import / Export | 1004 (1.3x) | 1590 | unchanged | unchanged | one or two screens, left as it is |
| Custom Fields | 514 (0.6x) | 682 | unchanged | unchanged | one or two screens, left as it is |
| Client Portal | 1682 (2.1x) | 2472 | **1191 (1.5x)** | 1689 | Address, What customers see, People |
| SLA | 952 (1.2x) | 1348 | unchanged | unchanged | one or two screens, left as it is |
| Queues | 1244 (1.6x) | 1762 | unchanged | unchanged | one or two screens, left as it is |
| Ticket emails | 1735 (2.2x) | 2145 | **1636 (2.0x)** | 1878 | Ticket emails, Team notifications |
| Escalation | 1054 (1.3x) | 1270 | unchanged | unchanged | one or two screens, left as it is |
| Ticket tags | 484 (0.6x) | 700 | unchanged | unchanged | one or two screens, left as it is |
| Ticketing | 2949 (3.7x) | 4427 | **2072 (2.6x)** | 3418 | Canned responses, Preset variables, Custom variables, Email, categories and priorities |
| Recurring tickets | 468 (0.6x) | 636 | unchanged | unchanged | one or two screens, left as it is |
| Demo data | 540 (0.7x) | 700 | unchanged | unchanged | one or two screens, left as it is |
| Feature Flags | 578 (0.7x) | 930 | unchanged | unchanged | one or two screens, left as it is |
| Compliance | 1670 (2.1x) | 2562 | **918 (1.1x)** | 1402 | One tab per area the server reports (4 here) |

Not measured: pages outside Administration other than Account (1007 to 1696 pixels on desktop across its tabs, already tabbed). Automation, Policies, Reports, Customers and the like are feature pages made of lists, not settings forms.

## Not changed on purpose

* Short pages (Company, Localization, Support & Legal, Templates, Install keys, Audit logs and the other one or two screen pages) stay as they are, even where they hold several small cards (Diagnostics, Surveys, System).
* Lists that are one repeating kind of thing (Users, Roles, Groups, audit rows) were not tabbed.

## Known leftovers

* Secrets and Ticketing's Preset variables are reference lists, so their tabs are 1700 to 2100 pixels on a desktop and about 3200 to 3400 on a phone.
* On a phone, Users, System, Data Migrations and Escalation still scroll sideways by a few dozen pixels (a filter or a table outside a scrolling box); this was already so and is not part of this change.
