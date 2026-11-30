# ZTNA, SSE and Microsoft Entra Global Secure Access with ADG RMM

Research for roadmap row 10.25, written to inform the agent network allow-list (10.24, Administration > Security > Agent network).
It started from an MSP tester whose managed machines reach the internet only through Microsoft Entra Global Secure Access (GSA) and who
wanted the server to accept agent traffic only from the GSA egress addresses.

Everything about GSA below comes from Microsoft Learn pages read on 2026-11-30 (links at the end). Statements about other vendors are
from general product knowledge and were **not** re-verified against their documentation for this write-up; they are marked as such.
Statements about ADG's agent come from reading the code in this repository. Nothing here was tested against a real GSA tenant.

## 1. What these products do to RMM traffic

A ZTNA or SSE service puts a cloud gateway between a device and the internet (Internet Access / secure web gateway) or between a device and
private applications (Private Access). A client on the device (or a tunnel from a branch router) steers selected traffic to the gateway.
For an RMM agent this means:

| Effect | Consequence for ADG RMM |
|---|---|
| The server sees the **gateway's** address, not the device's. | An IP allow-list can only list the gateway's egress addresses. |
| Traffic may be **inspected** (TLS interception, URL/category filtering). | The agent's pinned certificate or an untrusted inspection CA breaks the connection. |
| Only some protocols are carried. | UDP (WebRTC media, TURN, QUIC) is often not forwarded. |
| DNS is handled by the client. | Secure DNS (DoH/DoT) must be off for name-based steering; split DNS can change what the agent resolves. |
| The client can be disabled or may not exist for the OS. | Servers, headless machines and Linux hosts may bypass the gateway entirely. |

Products in this family: Microsoft Entra Global Secure Access, Zscaler (ZIA/ZPA), Cloudflare Zero Trust (WARP/Gateway), Netskope, Palo Alto
Prisma Access, Cisco Secure Access, and overlay networks such as Tailscale/ZeroTier (which are different: they give each device a stable
overlay address and normally do not intercept TLS). The mechanics differ; the questions to ask are the same: which address does the server see,
is TLS intercepted, is UDP carried, how does the client treat services running as SYSTEM, what is bypassed.

## 2. How GSA Internet Access presents traffic

Findings (Microsoft Learn):

* **Egress addresses are Microsoft's shared ranges, not per tenant.** The points-of-presence page lists, for outbound internet traffic acquired
  by GSA, the egress ranges `128.94.0.0/19` and `151.206.0.0/16`, and says the service uses Anycast and does not provide dedicated or static public
  addresses per location. (A third-party changelog and an older localized copy listed a longer set of ranges, so always take the current list from the
  English page, and expect it to change.)
* **Consequence, and this is the important point for 10.24:** an allow-list of GSA egress ranges admits **every GSA customer's devices**, and anything
  else Microsoft routes through those ranges. It keeps out the general internet, which is worth having, but it is **not** a "my devices only" control.
  The agent's own token still has to be valid; the address list only reduces who can even try. Real per-device identity needs something else
  (section 6). I found no Microsoft statement that a tenant can get dedicated egress addresses for Internet Access; I could not verify that none exist.
* **Source IP restoration** restores the original client address only for **Microsoft Entra ID and Microsoft Graph** (Conditional Access, sign-in logs).
  It does not change what a third-party server such as ADG RMM sees. Microsoft states that only Microsoft resources evaluate IP-based Conditional Access
  from it. So for the RMM server, the source address is the GSA egress address, and no header is added by GSA that restores the device's real address
  (I found none documented; I could not verify there is none).
* **Compliant network check** is a Conditional Access condition evaluated by Entra ID at sign-in (and by CAE-aware Microsoft services). It protects
  resources that authenticate through Entra ID, such as ADG's staff console if single sign-on is on. It has no effect on the agent's token-authenticated
  HTTP and WebSocket calls, which never go through Entra ID.

## 3. What that means for the agent

Agent traffic (from the code): HTTPS to `/api/agent/*` (enrolment, check-ins, tasks, ingest, tray, updates), HTTPS download of the update package, and long-lived
WebSockets `/ws/agent`, `/ws/desktop-tunnel`, `/ws/remote-console`, `/ws/shell`.

* **HTTPS over TCP 443**: carried by the GSA client for devices that have it. Fine.
* **Long-lived WebSockets**: they are ordinary TCP/TLS streams, so they pass, but any gateway, proxy or inspection device may enforce idle or maximum connection
  times. I could not find a documented GSA limit; the agent already reconnects when a socket drops, and the server pings every 30 seconds. Treat unexplained
  disconnects as a gateway timeout until measured.
* **TLS inspection**: GSA supports TLS inspection policies; HTTP method and path rules apply to HTTPS only with inspection on, otherwise only SNI-based rules apply.
  If inspection is on for the RMM host, the agent sees a certificate issued by the inspection CA. The agent can optionally pin the server's public key
  (`Security.EnableCertPinning`, `PinnedHttpClientFactory`): with pinning on, inspection **breaks** the agent by design. Without pinning the agent uses the
  Windows certificate store, so it works if the inspection CA is installed machine-wide (not only for the signed-in user). Recommendation: **do not inspect the RMM
  server's hostname**; add it to the TLS inspection bypass list.
* **Proxy / PAC**: the agent uses .NET's default `HttpClientHandler` (system proxy settings on; no agent-specific proxy option exists). A service running as SYSTEM uses
  the machine-wide WinHTTP proxy, not a user's browser settings. If a PAC file sends traffic to another proxy, GSA's guidance is that FQDNs/IPs GSA should tunnel must
  be excluded in the PAC. Not verified: how the Linux agent resolves proxies beyond the .NET defaults (environment variables).
* **DNS**: GSA's Windows client needs secure DNS (DoH/DoT) disabled to steer by name, and does not support DNS over TCP/53. The agent uses the OS resolver, so it follows the OS.
* **IPv6**: the GSA Windows client tunnels IPv4 only; IPv6 goes direct. A dual-stack device can therefore reach the server over IPv6 from its real address, which
  an allow-list of GSA IPv4 egress ranges would refuse. Microsoft recommends setting IPv4 preferred. (Another reason to see the refusal log before enforcing.)
* **UDP / QUIC**: Internet Access does not forward UDP end to end ("UDP isn't supported on this platform yet"; QUIC is acquired and blocked in preview). The WebRTC remote desktop
  media path and any TURN/UDP relay therefore cannot use the tunnel. ADG's console video has a TCP/WebSocket relay path (`/ws/desktop-tunnel`); direct WebRTC/UDP
  between technician and device will fail or fall back. Not verified on a GSA device.
* **Updates**: the update check and the package download go to the same RMM host over HTTPS, so they follow the same rules. They are covered by the allow-list.
  A refused agent cannot update itself (documented recovery in `docs/changes/security.md`).
* **Servers and Linux**: the GSA client exists for Windows, macOS, Android and iOS. I found **no Linux client** in the documents read. Linux agents, and Windows
  machines where the client is off, connect from their normal address, which would be refused by an allow-list of GSA egress ranges only. Windows Server support was not
  confirmed (the install page lists Windows 10/11 and AVD single-session); multi-session hosts are unsupported.
* **Client can be disabled**: unless restricted, a standard user can disable the GSA client; the agent then connects directly and is refused (a safe failure, but visible as "offline").

## 4. Other products (not re-verified)

* **Zscaler**: forwards via client connector/PAC/GRE/IPsec; commonly inspects TLS with its own root CA; egress addresses come from the customer's published ranges and can be
  tenant-specific (static IPs are available commercially). SSL inspection bypass lists exist by category/hostname.
* **Cloudflare Zero Trust (WARP/Gateway)**: WARP client installs a root certificate for inspection; supports UDP via WARP, and dedicated egress IPs are an add-on.
  Note the ADG backend already trusts `CF-Connecting-IP` only through the trusted-proxy setting.
* **Netskope**: steering client plus TLS inspection with steering exceptions (certificate-pinned apps are the usual exception category). Egress addresses are Netskope-owned
  unless a static-IP add-on is used.
* **Tailscale and similar overlays**: devices get stable overlay addresses; an allow-list of the overlay range (for example 100.64.0.0/10 plus the node addresses)
  is a meaningful per-device control, and nothing intercepts TLS. The server must be on the overlay for that to hold.

## 5. Recommended configuration for an MSP like the tester

1. **Run Log only first.** In Administration > Security > Agent network choose Log only, list the two GSA egress ranges (`128.94.0.0/19`, `151.206.0.0/16`) and
   your own office/server addresses, and leave it a few days. Read "What would have been refused" for IPv6 addresses, Linux hosts, servers without the GSA client
   and devices with the client disabled. Add what is legitimate with "Add this address".
2. **Proxy setting**: if the server is behind Nginx Proxy Manager, choose "Proxy on the same host or private network"; behind Cloudflare also tick the Cloudflare box.
   Check the "How the server sees you" line shows your real address.
3. **Enforce** only when the lockout warning lists no devices you still need. Keep the recovery switch in mind: `ADG_IGNORE_AGENT_IP_ALLOWLIST=1` plus a restart.
4. **GSA configuration**: forward the RMM hostname over TCP 443 (Internet Access profile) for devices with the client; **exclude the RMM hostname from TLS inspection**;
   keep secure DNS off as GSA requires; set IPv4 preferred; restrict non-privileged users from disabling the client; if QUIC blocking is configured it does not affect
   the agent (TCP).
5. **Bypass** (do not send through GSA): nothing the agent needs for remote console media over UDP if the relay path is not used; or accept the TCP relay.
6. **Do not rely on the list alone**: because the egress ranges are shared, treat the list as an extra layer. The agent token remains the identity.

## 6. What ADG should support or fix (follow-ups)

| # | Follow-up | Effort |
|---|---|---|
| 1 | Show the observed "last seen from" address on the device page (the data is already recorded per agent in `agent_network_seen`). | S |
| 2 | Per-device mutual TLS or signed request headers (device certificate issued at enrolment) as a real per-device control that works behind shared egress. | L |
| 3 | Agent proxy settings in the agent config (explicit proxy URL, PAC, credentials) and a documented Linux proxy behaviour; surface "using proxy" in diagnostics. | M |
| 4 | Agent diagnostics for gateway problems: report TLS issuer mismatch (inspection suspected), pin failure reason, IPv4/IPv6 path used, last WebSocket drop reason. | M |
| 5 | Remote console: prefer the TCP relay automatically when UDP/WebRTC cannot connect, with a clear status. | M |
| 6 | Allow-list per customer or per site (the list is global today), so one customer behind a different gateway does not widen it for everyone. | M |
| 7 | Staff console: document Conditional Access with compliant network for the SSO sign-in (needs no code), and optionally require the staff sign-in list to accept a GSA range. | S |
| 8 | Private Access: publish the RMM server through a Private Access connector so it needs no public address; test the agent through the client (agent on devices with the client only). Research needed; not verified. | L |
| 9 | Egress range auto-refresh helper: a documented script that reads the vendor list and pastes it into the allow-list (never automatic). | S |
| 10 | Apply the unified trusted-proxy address to the other places that still read X-Forwarded-For themselves (session records, portal, billing). | S |

## 7. What I could not verify

* Whether any GSA tenant can get dedicated egress addresses for Internet Access.
* Any GSA limit on idle or maximum duration of long-lived TCP connections, and behaviour with WebSockets under inspection.
* Whether GSA adds any header carrying the device's address to traffic to third-party servers (none found).
* Windows Server support for the GSA client, and any Linux client.
* How WebRTC/TURN behaves on a device with the GSA client (documents say UDP is not forwarded for Internet Access).
* Zscaler, Cloudflare, Netskope and Tailscale specifics (section 4) were not re-read from their documentation.
* Nothing was tested on a real GSA tenant.

## Sources

* Global Secure Access points of presence and IP addresses: https://learn.microsoft.com/en-us/entra/global-secure-access/reference-points-of-presence
* Source IP restoration: https://learn.microsoft.com/en-us/entra/global-secure-access/how-to-source-ip-restoration
* Compliant network check: https://learn.microsoft.com/en-us/entra/global-secure-access/how-to-compliant-network
* Known limitations: https://learn.microsoft.com/en-us/entra/global-secure-access/reference-current-known-limitations
* Windows client: https://learn.microsoft.com/en-us/entra/global-secure-access/how-to-install-windows-client
* Web content filtering (TLS inspection, UDP, DNS prerequisites): https://learn.microsoft.com/en-us/entra/global-secure-access/how-to-configure-web-content-filtering
* Third-party changelog of the egress ranges (not authoritative): https://entradiff.merill.net/changes/2026-07-24/global-secure-access-egress-ip-ranges-02/
