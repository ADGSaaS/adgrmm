# Agent recovery after a long outage, and a safe uninstall

Branch `feat-agentrecon`. Agent version numbers are not bumped here; the release step does that. The backend fix helps every agent already in the field; the agent changes need the next agent release.

Tester report: an Azure VM was deallocated, started again, the device never showed healthy again, the tray said "last check 35 hours ago", and Restart Agent from the tray did not help. Second report: `uninstall.ps1` failed with "Access to the path 'AdgRmm.Agent.exe' is denied" because it did not stop the agent.

## 1. Why the device stayed quiet (ranked, with evidence)

What the report itself tells us: the tray gets its status from the server through the agent (`GET /api/agent/tray/status`, with the agent token). It showed a last check-in of 35 hours, so the agent could reach the server and its token was accepted, but the server's `last_check_in_at` for the device was not moving. A restart of the agent did not change that, so whatever stopped the check-in was deterministic on that machine, not a one-off hang or a stale socket.

1. **A heartbeat the database refused, rolling back the check-in with it (most likely; server side, fixed).** `AgentsService.updateFacts` wrote `last_check_in_at` and the device facts in one transaction. Postgres refuses a NUL character (`\u0000`) and a lone surrogate inside a `jsonb` value. Checked against postgres:16: `select '{"a":"x\u0000y"}'::jsonb` fails with "unsupported Unicode escape sequence", and `'{"a":"\ud800"}'::jsonb` with "invalid input syntax for type json". The facts are text read from WMI and the registry on the device (names, versions, strings), so one such value makes every ping a 500 for as long as the value stays the same; the check-in is rolled back with it, and the agent restarts into the same facts. Over-long names were also a 400 for the whole ping (`@MaxLength` on hostname, version, address, user). The same class of bug had already been fixed for the software inventory (`dbText`), but not for the ping. Everything else keeps working (tray, tasks, check results), which fits the report exactly. The agent only logged the failure once per five minutes as "Heartbeat failed: Response status code does not indicate success: 500", with no body, so nothing said why.
   Not proven on the tester's machine: that one of their fact strings contained such a character. It is the only mechanism found in the code that matches all the symptoms (quiet for a day and a half, restart does not help, other agent calls work).
2. **The agent had no way to degrade and no memory of why it failed.** Every failure was retried at the normal interval with the same full report, forever, and the log line had only the status code. Fixed: from the second failure with a server answer (400 or 5xx) the agent sends the report without facts, and from the fourth with nothing but who and where. A device that is heard from, even thinly, is online, and the health block says it sent less.
3. **Heartbeat interval from the settings was used unchecked.** `PollIntervals.HeartbeatSeconds` went straight into `Task.Delay`. A zero spins, and a stray large value (126000 seconds is exactly 35 hours) would read as "offline for 35 hours" with a healthy process. Now clamped to 15 s to 5 min.
4. **Wall-clock dependence after a resume (hardened, not shown to be the cause).** The facts refresh, the warning throttle and the lateness figure used `DateTimeOffset.UtcNow`. A VM that resumes with an old date makes `now - last` negative, so facts were never refreshed and warnings were suppressed until the clock caught up. These now use a monotonic stopwatch. `Task.Delay` was already monotonic, so the beat itself could not be delayed by a clock jump. A wrong clock does break TLS certificate validation (certificate "not yet valid") when pinning is off; that fails each try, and the next try works once the clock is right, because nothing is cached from a failed handshake. It is now classified as `tls` and logged with the device's UTC time and a hint, and the device page shows the clock skew.
5. **Dead connections after a network loss (hardened).** The shared handler already retired idle connections after a minute (previous round). After any network-level failure the handler is now thrown away entirely (`HTTP_RESET`), so no socket, name resolution or handshake state is reused. The Linux agent had a plain `HttpClient` with infinite pooled-connection lifetime; it now has the same limits. The long-lived websockets (job channel, shell, console, tunnel) now send a keep-alive ping every 20 s so a socket that died silently is noticed by the failed write and the reconnect loop runs.
6. **A stuck loop.** The previous round time-boxed the known blocking calls. If some other call blocks forever in native code, nothing noticed. A watchdog now ends the process when the heartbeat loop has made no progress for 15 minutes (longer than any wait or time box in it), logging `HEARTBEAT_STUCK`; the service is registered to restart on failure, so Windows starts it again.
7. **Tray Restart Agent (cannot have helped, and could fail silently).** It started `cmd /c ping ... & net stop & net start` as a child of the service. If the service was wedged, `net stop` waited and `net start` then failed with nobody looking, and the tray said "Restarting. It will be back in a moment." regardless. Now the service starts `AdgRmm.Agent.exe --restart-service <pid>` as a separate process which stops the service, waits 30 s, ends the process if it did not stop, and starts the service again with retries, writing to `C:\ProgramData\AdgRmm\Logs\restart.log`. If the agent does not answer on the pipe at all, the tray now says so and tells the person to ask an administrator to restart the "ADG RMM Agent" service (an ordinary user cannot; the service's permissions deny it on purpose).
8. **Server side, considered and not supported by the code.** No ban list or throttle applies to the ping route (`AgentTokenGuard` only looks the token up; the auth rate limiter is on enrollment). The agent network gate is Off by default and, when on, answers 403 identically to every agent route, so tray calls would fail too (the agent now logs 403 as `forbidden`). A token is never expired by age. A long gap leaves no stale session: presence is just `last_check_in_at`. Token loss would show as 401, which is now logged distinctly. The agent persists no retry or backoff state (only `agent.config.json`), so no state file can keep it waiting after a restart.

## 2. What changed

Agent (Windows, shared, Linux):

- `agents/shared/AgentRecon.cs` (new, pure logic): bounded jittered backoff (`NextDelay`: interval after success, 10 s doubling to 5 min after failures, plus or minus 20 percent, never below the interval, never above 6 minutes whatever the count), interval clamp, failure classification (`dns`, `connect`, `timeout`, `tls`, `unauthorized`, `forbidden`, `ratelimited`, `rejected`, `servererror`, `other`), `LinkState` (last success, last error, next retry, kept on the monotonic clock and reported as ages), the loop watchdog test, websocket keep-alive.
- Heartbeat: monotonic time for every interval, clamp, backoff with jitter, classified errors with the server's reply text (cut to 160 characters), `HEARTBEAT_RETRY` log line (first of each kind, then every 5 minutes: kind, reason, local UTC time, seconds to next try), `HEARTBEAT_RECOVERED` with outage length, connection reset on network errors, degraded reports, watchdog.
- Health block (`agentHealth`): added `lastErrorKind`, `outageSec` and `outageFailures` (on the first beat that gets through), `degraded`, `localUtc`. The server adds `clockSkewSec` (positive: the device is behind). The device page "Agent sessions" row now says things like "it was out of contact for 35 h (420 failed tries, could not connect to the server) and came back", "sent a reduced report", "the device's clock is 2 days behind".
- Tray: the status answer carries the agent's own record (`agentLink`: failures, last success age, last error, seconds to next retry). "Connected to support" now shows the agent's own last success (as an age on its own clock, so a wrong date on the PC cannot distort it), the last problem and when it retries; the tooltip shows the reason when the server cannot be reached. Restart as above.
- Linux agent: bounded jittered heartbeat backoff, classified retry lines, pooled-connection limits.
- Not changed on purpose: the other loops (task polling every 10 s with 5 s error delay, websocket reconnects every 5 s) were already bounded and constant, with no growth to cap.

Backend:

- `updateFacts` writes the check-in first, on its own; the facts patch is best effort (a refusal is logged once per 10 minutes per agent and the ping still returns 200).
- Facts are cleaned before storing (`cleanJsonValue`: NUL and lone surrogates removed, text cut to 4000, depth 12, 500 items per level); names are cleaned with `dbText`; over-long hostname, version, address and user are cut instead of refused (DTO `@Transform`).
- `cleanAgentHealth` keeps the new fields (whitelisted; the kind must be lowercase letters).

Tests:

- `dotnet run --project agents/tests/AgentCoreTests` (new `ReconTests.cs`, 41 checks): delay bounds for any failure count, growth, jitter, a bad random source; interval clamp including 35 hours; every error kind; the link record under wall-clock jumps of plus and minus 400 days; lateness on the monotonic clock; the watchdog thresholds; a simulated 35 hour outage with the wall clock set 900 days off and corrected: first success within 6 minutes of the network returning, about 420 tries; the health block's wire shape. All tests pass.
- `backend/test/agent-health.cjs` (units for the new health fields and `cleanJsonValue`) and `backend/test/agent-ping-recover.e2e.cjs` (database: a ping after 35 hours of silence, NUL and lone surrogates in names and deep in facts, over-long names, a thin report, the health block and clock skew). Added to `.github/workflows/backend-tests.yml`. Run against a throwaway postgres:16 container; `npx tsc -p tsconfig.json` clean.
- Windows and Linux agents build (`dotnet build -c Release`).

## 3. If it still happens: what the tester should capture

1. On the device page, the **Agent sessions** row after the update (error kind, outage, degraded, clock skew). On an older agent: the device's last-response time and whether the tray shows the device name (proves the token works).
2. The agent log `C:\ProgramData\AdgRmm\Logs\agent-YYYYMMDD.log` for the whole window: `HEARTBEAT_RETRY` (kind and reason), `HEARTBEAT_RECOVERED`, `HTTP_RESET`, `HEARTBEAT_STUCK`, `HEARTBEAT_LATE`. A line "the server answered 500" or "400" with a body means a server-side refusal of the report (cause 1); `dns`/`connect`/`timeout` means the network; `tls` means check the clock or a proxy.
3. `C:\ProgramData\AdgRmm\Logs\restart.log` after using Restart Agent.
4. `Get-Service AdgRmmAgent | Format-List *` and `sc.exe qc AdgRmmAgent`, `sc.exe qfailure AdgRmmAgent`.
5. Event Viewer: Application log source "ADG RMM Agent"; System log Service Control Manager (7000, 7009, 7023, 7031, 7034) and Kernel-Power, around the start.
6. `w32tm /query /status` and `w32tm /query /source` (is the clock right and syncing), `Get-Date -Format o`.
7. Outbound checks from the device: `Test-NetConnection <server-host> -Port 443`, `Resolve-DnsName <server-host>`, and `Invoke-WebRequest https://<server>/healthz -UseBasicParsing`. On Azure also note whether the public IP changed after the deallocation and whether an agent network list is in use (a 403 would show as `forbidden`).
8. On the server: the backend log line "the heartbeat was recorded but its facts were not stored" (cause 1 still hiding in a new shape) and any 4xx/5xx on `POST /api/agent/ping` for that device.

## 4. Uninstall

`agents/windows/AdgRmm.Agent/scripts/uninstall.ps1` (shipped in the agent package by `agents/build-packages.ps1`, unchanged path) is rewritten. The old one only ran `Stop-Service -Force` without waiting, then deleted the folders: the service was still stopping, and the tray and capture helper in user sessions kept running from the install folder, so `AdgRmm.Agent.exe` was locked.

Now:

- Not an administrator: asks for rights (UAC) and passes its options on; if refused, or with `-NoElevate`, it says so and exits 5.
- Finds the real install folder from the service's registered path (the installer uses `C:\Program Files\AdgRmm\Agent`), and refuses to delete a folder that does not look like the agent's (drive root, Program Files, Windows folder, unrelated folders).
- Runs from a temporary copy when started from inside the install or data folder, and removes the copy afterwards.
- Service: turns off its restart-on-failure actions and sets it disabled (the installer registered automatic restarts, which would bring a killed agent back), stops it and waits (default 30 s, `-StopTimeoutSeconds`), ends its process tree if it does not stop, deletes it, and checks that it is gone.
- Ends every process whose executable is under the install folder, in every session (tray, capture helper), repeated between deletion retries.
- Removes scheduled tasks `ADG RMM Agent Update`, `ADG RMM Agent Recover` and `AdgRmm.*` (the remote console's capture tasks); any start-up entries, firewall rules and programs-list entries pointing at the install folder (the installer makes none today); the event log source.
- Deletes the install folder, its `.update`, `.prev` and `.failed` siblings and an empty `AdgRmm` parent, and (unless `-KeepData`) `C:\ProgramData\AdgRmm` and each user's `AppData\Local\AdgRmm` tray folder. With `-KeepData` it keeps config, identity and logs and removes only the unpacked program cache. Deletion retries 8 times, one second apart; anything still locked is scheduled for deletion at the next restart (`MoveFileEx` with the delay-until-reboot flag).
- `-DryRun` lists what would be done. A log is written to `%TEMP%\adgrmm-uninstall-<time>.log` (with a transcript) and its path is printed.
- Exit codes: 0 removed, 3010 removed except for files that go at the next restart, 1 not fully removed, 5 not administrator.
- If the folder is the current directory of the PowerShell window that started it, Windows will not delete the (by then empty) folder itself; the script says so and schedules it for the restart.

There is no "uninstall agent" action in the backend or the console today (only software uninstall, which refuses the ADG agent itself), so nothing there needed to change; a future remote action should run this script as SYSTEM from a scheduled task, as the recovery action does, because it ends the agent that would otherwise run it.

Tests without administrator rights: `powershell -NoProfile -ExecutionPolicy Bypass -File agents/tests/uninstall-tests.ps1` (parse check, ASCII check, path and folder safety, service path parsing, retry, tree removal including a file held open, exit codes, and exit 5 when not elevated). 27 checks, all pass.

### Manual test plan (a Windows test machine with the agent installed, in an elevated PowerShell)

1. The tester's exact failure: `cd "C:\Program Files\AdgRmm\Agent"` then `& .\uninstall.ps1`. Expect: "Running from a temporary copy", the service stopped, the tray (if showing) ended, folders deleted, "ADG RMM agent removed." and exit code 0 (`$LASTEXITCODE`). Because the window is inside the folder, you may instead see "Only the empty folder ... is left"; close the window and delete it, or restart.
2. Dry run first: `& .\uninstall.ps1 -DryRun` changes nothing and lists the steps.
3. Wedged service: attach a debugger or suspend the agent process (`Get-Process AdgRmm.Agent | ...` with a tool such as Process Explorer), run the uninstall with `-StopTimeoutSeconds 10`; expect "did not stop in time. Ending its process", and the service stays gone (no automatic restart).
4. Tray running: sign in with the tray visible, run it; the tray icon must disappear and the folder be deleted.
5. Locked file: open `AdgRmm.Agent.exe` in a program that holds it, run it; expect the retry lines, then "Restart the computer to finish removing ..." with exit 3010. After a restart the folder is gone.
6. `-KeepData`: `C:\ProgramData\AdgRmm\agent.config.json` and `Logs` remain, `dotnet-bundle` is gone; reinstalling with the console's installer reuses the device identity.
7. Not elevated: run from a normal prompt; expect the UAC prompt. Decline it: message and exit 5. From a non-interactive context without rights: exit 5.
8. Afterwards: `Get-Service AdgRmmAgent` fails, `schtasks /Query | findstr /i "ADG AdgRmm"` is empty, the log path printed at the end exists.

### Restart Agent (tray) test plan

1. Normal: Restart Agent in the tray; within about 30 seconds `Get-Service AdgRmmAgent` is Running with a new process id; `restart.log` shows the steps.
2. Wedged: suspend the agent process, use Restart Agent from the tray (the pipe is answered by the same process, so if the whole process is suspended the tray says it does not answer; with only the heartbeat blocked it works): expect "did not stop in 30 seconds; ending its process" and a started service.

## 5. Risks and not proven

- Nothing here ran against a real deallocated VM or the tester's machine. Cause 1 is the best match in the code but is inferred, not observed; the device page and log lines above will confirm or rule it out after the update.
- The watchdog ends the process after 15 minutes without loop progress; a false positive would restart the service (one restart, then normal). The thresholds are above every wait and time box in the loop.
- The Windows host code (service restarter, tray bridge, uninstall script's elevation, UAC, process kills, `MoveFileEx`) builds and its logic helpers are tested, but the end-to-end behaviour needs the manual plans above on a real machine. The uninstall script was not run elevated here.
- The websocket keep-alive relies on a failed write to notice a dead socket (the framework version in use has no pong timeout), so detection can take as long as the TCP retransmission timeout.
- The frontend change (device page row) was written but not type-checked or built in this worktree.
