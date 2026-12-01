# Single sign-on: sessions that follow the identity provider

Status: built and tested against a stand-in OpenID Connect provider only (`backend/test/fake-oidc.cjs`). It has never run against a real Microsoft Entra ID tenant, Google or Okta. The parts that depend on how Entra really behaves are listed under "Not proven" below.

## The question this answers

A tester asked: if I revoke someone's sessions at the identity provider (Entra), does ADG sign them out too, and does ADG honour the provider's token lifetimes? Until now it did not. ADG made its own session when someone signed in and the provider was never asked again.

## What changed

1. **Provider-backed sessions.** A session created by signing in through single sign-on is marked as such (`sessions.idp_backed`). ADG remembers what the provider said about it: the ID token `sid` claim when there is one, the issuer, the subject, when the ID token expires and the `auth_time`. Password sessions are never marked and are never touched by anything below.
2. **A setting per provider: "Keep sessions in step with the identity provider"** (Administration > Access Management > SSO > Sessions). **Off by default**, so no existing setup changes. While it is off ADG does not ask the provider for a refresh token, does not keep one, and never checks or ends a session because of the provider, even if a logout call arrives.
3. **Checks.** With the setting on, a session is checked every N minutes (default 15, from 5 to 240). The check happens on the next request after the interval (the person never waits longer than one token call), and a background sweep every minute checks sessions nobody is using, so an idle session is ended too.
   - **With a refresh token** (asked for with the `offline_access` scope, only while the setting is on): ADG redeems it at the provider's token endpoint. A grant that was revoked, expired or blocked (`invalid_grant`, `interaction_required`, `login_required`, a claims challenge, or an Entra AADSTS code that means the sign-in is over) **ends the ADG session at once**. On success ADG stores the rotated refresh token (sealed) and the new ID token expiry, and notes `expires_in` and `ext_expires_in`.
   - **Without a refresh token** (a provider that does not issue one): a server cannot ask a provider silently, so the session is **capped at the ID token's lifetime** (about an hour for Entra) and the person signs in again after that. This is the same rule for sessions that were already open when the setting was turned on: they end once when their ID token runs out, then the next sign-in is checked properly.
4. **If the provider cannot be reached** (network error, timeout, HTTP 5xx or 429, `temporarily_unavailable`, Entra throttling codes) the session **fails open** and the check is retried every two minutes. After a configurable window (default 60 minutes, from 0 to 1440, 0 meaning "end at the first failed check") the session ends as "IdP check failed". Problems that are ADG's own setup (an expired client secret, `invalid_client`, `invalid_scope`) count as not being able to check, never as the person's session ending.
5. **Maximum session age** (default 0 = no cap, otherwise 15 minutes up to 7 days). The session also ends at this age whatever the provider says, and never lasts longer than the provider's own lifetime when it is known (the no-refresh-token case above). Security Policies (session and idle timeouts) still apply on top.
6. **Provider logout.** Two public routes let the provider end sessions immediately:
   - **Front-channel logout** `GET /api/auth/sso/logout/frontchannel?iss=...&sid=...`. Ends the session that provider session id belongs to. With no `sid`, it ends the session the browser's own cookie belongs to. Always answers a bare 200.
   - **Back-channel logout** `POST /api/auth/sso/logout/backchannel` with the form field `logout_token`. The token is checked before anything ends: signature against the provider's keys, issuer, audience, the back-channel logout event, no `nonce`, an `iat` within 10 minutes, a `jti` that was never seen before (replay protection, stored in `sso_logout_jtis`) and a `sid` or `sub`. A `sid` ends that one session; only a `sub` ends all of that person's provider-backed sessions. Anything wrong answers the same `400 {"error":"invalid_request"}`.
   - Both are rate limited (60 calls a minute per address), listed one by one in the public surface test (never as a shared prefix), and act only while the setting is on. The URLs to register are shown on the SSO page.
7. **Signing out of ADG can also sign out at the provider** (setting "Signing out here also signs out at the provider", off by default). The sign-out response then carries the provider's `end_session_endpoint` address and the browser goes there, with `client_id`, an `id_token_hint` (kept sealed, only while this is on) and `post_logout_redirect_uri` (the console's sign-in page, only when the request came from a configured console origin).
8. **What ending a session does.** The ordinary revoke (`sessions.revoked_at`) with a reason (`idp_session_ended` or `idp_check_failed`), the provider tokens are erased, an audit entry `auth.sso.session_ended` is written with the reason "IdP session ended" or "IdP check failed" (and the cause: error code, AADSTS code, "max_age", "lifetime", the trigger), and every WebSocket opened with that session (dashboard live updates and remote shells) is closed. The person's next click returns 401 with the message **"Your organisation's sign-in session ended. Please sign in again."** and the console sends them to the sign-in page showing it. The same live-socket closing now also happens when an administrator ends a session in Administration > Sessions, and when someone signs out (before, sockets stayed open until they dropped on their own).
9. **Admin visibility.** The SSO page shows the settings, the URLs to register, and counts: open provider-backed sessions, how many have a refresh token, how many passed or failed their last check, the time of the last check, and how many ended in the last 24 hours (by the provider, and because the provider could not be checked). The Sessions tab marks provider-backed sessions and shows when each was last checked.

## Settings

| Setting | Default | Range |
|---|---|---|
| Keep sessions in step with the identity provider | off | on / off |
| Check every (minutes) | 15 | 5 to 240 |
| Longest session (minutes) | 0 (no cap) | 0, or 15 to 10080 |
| If the provider cannot be reached (minutes) | 60 | 0 to 1440 (0 ends at the first failed check) |
| Signing out here also signs out at the provider | off | on / off |

## Database (additive only, migration `20261201_ssosession_idp_sessions`)

`sso_config` gets five columns with defaults that change nothing. `sessions` gets `idp_backed` (default false) and `end_reason`. New tables `sso_sessions` (the provider side of a session, with the refresh token and ID token hint sealed with the existing secret box) and `sso_logout_jtis` (back-channel tokens already used). Refresh tokens are never logged, never returned by an API and never put in an audit entry.

## Microsoft Entra ID: setup

Use the v2.0 issuer, `https://login.microsoftonline.com/TENANT-ID/v2.0`, as before.

1. App registration (single tenant, platform **Web**), redirect URI as shown on the SSO page. Nothing new is needed for sign-in itself.
2. **Refresh tokens need the `offline_access` scope.** ADG adds it by itself to the sign-in request while the setting is on; leave the scopes box as `openid email profile`. Entra normally lets a person consent to `offline_access` on their own. If your tenant has user consent turned off, an administrator must grant admin consent for the app (API permissions, Microsoft Graph, delegated: `openid`, `profile`, `email`, `offline_access`, then "Grant admin consent"), or people will see a consent screen they cannot accept.
3. **Register the logout URL** (optional, makes a sign-out at Entra reach ADG at once): App registration > Authentication > **Front-channel logout URL**, enter the front-channel address shown on the SSO page (`https://YOUR-ADG/api/auth/sso/logout/frontchannel`). Entra loads it in a hidden frame when the person signs out of Entra; whether Entra adds `iss` and `sid` to it was not confirmed, and without them ADG can only end the session of the browser that loads it (which, in a hidden third-party frame, usually sends no cookie). So treat front-channel as a bonus and rely on the check below.
4. **Back-channel logout**: ADG supports it, but the Entra portal has no field for a back-channel logout URL on ordinary app registrations and Microsoft documents front-channel logout for these. Leave it unregistered unless your tenant offers it. Other providers that do offer it (Okta, Keycloak and others): register the back-channel address shown on the SSO page and enable "session required" so `sid` is sent.
5. To sign out of Entra when signing out of ADG, tick "Signing out here also signs out at the provider" and add the console's sign-in page (`https://YOUR-CONSOLE/login`) under Authentication > Redirect URIs of type Web as an allowed post sign-out address.

What Entra does that this relies on:

- **Revoke sessions** (Entra admin center > Users > the person > Revoke sessions, or `Revoke-MgUserSignInSession`) invalidates their refresh tokens. The next time ADG redeems the stored refresh token Entra answers `invalid_grant` with an AADSTS code (expected: 50173, 70043 or 700082) and ADG ends the session. It is **not** a signal Entra pushes to ADG: it is found at the next check, so the delay is at most the check interval (plus up to one minute for the background sweep).
- Disabling or deleting the person, a password change, and Conditional Access sign-in frequency rules end the refresh token the same way (50132, 50133, 53003, 70043 and others are treated as "session ended").
- Refresh tokens rotate: every successful redemption returns a new one, which ADG stores. A refresh token that was already used is rejected, which is why two checks are never run at once for one session.
- ADG does not declare Continuous Access Evaluation client capabilities (`cp1`), so Entra does not issue long-lived CAE tokens to ADG. If Entra still answers a refresh with a claims challenge, ADG ends the session.
- `expires_in` and `ext_expires_in` are recorded. `ext_expires_in` is Entra's outage allowance for access tokens and is not used to stretch sessions.
- An ID token from Entra lasts about an hour. For people who signed in before the setting was turned on, or if consent for `offline_access` was not given, that is the longest their ADG session lasts.

Other providers: Okta and Keycloak issue refresh tokens for `offline_access` (the application must allow the refresh token grant). Google issues one only with `access_type=offline`; ADG sends that, with `prompt=consent`, for `accounts.google.com`, and not the `offline_access` scope. A provider that issues none falls back to the ID token lifetime cap.

## How to test it (for the tester using Entra)

You need an Owner login in ADG, one Entra test user who can sign in to ADG with single sign-on, and rights to revoke sessions in Entra.

1. In ADG: Administration > Access Management > SSO > Sessions. Tick **Keep sessions in step with the identity provider**. For this test set **Check every** to 5 minutes. Save.
2. Sign out of ADG as the test user (or use a private window) and **sign in again with the Entra button**. This is needed: only a new sign-in gets a refresh token. If Entra shows a consent screen for permission to "maintain access to data you have given it access to", accept it.
3. As the Owner open Administration > Access Management > Session Mgmt. The test user's session shows "Single sign-on · IdP checked just now".
4. In Entra admin center open Users > the test user > **Revoke sessions**. (Or: `Revoke-MgUserSignInSession -UserId <id>`.)
5. Wait up to 5 minutes (the check interval) and click anything in the test user's ADG window.
   - **Expected:** the console goes to the sign-in page showing "Your organisation's sign-in session ended. Please sign in again."
   - If you do not click, the background check ends the session within about a minute after the five minutes are up: it disappears from Session Mgmt, and the live screens close.
6. As the Owner open the Audit log and look for **auth.sso.session_ended**. Expected reason "IdP session ended", with the AADSTS code in the details (write down which code you see).
7. Sign in again (it works, a new session is created and checked).
8. Optional: also try disabling the user in Entra, forcing a password change, a Conditional Access sign-in frequency policy, or signing out at https://myaccount.microsoft.com with the front-channel URL registered. Note which of them ADG reacts to and how fast.
9. Optional, the outage rule: set "If the provider cannot be reached" to 5 minutes, block the ADG server's access to `login.microsoftonline.com`, wait, and check that people keep working for 5 minutes and the session then ends with the reason "IdP check failed".
10. Set Check every back to a normal value (15 is the default) when done.

Tell us: the AADSTS code in the audit entry, how long it took from revoking to the sign-in page, whether Entra asked for consent at step 2, and whether the front-channel URL did anything.

## Not proven

- Everything above ran against a stand-in provider that imitates the documented responses. Real Entra answers (the exact error and AADSTS code after "Revoke sessions", whether a refresh in a tenant with Conditional Access answers with a claims challenge) are unconfirmed.
- Whether Entra sends `iss` and `sid` on the front-channel call, and whether it sends it at all when an administrator revokes sessions (expected: it does not, only on a sign-out the person makes at Entra).
- Back-channel logout against any real provider.
- Google, Okta and Keycloak refresh behaviour.
- The remote shell socket closing was written to listen for the same event as the dashboard socket and is covered by the dashboard test only.
- Turning the setting on signs out people who are already signed in once, within one interval after their ID token has run out, because they have no refresh token (this is the specified fallback, not a bug).

## Tests

`backend/test/sso-session.cjs` (service level) and `backend/test/sso-session-http.e2e.cjs` (HTTP, against a running backend), both using `backend/test/fake-oidc.cjs`; the public surface test lists the two new routes. Both are in `.github/workflows/backend-tests.yml`.
