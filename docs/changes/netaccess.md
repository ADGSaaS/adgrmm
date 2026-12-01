# Change notes: network access list (one allow-list for the whole product)

Branch `feat-netaccess`. It replaces the agent-only network list ([security.md](security.md) section 1) with one list that can cover every part of the product: agents, the web console and API,
the customer portal, the public pages and WebSockets. It exists for a tester whose whole organization sits behind Microsoft Entra Global Secure Access (GSA) and who wants
"all aspects of the RMM dead unless it sees a GSA address". See [../ztna-and-global-secure-access.md](../ztna-and-global-secure-access.md) for what that does and does not buy.

Nothing changes for an existing install until an administrator opts in: the default is **Off**. An install that already used the agent network list keeps exactly its behaviour (section 7).
Nothing here was tested against a real GSA tenant, Cloudflare or Nginx Proxy Manager; see "Unproven" at the end.

## 1. What an administrator sees (Administration > Security > Network access)

* **Mode**: Off (default), Log only (nothing refused, what would be refused is recorded), Enforce (a plain `403 {"statusCode":403,"message":"Forbidden"}`; pages get a plain-text `Forbidden`;
  WebSockets get a bare 403 at the handshake). The answer is the same for every refusal and says nothing about the product or the list.
* **One list** of allowed networks (IPv4, IPv6, CIDR) with a label, a group and a note per row. Rows can be added one by one, or pasted many at a time (one address or range per line, a `# comment`
  becomes the label, a group name is applied to the pasted rows), for example a group "Global Secure Access egress". A range that allows everyone (`0.0.0.0/0`, `::/0`) is refused. Up to 2000 rows.
* **Scopes**, tickable, all on by default:

| Scope | What it covers | Where it is enforced |
|---|---|---|
| Agents | `/api/agent/*` (enrol, check-in, ingest, jobs, tray, updates), `/api/provisioning/agent-packages/*`, `/ws/agent`, `/ws/desktop-tunnel`, `/ws/shell?role=agent`, the agent side of `/ws/remote-console` | API gate; upgrade gate; remote console gateway (first message) |
| Web console and API | every other `/api/*` call (staff, API keys, the public API `/api/v1`) and every page of the console | API gate; the web app's proxy (pages) |
| Customer portal | `/api/portal/*` (except the survey links), `/portal` pages, and every page on the portal's own domain | API gate; the web app's proxy |
| Public pages | the sign-in page and calls (`/api/auth/*`, SSO), branding, `/pay`, `/survey`, `/api/public/*`, installer downloads, static files (`/_next`, `/static`, images, fonts, icons), `/healthz` | API gate; the web app's proxy |
| WebSockets | the console's live socket `/ws`, the browser side of the remote console, shell and desktop sessions | upgrade gate; remote console gateway |

* **Emergency addresses** (optional): always allowed to sign in and to reach Administration > Security (the pages under `/administration`, `/api/admin/network-access`, `/api/admin/security-policies`,
  `/api/auth/*`, `/api/users/me`, the sign-in page and static files), and **nothing else**: not the rest of the API, not agents, not sockets, not health.
* **Monitoring addresses** (optional): allowed to reach the health endpoints (`/healthz`, `/healthz/*`) only.
* **How the server finds a client's real address** (the trusted-proxy setting, shared with the older staff sign-in list, audit entries and the sign-in rate limiter), plus the "behind Cloudflare" switch.
* **Check what Enforce would cut off**, **Is this address allowed?** (answers for every scope, plus health and the Administration area), the **refusal log** with per-scope statistics for 24 hours, the busiest
  addresses, a scope filter, **Add this address** (to the list, or "As emergency"), and **Export CSV**.
* A banner when the server-side recovery switch is set (section 5).

Permissions: `settings.read` to view, test and preview; `settings.write` to change, add an address or import. Audit: `network_access.update` (what changed: mode, scopes, added and removed addresses, and whether the
lockout confirmations were given), `network_access.address_added`, `network_access.staff_list_imported`, `network_access.recovery_reset` (written by the recovery script). Demo mode: the gate is inert, the admin routes are refused for
writes and the page shows a sample.

## 2. What is judged, in order

For each request the same function (`judge` in `backend/src/network-access/network-access.policy.ts`) decides:

1. Mode Off, or `ADG_IGNORE_NETWORK_ALLOWLIST=1`, or the scope is not ticked, or the main list is empty or damaged: allowed, nothing recorded.
2. A call the web app itself makes to the API (a trusted proxy peer with **no** forwarding header: the web app's server-side calls such as the portal-domain lookup): allowed (Web console, Customer portal and Public scopes only: agents and sockets are always judged by the address). See "Always reachable, exactly".
3. The client is loopback (`127.0.0.0/8`, `::1`) or one of this machine's own interface addresses: allowed.
4. The client is on the list: allowed.
5. Health endpoint and the client is a monitoring address: allowed.
6. Not health, the client is an emergency address and the path is one of the emergency paths: allowed.
7. Otherwise: Log only records it and lets it through; Enforce records it and refuses it. An address that cannot be read counts as outside the list (`address_unknown`).

Owners are **not** exempt. (The older staff sign-in list in Security Policies keeps its owner exemption for itself; section 7.)

### Always reachable, exactly

* This machine itself (loopback and its own addresses): the installer's own checks (`curl http://127.0.0.1:<edge port>/login`, `/healthz` on the API), a monitor on the same host, and the server checking its own public URL.
* The web app's own server-side calls to the API (no client address involved). Caveat: this rests on the "private-network proxy" idea that a private peer without a forwarding header is one of our own components, so in a hand-built setup where the API port is reachable from a private network, a machine there that calls the API directly is not judged. The installer's setups keep the API on loopback or the Docker network.
* Monitoring addresses: `/healthz` and `/healthz/*` only.
* Emergency addresses: sign-in plus Administration > Security only.
* Everything else, including `/healthz` from the internet, the sign-in page, static files and webhooks from outside services (a payment provider, an inbound mail webhook), is refused from outside the list when the matching scope is
  ticked. If you use such a service, add its published addresses to the list, or untick **Public pages**.

### Why there is no first line in the edge router

The installer's edge (`install/tools/edge.cjs`) is a small Node router, not nginx, and it holds no policy: the list lives in the database and the trusted-proxy rules are in the API. Reproducing both there would mean a second implementation
that can disagree with the API (the dangerous direction: the first line says yes, or worse, no, differently from the real one), or a generated allow file written from the database into a container volume, which can go stale and lock everyone out
without a trace in the screen that caused it. The two enforcement points that exist (the web app's proxy for pages and files, the API for `/api` and every socket) already cover every path the edge forwards, so the edge was left alone.

## 3. The client address: one resolver everywhere

`backend/src/common/client-ip.ts` is the only place that decides the client address. The API gate, the WebSocket upgrade gate, the audit entries, the sign-in limiter and the web app's page check all use it: the web app's proxy does not
work the address out itself, it forwards the headers it received (`X-Forwarded-For`, `CF-Connecting-IP`, untouched) to the API at an internal path (`POST /internal/netaccess/web-check`, not under `/api`, so the web app's own rewrite never exposes it,
and it only answers callers on this machine or a private network), and the API runs the same resolver. The two therefore agree by construction. A parity test (`backend/test/netaccess-proxy-parity.cjs`) also checks that the page-to-scope table in
`frontend/lib/netaccess-scope.ts` matches the API's.

Rules (unchanged from the agent list, now global):

* `Unchanged (legacy)`: believes the headers from anyone (what older versions did). **Enforce is refused while this is the setting** (unless `ADG_TRUSTED_PROXIES` pins it), because anyone who can reach the server directly could write an allowed address.
* `No proxy`: headers ignored, the connecting address is the client.
* `Private-network proxy`: headers are believed only when the connecting peer is loopback/private/link-local (or listed as an extra proxy). The client is the first address **from the right** that none of your proxies vouches for, so an address a caller
  prepends is never reached. `CF-Connecting-IP` is honoured only from a trusted peer and only when "behind Cloudflare" is ticked.
* `Listed proxies`: the same, trusting only the proxies you list. Include every hop (the proxy, the edge router, the web app), because the API sees the web app as its peer.

### Common chains

| Setup | What the API sees | Setting |
|---|---|---|
| Installer with Caddy (the default): browser -> Caddy -> edge router -> web app -> API | Caddy writes the client in `X-Forwarded-For`; the edge appends the peer it saw (Caddy); the web app's rewrite appends the edge. All hops are on the Docker network or loopback. | Private-network proxy |
| Your own Nginx Proxy Manager on another machine forwarding to the edge port | NPM writes the client; the rest as above. NPM's own address must be private or listed. | Private-network proxy (add NPM's address under "extra trusted proxy addresses" if it is public) |
| Cloudflare in front of NPM or Caddy | `CF-Connecting-IP` carries the client; `X-Forwarded-For` carries the chain. | Private-network proxy plus "behind Cloudflare" (only when the firewall admits only Cloudflare and your proxy) |
| Machines behind GSA | The server sees the **GSA egress address** of the gateway (a Microsoft range), never the device's own address. GSA adds no header that restores it. | Whatever fits your proxy chain; list the egress ranges |

The "This console request reached the server from ..." line on the screen shows the peer, the headers and the resulting address. If it shows your proxy's, or this server's own, address, the setting does not fit yet: Enforce would protect nothing, and
saving Enforce says so (section 4).

Not covered: other places that read `X-Forwarded-For` themselves (session records, portal, billing) were left alone, as before.

## 4. Lockout safety

(a) **Log only first**: every would-be refusal is recorded with scope, address, user (read from the signature-checked sign-in cookie) or device (read from the agent token), path without query string, and a repeat count, with a one-click **Add this address**.
(b) **Before Enforce is saved** the server checks (and the screen can preview, without saving): your own address; agents seen in the last 7 days (their last connecting address is recorded); staff addresses of sessions active in the last 7 days. Saving then returns `409 lockout_risk`
with the lists, and needs two separate ticks: "I understand I will lose access from this address (...)" (your address is not on the list, or looks like this server itself because the proxy setting hides it) and "I accept that the agents and staff addresses listed will be refused".
A tick is audited. Enforcing an empty list, `0.0.0.0/0`, with no scope ticked, or with the legacy proxy setting is refused outright.
(c) **Emergency addresses**: section 1. An administrator whose address is in the emergency list can save Enforce without confirming their own address.
(d) **Server-side recovery**: `ADG_IGNORE_NETWORK_ALLOWLIST=1` plus a restart ignores the list for every scope (the screen shows a banner). `ADG_IGNORE_AGENT_IP_ALLOWLIST=1`, the switch of the old agent list, still works and ignores the Agents scope only.
`node scripts/netaccess-reset.cjs` in the backend folder switches the mode to Off directly in the database with no sign-in (section 8).
(e) The older staff sign-in list is unchanged and keeps exempting owners for itself (section 7).
(f) **Fail open**: if the setting cannot be read the last good copy is used for a minute, then the list is treated as Off until the database answers; an error inside a check lets the request through; a damaged list (a row that no longer parses) is ignored, not enforced; the web app lets a page through
when the API does not answer.
(g) The setting is cached for 5 seconds in every process (a change made anywhere shows up everywhere within that time, the web app's proxy remembers answers for another 5 seconds), concurrent readers share one query, the refusal log is rate limited (at most 120 new rows a minute, repeats are
counted and written in batches; a counter on the screen says if rows were dropped) and keeps the newest 500.

## 5. Recovery, step by step

If the list locks you out:

1. From a machine in an **emergency address** (if you set one): sign in at `/login`, open `/administration`, then Security Policies > Network access and fix or switch it off.
2. On the server, fastest: add `ADG_IGNORE_NETWORK_ALLOWLIST=1` to the backend's environment (`/opt/adgrmm/config/adgrmm.env` for an installer install) and restart the backend (`docker compose -f /opt/adgrmm/docker-compose.yml --env-file /opt/adgrmm/config/compose.env restart adg-backend`, or
   `systemctl restart adgrmm-backend`). Everything is reachable again at once. Remove the line and restart when you are done.
3. On the server, without a restart: `node scripts/netaccess-reset.cjs` from the backend folder. It reads `DATABASE_URL`, sets every mode to Off and leaves the list in place (`--status` only prints; `--clear` also empties the three lists). For the Docker install:
   `docker compose -f /opt/adgrmm/docker-compose.yml --env-file /opt/adgrmm/config/compose.env exec adg-backend node scripts/netaccess-reset.cjs`. The API and the web app notice within about ten seconds.
4. Last resort, in SQL: `UPDATE network_access_policy SET mode = 'off';`.

Agents that were refused cannot update themselves either, so recover the list rather than waiting for them.

## 6. Where each part lives

* `backend/src/network-access/`: `network-access.policy.ts` (pure rules: parsing, classification, judging, lockout report), `network-access.service.ts` (cached setting, check, refusal log, screen), `network-access.gate.ts` (Express middleware and
  upgrade wrapper), `network-access.controller.ts` (admin routes `/api/admin/network-access*`, and the internal page check).
* `backend/src/main.ts`: installs the gate before everything else and the upgrade wrapper after `listen`. `backend/src/remote-console/remote-console.gateway.ts`: the shared console socket decides by the first message.
* `frontend/proxy.ts` and `frontend/lib/netaccess-scope.ts`: pages and static files (the proxy now runs for static files too).
* `frontend/app/administration/tabs/NetworkAccessCard.tsx`: the screen (replaces the Agent network card).
* `backend/scripts/netaccess-reset.cjs`: recovery.
* Migration `20261202_netaccess_policy` (additive): `network_access_policy`; `scope`, `user_id`, `user_email` columns on the refusal log; and the copy of an existing agent setting.

## 7. Migration and the older lists

* **Agent network list**: the migration copies the existing row into `network_access_policy`: the same mode, the same addresses (one row each, a `#` comment becomes the label, group "Agent network (migrated)"), the same proxy settings,
  and **only the Agents scope ticked**, so nothing but agent traffic is judged exactly as before. The old tables (`agent_network_policy`) stay in place but are no longer read; the refusal log and the "last seen address" table are reused. An install that never used it gets
  no row (Off). The old API routes `/api/admin/agent-network*` are gone; the screen moved into Network access. The migration is safe to run twice.
* **Staff sign-in list** (Security Policies > Where staff may sign in from): unchanged, still limits sign-in only, still exempts owners. Network access judges the whole product first and does not exempt owners, so once it enforces the Web console scope the older list is redundant.
  The screen offers **Import those addresses into this list** (adds them as a group "Imported staff sign-in list", changes nothing else, can be repeated safely). Clear the older list yourself when you are happy.

## 8. Step by step for the tester

1. Update the server. Open Administration > Security Policies and scroll to **Network access**. Note the line "This console request reached the server from ...": the address after "your address is" must be your real one. If it shows your proxy's address,
   choose **Proxy on the same host or private network** (and tick Cloudflare only if it applies) and save.
2. Find the egress addresses: Microsoft lists the Global Secure Access Internet Access egress ranges on its points-of-presence page (at the time of writing `128.94.0.0/19` and `151.206.0.0/16`; take the current list from Microsoft, it changes). A quick check of what the server sees from a managed machine:
   sign in from it and read "your address". Paste the ranges under **Paste many at once** with the group "Global Secure Access egress", add your office or server addresses, and press **Add these rows**.
3. Choose **Log only**, leave all scopes ticked, save. Optionally set one or two **Emergency addresses** (an administrator's office) now.
4. Work normally for a day or two. Read **What would have been refused** (filter by scope): IPv6 addresses (the GSA client tunnels IPv4 only), Linux hosts and servers without the GSA client, laptops with the client off, webhook callers. **Add this address** for each legitimate one.
5. Use **Is this address allowed?** with a GSA address and an outside address; read the per-scope answers.
6. Press **Check what Enforce would cut off**. Fix the list until your own address, the agents and the staff addresses you need are covered.
7. Choose **Enforce** and save. If a warning appears, read it; tick the boxes only if you accept being refused from those addresses. From a machine outside the list, `curl -i https://<server>/login`, `/api/devices`, `/healthz` and an agent route all return the plain 403.
8. Recovery drill, before relying on it: set `ADG_IGNORE_NETWORK_ALLOWLIST=1`, restart, confirm everything answers and the banner shows, unset it, restart. Then run `node scripts/netaccess-reset.cjs --status` to see that it can reach the database.

## 9. Tests

Backend (all in `.github/workflows/backend-tests.yml`): `test/netaccess-units.cjs` (list parsing and matching for v4, v6, CIDR and overlaps; every scope enforced and independent; loopback, own addresses, monitoring and emergency rules; request classification including encoding and case tricks;
trusted-proxy resolution with spoofed headers in each mode; the "internal call" rule; lockout reports; the gates), `test/netaccess-service-units.cjs` (a fake database: caching, single-flight reads, fail open on a read error and on an internal error, demo mode inert, both recovery environment switches,
rate limit and batching of the refusal log, user identification from the cookie, the page check), `test/netaccess-proxy-parity.cjs` (the web app's scope table equals the API's), `test/netaccess-http.e2e.cjs` (a running backend: defaults, permission gate on every route,
validation, the migration of an existing agent setting and the behaviour it preserves, log only per scope, lockout confirmations, every scope enforced over HTTP and WebSockets, the shared console socket, spoofed headers, health, monitoring and emergency addresses, the page check, add-this-address, the CSV, audit entries,
proxy modes, the recovery environment switch on a second server, and the reset script) and the updated `test/demo-mode-rules.cjs`.
Frontend: `tsc --noEmit`, `eslint .` and `next build` pass. The screen and the web app's proxy were exercised by hand against a local backend (sign-in, the lockout warning with its two checkboxes, pasting rows; pages and static files returning 403 from an outside address, 200 from a listed one, and the
emergency address reaching only `/login` and `/administration`).

## Unproven or not done

* **Nothing was tested against a real GSA tenant**, Cloudflare, Nginx Proxy Manager or Caddy in front of a real install. Proxy behaviour is covered by unit tests, loopback HTTP tests and a local web app plus API run. The GSA egress ranges quoted are Microsoft's published ones at the time of writing.
* The list admits a **network**, not a person or device: GSA egress ranges are shared Microsoft ranges. See the ZTNA document for the stronger identity-bound options (single sign-on with a Conditional Access "compliant network" check, per-device certificates).
* The web app's page enforcement relies on a proxy writing `X-Forwarded-For` (every supported install does: the edge router always appends the peer). A request that reaches the web app's own port directly with no such header is treated as local and let through; the packaged installs bind that port to loopback or the Docker network.
  Do not publish it. API calls are unaffected: the API judges the real peer.
* The mode "No proxy" is judged from the TCP peer, which behind the web app's rewrite is the web app (loopback), so it admits everything: use the private-network proxy setting for packaged installs. The screen warns when your own address looks like the server itself.
* The emergency path list is deliberately narrow; if the Administration pages call other `/api/admin/*` routes for display, those parts show errors from an emergency address while the Security screen itself works. Not checked page by page.
* Per-customer or per-site lists, automatic refresh of vendor egress ranges, per-device certificates and an edge-level first line are not built.
* Webhooks from outside services must be listed or the Public scope unticked (section 2).
