# Agent fixes: uninstall by the program's own registry entry, and devices that went offline while locked

Branch `feat-agentfix`. Agent version numbers are not bumped here; the release step does that. The new Windows agent behaviour needs the next agent release; the backend and UI changes work with older agents (they simply show no registry uninstall for devices whose inventory has no ids yet).

## 1. Uninstall using the registry's own uninstall strings

### What changed

- **Inventory** (Windows agent): every row of the software list now carries a stable id (`regId`, a hash of scope, user, registry view and key name) and facts about how it could be removed: `silent` is `msi`, `quiet` (the program registered a QuietUninstallString), `none`, or `refused`; plus `msi`, `hasUninstallString`, `security` and, when refused, the reason. It covers HKLM 64-bit and 32-bit (WOW6432Node) and, as before, every real user's own hive (a signed-in user's, or a profile's NTUSER.DAT loaded for a moment). No command string is ever sent to the server.
- **Server**: `POST /api/devices/:deviceId/software/uninstall` with `{ regId, mode?, customArgs?, confirmSecurity? }`. Permission `software.install`. Audited as `software.uninstall.registry`. In the demo it is refused like every other write that is not on the demo allow list (the button is visible, the call is inert). It queues an ordinary signed `software_install` task (`action: uninstall`, `method: registry`), so history, retry and the install log work as before. The target must be one of that device's own reported programs, the device must be online (a removal is not queued for later), and the same program is not queued twice. Migration `20261130_agentfix_software_regid` adds `agent_software.reg_id` and `uninstall_info`.
- **Agent**: finds the key by id in its own registry, refuses what it must not remove, builds the command, runs it with a timeout, captures exit code and output, then **re-reads the registry** to confirm the entry is gone.
  - Chosen method: MSI products run `msiexec /x {ProductCode} /qn /norestart /L*v <log>` and the log tail is returned. Otherwise the program's own QuietUninstallString is run exactly as registered. Otherwise a known switch is used only when the uninstaller is positively identified by its own bytes (Inno Setup: `/VERYSILENT /SUPPRESSMSGBOXES /NORESTART`; NSIS: `/S`; a file merely named `unins000.exe` is not assumed to be Inno). If none applies the result says so and the technician can choose **custom switches** (added to the registered command) or **interactive** (the uninstaller is shown on a signed-in user's desktop and the registry is watched until it is gone or the time runs out).
  - Nothing goes through a shell. Uninstall strings that run `cmd`, `powershell`, scripts, `rundll32`, or give no full path are not run. An `msiexec` string with no product code is not run.
  - Account: HKLM programs run as SYSTEM; per-user programs run inside that user's session (a disconnected RDP session counts), and fail clearly if that user has no session.
  - Exit 0, 1641 and 3010 are success; 1641 and 3010 say a restart is needed. A success exit with the entry still listed is reported as a failure. A failing exit with the entry gone is reported as removed, with the code shown. A timeout is stopped and reported. NSIS-style uninstallers that hand off to a copy of themselves are watched for up to three minutes.
  - Guards: the ADG agent itself, `SystemComponent`, `NoRemove`, updates (`ParentKeyName`, hotfix/update names) are always refused. Security software (Defender, CrowdStrike, Sophos, SentinelOne, and similar) needs `confirmSecurity: true`, enforced by the server and again by the agent.
  - Custom switches: at most 200 characters, no control characters, none of `& | ; < > ^ % \` $ !`, validated by the server and the agent.
- **UI** (software tab): each Windows row shows **Uninstall…** with the method in words; a dialog offers silent / custom switches / interactive, and a confirm box for security software. Rows that cannot be removed show why. The result, including the uninstaller output and the MSI log tail, appears in the existing install history (method "Program's own uninstaller"). Chocolatey stays as a separate menu item for rows that match a library entry. Linux rows and rows from agents that report no ids keep the previous behaviour.

### Tests

- `agents/tests/AgentCoreTests/RegistryUninstallTests.cs` (103 checks): parsing (quoted paths, MSI codes, missing quiet string, per-user keys, malformed values, long and control characters), stable ids, command construction (weird DisplayNames with quotes, `&`, `|`, `;` never reach the command; weird custom switches are rejected), guards, the runner against a fake registry and fake processes (verify-after, 3010/1641, timeout, unreadable registry, per-user without a session, interactive, NSIS delayed removal, MSI log tail), and one real-registry test under a throwaway HKCU key (Windows only; on other systems it prints "SKIPPED ... needs Windows" and counts as a pass).
- `backend/test/registry-uninstall.cjs` (request checking, inventory cleaning, audit entry, demo refusal, permission) and `backend/test/registry-uninstall.e2e.cjs` (database: ids stored and listed, task payload, duplicates, offline, other device, security flag), both added to `.github/workflows/backend-tests.yml`.

### Not proven

- Nothing here has run against a real MSI, Inno, NSIS or vendor uninstaller on a real machine, or against a real per-user hive in a live session. The Windows host code (process start, `CreateProcessAsUser` with a raw argument string, the visible launch) compiles and its logic is tested through the fake host only.
- The interactive mode on a locked console shows the window behind the lock screen until the user unlocks.
- A per-user MSI log is not written (the user cannot write to the agent's private folder); the exit code and the registry check still apply.
- The frontend was type-checked, linted and built (`next build`) but the software tab was not exercised in a browser against a live backend.

## 2. Device shows offline and metrics stop while the screen is locked

Tester report: "Appears screen was locked for an extended period of time and adg thought the agent was offline. As soon as I logged in it went from offline to online. Metrics don't log either." Power plan is never-sleep; access is by RDP only.

### What the code shows (evidence)

- **Presence** is `agents.last_check_in_at` within 5 minutes. Before this change only `POST /api/agent/ping` wrote it. Task polling and check-result uploads did not. (`backend/src/devices/devices.service.ts`, `agents.service.ts`.) Offline alerts use the same column. So the heartbeat loop alone decides online/offline; metrics are sent by a separate loop (`CheckRunnerService`) and do not affect presence.
- **No session-dependent helper is involved.** The agent is a SYSTEM service in session 0. Heartbeat and metrics do not go through the capture helper, a tray process or any user token: `GetSystemTimes`, `GlobalMemoryStatusEx`, `DriveInfo`, `NetworkInterface` statistics, and PhysicalDisk counters that are already time-boxed (`WindowsCheckProbes`). The capture helper only runs during a remote console session. The tray bridge listens on a pipe and starts trays; it does not feed the heartbeat. The agent does not subscribe to session change events at all, so there is no session-change handler that could break.
- **Unbounded calls in the heartbeat loop** (found and fixed): each beat ran `SystemInfoCollector.GetInteractiveUserProbeSafe()` synchronously inside the loop. It queries WTS and then WMI `Win32_ComputerSystem.UserName` with `ManagementObjectSearcher` and **no timeout**, and `WmiSingle`/`WmiMulti` (also used by the hourly device-facts collection, which was awaited with no time limit) had none either. One WMI provider that does not answer stops the heartbeat loop at that line forever, with no log, and the device goes offline after 5 minutes. WMI answers that depend on the interactive session are the plausible link to a locked or disconnected session, and a hang that resolves when the user signs in matches "as soon as I logged in it went from offline to online". The loop also had no record of its own health, so there was nothing to read afterwards.
- A per-beat `HttpClient` was never disposed, and the pooled connection handler kept connections forever; a connection that died silently (for example a network adapter that powers down when idle) could be reused until its 30 second timeout.

### Ranked hypotheses

1. **The heartbeat loop blocked on an unbounded session-sensitive call** (WMI user lookup or the hourly facts collection). Fits: heartbeat stops, metrics may continue or not depending on what else is blocked, recovery on sign-in. Evidence: code above. Not reproduced on a real locked session.
2. **The agent process or the network was suspended or dropped while the console was locked** (adapter power management, Modern Standby or connected standby on the console session, a router dropping state). Fits "metrics stop too". Evidence: none in code; plausibility only. The pooled-connection handling made recovery from a dead socket slower than needed.
3. **A server-side reason**: presence depended on the ping alone. Not the cause of a real outage, but it made any loop-level stall look like "offline" even when the agent was still polling tasks and uploading metrics.
4. Considered and not supported by the code: heartbeat through the capture helper, a user-token performance counter, a session-bound timer, SERVICE_CONTROL_SESSIONCHANGE bugs (not handled at all), the backend deriving offline from missing metrics (it does not).

### Fixes made (all safe whichever hypothesis is right)

- Heartbeat: the session list, the signed-in user lookup and the hourly facts collection are each time-boxed (10 s, 10 s, 120 s). On a timeout the last answer is used, a warning is logged, the facts retry in 10 minutes, and the heartbeat still goes out. Every WMI query in `SystemInfoCollector` now has an 8 second timeout. The user shown for the device falls back to the session list, so a locked or disconnected session still shows its user. The per-beat HttpClient is disposed.
- Connections: the shared handler is now a `SocketsHttpHandler` that retires idle pooled connections after 1 minute and any after 5 minutes, with a 15 second connect timeout (certificate pinning behaves as before).
- Server presence: any authenticated agent call (task polling, check results, software reports, tray calls) now refreshes `last_check_in_at`, at most once per 30 seconds per agent. A stalled heartbeat loop with a working agent no longer reads as offline.
- Check runner: logs `CHECK_RUNNER_LATE` when a pass starts long after it was due.
- Diagnostics: the heartbeat now sends `agentHealth`: every session with its state and lock flag, console session id, `unattended`, how late the beat ran (`lateSec`), consecutive failures, last error and time, last success, probe time and timeouts, service uptime and beat count. The server stores a cleaned copy under `facts.agent_health` and the device page shows an **Agent sessions** row (for example "alice (locked)", with any problem in amber). Log lines at Information: `SESSION_CHANGE` (lock, unlock, disconnect, sign-in, with before and after), `HEARTBEAT_RECOVERED`; at Warning: `HEARTBEAT_LATE`, `CHECK_RUNNER_LATE`, and each timeout above.

Tests: `agents/tests/AgentCoreTests/LivenessTests.cs` (27 checks: lock, unlock, RDP disconnect, nobody signed in, a hung lookup on every beat still sends all beats, six hour gap shows as lateness, failure runs, wire shape) and `backend/test/agent-health.cjs` plus the e2e case for the ping.

### What the tester should capture if it happens again

1. After updating the agent: on the device page, the **Agent sessions** row and the facts (it records `lateSec`, `consecutiveFailures`, `lastError`). If the device is offline in the console, note the time of its last response.
2. The agent log `C:\ProgramData\AdgRmm\Logs\agent-YYYYMMDD.log` for the whole offline window. Look for `HEARTBEAT_LATE`, `CHECK_RUNNER_LATE`, `SESSION_CHANGE`, `Heartbeat failed`, "did not answer in time". A gap with no lines at all, followed by `HEARTBEAT_LATE`, means the process was suspended (hypothesis 2). Lines about the user lookup or facts timing out mean hypothesis 1. `Heartbeat failed (N in a row)` followed by `HEARTBEAT_RECOVERED` means the network or server side.
3. Windows Event Viewer, System log, for the same window: Kernel-Power (41, 42, 107, 506, 507), Power-Troubleshooter (1), and the network adapter's events (e1dexpress/Netwtw/Tcpip and NDIS "link down" entries).
4. From an elevated prompt: `powercfg /requests`, `powercfg /a` (does the machine support Modern Standby / connected standby?), `powercfg /energy`, and the network adapter's Power Management tab ("Allow the computer to turn off this device to save power" should be off).
5. `Get-Service "ADG RMM Agent"` state during the outage (still Running?), and whether the console shows the device's metrics gap and the heartbeat gap starting at the same moment.

### Not proven

The exact trigger on the tester's machine is not confirmed: it was not reproducible without their hardware and a locked or disconnected session. The fixes remove the one place in the agent where a session-dependent call could stop the heartbeat silently and make the next occurrence readable, but if the cause is the machine or the network going quiet (hypothesis 2) the agent can only report the gap afterwards, not prevent it.
