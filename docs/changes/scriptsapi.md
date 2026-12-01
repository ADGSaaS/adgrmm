# Scripts: output window, test runs, public API

Three related changes. The API itself is described in `docs/API.md`.

## What changed

### 1. Output window ("Enlarge")

Wherever script output is shown there is an **Enlarge** button: the script History list, the Run script dialog on a device, a bulk batch's per-device output, and the test run in the script editor. It opens the output in its own browser window (`window.open`, own route `/output`), which you close with the window's X while you keep working.

In the window: monospace text with line numbers, a wrap toggle, search (Ctrl+F, Enter / Shift+Enter or the arrows for next / previous, match count), Copy, Download .txt, ANSI colour rendering, a stdout / stderr filter (stderr lines are tinted and marked `!`; where the source keeps one combined log there is no split), and a live refresh every two seconds while the run is still going, with a Follow switch. The output is untrusted and is only ever rendered as text, never as HTML.

The window loads from a new read endpoint, `GET /api/scripts/runs/:runId/output` (needs `automation.read` and sight of the device's customer). It returns the whole output, where the History list keeps only the first 20,000 characters.

### 2. Test on device (script editor)

A **Test on device** button in the editor runs the current, **unsaved** editor content on a device for real. It uses the chosen parameter values, interpreter, time limit and, for scripts on several systems, the part that fits the device. Nothing is saved.

* Only devices flagged as **test devices** can be targeted. Flag one on the device page (Test device switch) or in bulk on the Devices list (Actions, Flag as test device). The picker lists only flagged devices; with none it explains how to flag one.
* Rights: `scripts.test` (run a test), `scripts.test.manage` (flag devices). Neither is held by the Operator or Viewer roles; Admin and Owner have them. The flag changes are audited per device.
* The server enforces the rule: `POST /api/scripts/test-run` re-reads the flag from the database, and `ScriptsService.runDraft` checks it again next to the code that starts the job. A crafted call to a device that is not flagged gets `403` and creates no job. The person's customer access applies too.
* The draft goes the same way a saved script does: the server creates the job, and the dispatcher signs it for the agent (the agent runs nothing that is not signed for it). A browser cannot hand an agent anything, and extra fields in the request (a job id, a signature, an agent id) are ignored.
* Limits: time limit at most 600 seconds, 10 test runs per person per 10 minutes (counted from history, so it survives restarts). The confirmation dialog shows the target, interpreter, limits and what is recorded.
* History records the run as `Test run: <name>` with kind `test`, the person, and a SHA-256 fingerprint of what ran (`draftHash`). The audit log records `script.test_run` with the same fingerprint, never the text.

### 3. Public API (`/api/v1`) and API keys

Per-user keys with scopes, allow-lists, expiry, address lists, rate limits, rotation and revocation; endpoints to list scripts and devices, run a script (with `wait` and `Idempotency-Key`) and read a run. Key management is under **My account, API** (everyone with `apikeys.own`) and administrators with `apikeys.admin` see and revoke all keys. Details, error codes and curl examples (including the "show a message on a user's PC" example) are in `docs/API.md`.

The existing personal-token screen under My account, API was a mock with no backend; it is replaced by the real key screen. The old `ADMIN_API_KEY` behaviour is untouched.

## Database

Migration `20261130_scriptsapi_keys_and_test_devices` (additive only): `devices.is_test_device` and `test_device_set_at`; `script_runs.kind`, `draft_hash`, `api_key_id`; new tables `api_keys` (hash only) and `api_idempotency`. Existing rows keep working (all new columns are nullable or default false). `schema.prisma` has the new columns on existing models; the two new tables are raw SQL like other recent tables.

## Other files touched

`backend/src/auth/policy.ts` (permission keys), `audit-routes.ts` (the new routes record their own events), `demo-mode.rules.ts`, `devices.service.ts` (`isTestDevice` in device rows), `main.ts` (OpenAPI security schemes), `backend/types/stubs/index.d.ts` (the repository's type stubs gained `ArrayMaxSize`, `ApiOperation`, `ApiResponse`, `ApiSecurity`, `ApiHeader`), `.github/workflows/backend-tests.yml` (two new tests).

## How to test it

Set up: sign in as an Owner. Have one Windows test machine (or a throwaway VM) with the agent, and one real machine.

1. **Flag a test device.** Open the test machine, switch on Test device. Open the real machine and leave it off. On Devices, tick two machines, Actions, Flag as test device, confirm, then take the flag off the second with Remove test device flag.
2. **Test on device.** Automation, Scripts, New script. Type `Write-Output "hello from $env:COMPUTERNAME"`. Click Test on device. Check the dialog shows only the flagged machine, the summary (target, 120 seconds, limits), run it, and see the output appear. Change the text without saving and run again: the new text runs. Close the editor without saving: no script was created, and History shows `Test run: ...` marked "test run". With no flagged devices the dialog explains how to flag one.
3. **Server-side rule.** Try the same call against the real machine with your browser's developer tools, or curl with your session: `POST /api/scripts/test-run` with the real machine's id. Expected: 403 "not flagged as a test device".
4. **Output window.** Run a script that prints a lot (`1..5000 | % { "line $_" }`) and one that writes to stderr (`Write-Error boom`). In History, open the run and click Enlarge. Check: separate window, line numbers, wrap toggle, search with next / previous, Copy, Download, the stderr filter, and that closing the window leaves the console as it was. Try a script that prints `Write-Host "$([char]27)[31mred$([char]27)[0m"`: the text shows red. Run a slow script (`Start-Sleep 30; "done"`) and watch the window refresh by itself.
5. **API key.** My account, API, New API key: name it, tick `scripts:run`, `devices:read`, `runs:read`, limit it to one script, and create. Copy the key (shown once; reopen the page to see only its id). Follow the curl example in `docs/API.md` against your server. Check: run returns 202; `GET /api/v1/runs/<id>` shows the result; with `"wait": true` you get the result in the same call; the same `Idempotency-Key` twice gives the same run; a script outside the list is refused; the audit log (category api) shows each call with the key id.
6. **Key lifecycle.** Rotate with a one hour grace period: both keys work; the old one stops after the hour. Revoke: calls fail at once with `key_revoked`. Make a key with an address list that excludes your address: `ip_not_allowed`. Make a key with a rate limit of 3 and call four times: `429` with `Retry-After`.
7. **Cookies cannot use it.** In a browser signed in to the console open `/api/v1/devices`: `401 api_key_required`.

## Not proven / known limits

* Nothing here was run against a real agent: jobs were created, signed and queued, and results were simulated in the database. The Windows and Linux agents are unchanged. A real test run, and the `msg.exe` example, need trying on a machine.
* The rate limits (per key, and for bad keys per address) are counted in server memory, so with several backend processes each one counts for itself. Test-run limits come from the database and hold across processes.
* The address list and the bad-key throttle trust the same forwarded-address headers as sign-in does; they are only as reliable as the reverse proxy in front of the backend.
* Output is shown after the run ends: agents send the whole output once, so "live refresh" shows the status changing and then the output, not a line-by-line stream.
* `scripts:read` lists names and parameters only; there is no API to read or change script text.
* The API runs one script on one device per call.
* The drift check in `backend-tests.yml` (`prisma migrate diff`) already reports many differences on `main` (tables created by raw SQL); this change adds the two new tables to that list.

## Variables in script text

`{{agent.hostname}}` and the other variables are replaced with plain text before a script is sent, so a script that is only `{{agent.hostname}}` becomes a bare word that the shell runs as a command. The script editor now explains this (Variables panel with click-to-insert, a warning on such a line, Preview for a device, and a hint in the history when a run failed that way). The rules and examples for PowerShell, bash and cmd are in [../API.md](../API.md), section "Device and customer variables in the script text"; the details of this change are in [mobileux.md](mobileux.md).
