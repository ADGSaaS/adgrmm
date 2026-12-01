# Change notes: agent network allow-list and security baseline profiles

Branch `feat-security`. Covers roadmap 10.24 (agent network allow-list), the selectable security baseline profiles, and the 10.25 research
([ztna-and-global-secure-access.md](../ztna-and-global-secure-access.md), [security-baselines.md](../security-baselines.md)).
No agent version was bumped. Existing installs behave exactly as before until an administrator opts in.

> **Superseded.** The agent network list described in this section became the product-wide **Network access** list (agents, console and API, portal, public pages and WebSockets in one list). The
> existing setting was carried over unchanged (agents scope only) and the screen and routes moved; see [netaccess.md](netaccess.md). The text below describes the original design.

## 1. Agent network allow-list (Administration > Security > Agent network)

**What it does.** A list of allowed networks (single addresses and CIDR ranges, IPv4 and IPv6) that applies to **agent traffic only**: enrolling, check-ins and everything
under `/api/agent/*` (including ingest, jobs, tray and updates), the update package download `/api/provisioning/agent-packages/*`, and the agent WebSockets
(`/ws/agent`, `/ws/desktop-tunnel`, `/ws/shell?role=agent`, and the agent side of `/ws/remote-console`, decided when the peer says it is an agent). Staff sign-in and the console are
never affected; staff sign-in keeps its own list in Security Policies (owners exempt). The card explains the difference.

Modes: **Off** (default), **Log only** (nothing refused; what would be refused is recorded), **Enforce** (generic `403 {"statusCode":403,"message":"Forbidden"}`; WebSockets get a bare
403 at the handshake). Refusals are recorded with address, time, device (identified from the agent token when one is sent), what was asked (path without query) and reason, repeats from
one address counted in one row, newest 500 kept, last 50 shown with counts for 24 hours and a one-click **Add this address**. **Is this address allowed?** tests the saved list.

**Address detection (trusted proxy).** One resolver (`backend/src/common/client-ip.ts`) now decides the client address for the list, the staff sign-in list, audit entries and the sign-in rate limiter.
Setting "How the server finds an agent's real address": `Unchanged (legacy)` (default; exactly the old behaviour, believes the headers from anyone), `No proxy`, `Private-network proxy`
(headers believed only from a loopback/private/link-local peer, and the client is the first address from the right that none of your proxies vouches for, so addresses a caller prepends are
never reached), `Listed proxies`. A "behind Cloudflare" switch honours `CF-Connecting-IP` from a trusted proxy only. `ADG_TRUSTED_PROXIES` (`none`, `private` or a comma list) and
`ADG_TRUST_CF_CONNECTING_IP` pin the setting from the environment. **Enforce is refused while the proxy setting is `legacy`**, because the list would be spoofable. Other places that read
`X-Forwarded-For` themselves (session records, portal, billing) were left alone.

**Self-lockout protections.** Saving Enforce checks agents seen in the last 7 days against the new list (the server now records the address each agent last connected from,
`agent_network_seen`). If any are outside the list, or have no recorded address yet, the save returns 409 `lockout_risk` listing them and the console asks for a confirm; the confirm is audited.
Enforcing an empty list or `0.0.0.0/0` is refused. A damaged list is ignored rather than locking everyone out. The check fails open if the database cannot be read.
**Recovery:** a refused agent cannot reach the update endpoint either. A server administrator sets `ADG_IGNORE_AGENT_IP_ALLOWLIST=1` and restarts (the card shows when it is set), or changes the
setting in the console (staff are never blocked). Behind Nginx Proxy Manager or Cloudflare pick the matching proxy option; with the default `legacy` setting nothing about the install changes.

Audit: `agent_network.update` (what changed, lockout confirmation), `agent_network.address_added`. Permissions: `settings.read` to view, `settings.write` to change. Demo mode: the gate is inert, the
admin routes are refused for writes and the page shows a sample.

## 2. Security baseline profiles

See [security-baselines.md](../security-baselines.md). Administration > Security > **Security baseline profiles** (global and per-customer choice, import, remove); on a Windows device's
Security tab a **Baseline profile** panel shows the evaluated profile, its score, per-check results with guidance, and history. The default MSP hygiene baseline and its data are untouched.

## 3. Migrations (additive)

`20261130_security_agent_network` (`agent_network_policy`, `agent_network_refusals`, `agent_network_seen`) and `20261130_security_profiles` (`security_profiles`,
`security_profile_assignments`, `device_profile_scans`, `device_profile_scan_history`). `schema.prisma` has matching models (no foreign keys, like the SQL).

## Step-by-step for the tester

1. Update the server, open Administration > Security. Scroll to **Agent network**. Note "How this console request reached the server": the address under "your address" must be your real one.
   If it shows your proxy's address, choose the proxy option that fits (private-network proxy for NPM/Docker; tick Cloudflare if applicable) and save.
2. Mode **Log only**. List the GSA egress ranges from Microsoft's page (`128.94.0.0/19`, `151.206.0.0/16` at the time of writing; check the live page) plus your server/office addresses. Save.
3. Wait a day or two. Look at "What would have been refused": IPv6 addresses, Linux or server machines without the GSA client, laptops with the client disabled. Use **Add this address** for legitimate ones.
4. Use **Is this address allowed?** with a few addresses.
5. Switch to **Enforce** and save. If the lockout warning lists devices, fix the list or read why; confirm only if you accept those agents being refused.
6. From a machine outside the list, `curl -i https://<server>/api/agent/ping -X POST` returns the plain 403; the console and staff sign-in still work.
7. Recovery drill: set `ADG_IGNORE_AGENT_IP_ALLOWLIST=1`, restart, confirm agents reconnect, unset it.
8. Baselines: choose **CIS-aligned Level 1** as global (or for one customer), open a Windows device > Security, press **Scan against this profile**, expand failed checks for guidance.

Important caveat from the research: GSA's Internet Access egress ranges are **shared Microsoft ranges**, so the list keeps out the general internet but not other GSA customers' devices.

## Unproven or not done

* Nothing was tested against a real GSA tenant, Cloudflare or NPM; proxy behaviour is covered by unit and loopback tests only.
* The profile scan script was run read-only on a developer Windows machine (non-elevated: policy and audit checks come back "could not read", registry reads work). Behaviour on elevated SYSTEM agents,
  non-English Windows (audit policy), Windows Server and every check's expected value is untested on real fleets.
* Profile results are not in the fleet page, reports or scheduled scans; no Linux profiles; no per-device-group assignment; no Intune bridge (approach only).
* Agent evaluator (`BaselineCore.cs`) is tested but not yet the runtime path.
* `test/public-surface.e2e.cjs` needs a non-production server with Swagger and was not run; the new routes sit behind the global sign-in guard and are exercised by the new HTTP tests.
* Linux was not run in WSL; backend flows ran on Windows.
