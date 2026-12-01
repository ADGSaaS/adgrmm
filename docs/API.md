# ADG RMM public API (v1)

A small, versioned REST API for programs outside the console: for example a helpdesk app that wants to show a message on a user's PC, or a script that lists devices. Everything is under `/api/v1`.

The interactive description (OpenAPI, tag `api-v1`) is served at `/docs` on servers that run outside production, or when `SWAGGER=true`.

## Authentication

Make a key under **My account, API** (needs the right "Create and manage own API keys"). Send it on every call:

```
Authorization: Bearer adg_k_xxxxxxxxxxxx_yyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyyy
```

`x-api-key: <key>` is accepted as an alternative for tools that cannot set `Authorization`.

* A key is **shown once**. Only a hash is stored, so a lost key cannot be recovered: rotate it or make a new one.
* A key **belongs to a user and never does more than that user can**. The user's rights (role, group, and the customers they are limited to) are read again on every call. Take a right away from the user and every key of theirs loses it at once; disable the user and their keys stop.
* `/api/v1` accepts **only API keys**. A console sign-in (cookie or session token) is refused with `401 api_key_required`, so a browser can never drive it, and no CSRF protection is needed. The break-glass `ADMIN_API_KEY` is not accepted here and behaves as before everywhere else.
* The key id (`adg_k_` plus 12 characters) is public and shown in the console and in audit entries. The rest is the secret.

### What a key can be limited to

| Setting | Meaning |
| --- | --- |
| Scopes | `scripts:run`, `scripts:read`, `devices:read`, `runs:read`. A scope only works while the owner holds the right behind it (`automation.run`, `automation.read`, `devices.read`). |
| Script list | Only these saved scripts can be listed, run, or have their runs read. |
| Customer list / device list | Only devices of these customers, or exactly these devices. Always inside what the owner may see. |
| Expiry | Optional, up to five years. |
| Address list | Optional IP addresses or ranges (`203.0.113.7`, `198.51.100.0/24`, IPv6 too). Other addresses get `403 ip_not_allowed`. |
| Rate limit | Calls per minute per key (default 60, at most 1000). |

Keys can be **rotated** (new secret, same settings; the old key stops at once or after a grace period of up to 24 hours) and **revoked** (by the owner, or by an administrator with "View and revoke every API key"). Each key shows when and from where it was last used.

The address list uses the client address as the server sees it (see "Behind a proxy" below).

## Errors

Always JSON, always this shape:

```json
{ "error": { "code": "device_not_found", "message": "No such device, or this key may not use it." }, "requestId": "..." }
```

`details` is added where useful (for example the list of declared parameters). Codes include `invalid_api_key`, `api_key_required`, `key_revoked`, `key_expired`, `ip_not_allowed`, `owner_disabled`, `insufficient_scope`, `script_not_allowed`, `invalid_request`, `unknown_parameter`, `invalid_parameter`, `device_not_found`, `script_not_found`, `run_not_found`, `device_cannot_run_script`, `idempotency_key_reused`, `request_in_progress`, `rate_limited`. The `requestId` is also in the `X-Request-Id` header.

Rate limiting answers `429` with `Retry-After`; every answer carries `X-RateLimit-Limit`, `X-RateLimit-Remaining` and `X-RateLimit-Reset` (seconds). Many wrong keys from one address are throttled too.

## Endpoints

### `GET /api/v1/scripts` (scope `scripts:read`)

Saved scripts: id, name, description, platform, language, category, time limit, declared parameters. Never the script text.
Query: `limit` (1-200, default 50), `cursor`, `q` (name contains).

```bash
curl -s -H "Authorization: Bearer $ADG_KEY" "https://rmm.example.com/api/v1/scripts?q=toast"
```

```json
{ "data": [ { "id": "…", "name": "Show message", "platform": "windows", "parameters": [ { "name": "message", "required": true } ] } ],
  "page": { "limit": 50, "hasMore": false, "nextCursor": null } }
```

When `hasMore` is true, pass `nextCursor` as `cursor` for the next page.

### `GET /api/v1/devices` (scope `devices:read`)

Devices this key may use: id, hostname, name, customer, site, online (the agent checked in within five minutes), last seen, OS, agent id.
Query: `limit`, `cursor`, `q` (host name or alias contains), `customerId`, `online=true|false`.

```bash
curl -s -H "Authorization: Bearer $ADG_KEY" "https://rmm.example.com/api/v1/devices?q=reception&online=true"
```

### `POST /api/v1/scripts/{scriptId}/run` (scope `scripts:run`)

Runs a saved script on one device.

```json
{ "deviceId": "…", "parameters": { "message": "Printer maintenance at 3pm" }, "timeoutSeconds": 60, "wait": true, "waitSeconds": 20 }
```

* Give exactly one of `deviceId` or `agentId` (the agent's id or agent uuid).
* `parameters`: only the script's declared parameters; strings, numbers or booleans (up to 8 KB each). Unknown names are a `400`. They reach the script as environment variables named `ADG_<NAME>` (parameter `message` is `$env:ADG_MESSAGE` in PowerShell and `$ADG_MESSAGE` in bash), exactly as when someone runs the script in the console. They are never spliced into the script text, so a value cannot become code.
* `timeoutSeconds`: 10 to 3600; default is the script's own.
* `wait: true` waits for the result for up to `waitSeconds` (1-60, default 30).
* Answers **202** with the run (`status` `queued` or `running`) to poll, or **200** with the finished result when `wait` was true and the run ended in time.
* `Idempotency-Key: <up to 128 chars of letters, digits . _ : ->` makes retries safe: the same key with the same body returns the same run (header `Idempotent-Replay: true`), the same key with a different body is `409 idempotency_key_reused`. A call that failed to start releases its key. Keys are kept 24 hours.
* A device outside the key's reach is `404 device_not_found`, as if it did not exist. A device without an agent, or on a system the script does not fit, is `422 device_cannot_run_script`.

### `GET /api/v1/runs/{runId}` (scope `runs:read`)

```json
{ "id": "…", "status": "succeeded", "scriptId": "…", "deviceId": "…", "exitCode": 0, "stdout": "…", "stderr": "", "truncated": false,
  "createdAt": "…", "startedAt": "…", "finishedAt": "…" }
```

`status` is `queued`, `running`, `succeeded`, `failed`, `timeout` or `canceled`. Output appears when the run ends and is cut at 200,000 characters per stream (`truncated: true`).

## Device and customer variables in the script text

Parameters (above) reach a script as environment variables. A script can also ask for details about the device it runs on with `{{agent.<name>}}` (for example `{{agent.hostname}}`, `{{agent.customer}}`, `{{agent.site}}`) and for the device's customer's own custom fields with `{{customer.<field>}}`. These are different from parameters in one way that matters: **they are replaced with plain text before the script is sent.** The shell never sees a variable, only the text that took its place, so a line that holds only `{{agent.hostname}}` becomes the bare word `PC-01`, which PowerShell, bash and cmd all try to run as a command ("The term 'PC-01' is not recognized...").

The rules (unchanged):

* A name that is not known, or a value the device does not have, stops the run: nothing you wrote is run, and the run's output says which property was the trouble.
* A value is only put into the text when it holds nothing a shell could act on (no quotes, `$`, backticks, brackets, `;`, `|`, `&`, `<`, `>`). Otherwise the run stops the same way and says to read the environment variable.
* Every property is also an environment variable whenever a script uses any `{{agent.*}}`: `ADG_AGENT_<NAME>` (for example `ADG_AGENT_HOSTNAME`), and `ADG_CUSTOMER_<FIELD>` for customer fields. An environment variable is never parsed as code, so it is the safe way to read a value with odd characters.

* A script that is nothing but one variable (only blank lines and comments besides) is refused with a `400` whose message shows the fix (`Write-Output "{{agent.hostname}}"`): after replacement it would be a bare word that the shell tries to run as a command. This applies to saving a script, to every run, and to the editor's unsaved test run; the read-only preview still shows what such a script would become.
* The cmd shell of the Run script dialog fills variables in too (inside the batch text). Values holding `%` or `^` are not put into text either, because cmd reads them.

Three short examples per shell:

PowerShell

```powershell
Write-Output "{{agent.hostname}}"                         # quoted: a string
Write-Output $env:ADG_AGENT_HOSTNAME                       # the environment variable
Test-Connection -ComputerName $env:ADG_AGENT_HOSTNAME -Count 1
```

bash

```bash
echo "{{agent.hostname}}"                                  # quoted: a string
echo "$ADG_AGENT_HOSTNAME"                                 # the environment variable
ping -c 1 "$ADG_AGENT_HOSTNAME"
```

cmd (the Run script dialog on a device)

```bat
echo {{agent.hostname}}
echo %ADG_AGENT_HOSTNAME%
ping -n 1 %ADG_AGENT_HOSTNAME%
```

In the script editor, the Variables panel lists every property with what it is and inserts one where the cursor is; **Preview for a device** shows the script exactly as a chosen device would be sent it (or the clear message a run would stop with). A line that holds only a variable gets a warning in the editor, and a failed run whose error names the filled-in value shows a hint in the run history.

Two read-only endpoints serve the editor (console session, right `automation.read`; they are not part of `/api/v1`):

* `GET /api/scripts/variables` returns `{ agent: [{ name, token, env, description }], customer: [{ key, token, env, label, type }] }`.
* `POST /api/scripts/preview` with `{ deviceId, language, platform?, script, linuxScript?, macosScript? }` returns `{ device, applies, reason, language, used, ok, scriptText, problems, envNames }`. It uses the same function a real run uses, creates no job and no run, and needs the device to be one the person may see (otherwise `404`). When a run would stop, `ok` is `false`, `problems` says why and `scriptText` is the small script the device would get instead. Variable values are never in `problems`.

## Example: pop a message up on a user's PC

1. Create a script **Show message** (Windows, PowerShell) with a required parameter `message`. The agent runs scripts as SYSTEM, which cannot show a window on a user's desktop itself, so use `msg.exe`, which delivers to every signed-in session:

   ```powershell
   $text = $env:ADG_MESSAGE
   if (-not $text) { Write-Error "no message"; exit 1 }
   & msg.exe * /TIME:30 $text
   ```

   (For a real toast notification, install the BurntToast module on the machines and run the toast in the user's session through a scheduled task; the message still arrives as `$env:ADG_MESSAGE`.)

2. Make an API key with scopes `scripts:run` and `devices:read`, **limited to that script**, to your customers, and ideally to your app server's address.

3. Find the user's PC, then run the script:

   ```bash
   KEY=adg_k_xxxxxxxxxxxx_...
   BASE=https://rmm.example.com

   DEVICE=$(curl -s -H "Authorization: Bearer $KEY" "$BASE/api/v1/devices?q=RECEPTION-PC&online=true" | jq -r '.data[0].id')

   curl -s -X POST "$BASE/api/v1/scripts/$SCRIPT_ID/run" \
     -H "Authorization: Bearer $KEY" -H "Content-Type: application/json" \
     -H "Idempotency-Key: ticket-1042-notice" \
     -d "{\"deviceId\":\"$DEVICE\",\"parameters\":{\"message\":\"Your printer is fixed.\"},\"wait\":true,\"waitSeconds\":20}"
   ```

## Auditing

Every call is recorded in the audit log (category `api`): the key id and name, its owner, the endpoint, the target (script, device, run) and the outcome. Calls refused because of a revoked, expired or out-of-range key are recorded against that key; unknown keys are recorded once a minute per address. Key secrets, script text and parameter values are never written to the audit log. Making, rotating and revoking keys is audited too.

## Behind a proxy

The address list and the rate limits use the client address in the same way as sign-in does: `CF-Connecting-IP`, then the first `X-Forwarded-For` entry, then the socket address. Run the backend behind a reverse proxy that sets those headers itself and is the only way to reach the backend; if clients can reach the backend directly they can forge them.

## The demo

In the public demo, keys cannot be made and runs are refused; the lists are visible but empty.
