# Script variables: investigation of "{{agent.hostname}}" not working

## The report

A tester ran a script containing `{{agent.hostname}}` on a device and got
`The term 'OCI-PF5WDSTA' is not recognized as the name of a cmdlet ...` from `ProgramData\AdgRmm\jobs\job-<id>.ps1:1`.
`OCI-PF5WDSTA` is the device's host name, so the variable was substituted.

## Verdict: not a substitution defect. The script was only the placeholder.

The tester confirmed the Script box held exactly `{{agent.hostname}}` and nothing else. The variable is replaced with plain text
before the script is sent, so the file the agent ran contained the single word `OCI-PF5WDSTA`, which PowerShell tries to run as
a command. That is what the error says. `Write-Output "{{agent.hostname}}"` works.

### What was traced (end to end, no transformation drops text)

Run Script dialog -> `POST /api/automation/runs` (`runs.controller.ts`) -> `RunsService.startRun` -> `JobsService.createRunScriptJob`
(substitution with `applyAgentProperties`, one pass of plain text replacement) -> `enqueueJob` (payload stored in `jobs.payload`) ->
`DispatcherService` (`scriptText` copied as is into the sealed `signed_job` frame) -> Windows agent `TaskWorker.HandleJobRunScript`
(reads `scriptText`, `args`, `env`) -> `ScriptExecutor.RunPowerShellAsync` writes the text as UTF-8 to
`ProgramData\AdgRmm\jobs\job-<guid>.ps1` and runs `powershell -File`. The agent does no preprocessing (no trimming, no wrapping, no
handling of `{{ }}`). Saved-script parameters travel as `ADG_<NAME>` environment variables and are never spliced into the text.

### What was reproduced (real backend + Postgres 16, jobs table read back)

Through the device Run dialog endpoint, the bulk run, the unsaved test run, saved scripts with parameters and scripts for both
systems, the queued `scriptText` for a device named `OCI-PF5WDSTA` (alias `Front Desk`):

| Script | Queued text |
|---|---|
| `{{agent.hostname}}` | `OCI-PF5WDSTA` (the tester's exact case) |
| `Write-Host {{agent.hostname}}` | `Write-Host OCI-PF5WDSTA` |
| `Write-Output "Host: {{agent.hostname}}"` | `Write-Output "Host: OCI-PF5WDSTA"` |
| 4 lines, variable on line 3 | all 4 lines kept, line 3 filled |
| `{{ Agent.HostName }}` (case, spaces) | filled |
| `{{agent.name}}` | `Front Desk` (the alias); `{{agent.hostname}}` stays the host name |
| saved script with parameter | text kept, `ADG_MESSAGE` in env, `args` empty |
| both-systems script | Windows part on Windows, bash part on Linux, each filled |

No path drops surrounding text.

## One real defect found on the way: the cmd shell

In the device Run dialog, choosing **cmd** wraps the batch in a PowerShell script and passes the batch text in the
`ADG_BATCH_SCRIPT` environment variable. `{{agent.*}}` sat inside that variable, where nothing looked, so a cmd script received
the literal text `{{agent.hostname}}`. Fixed: the batch text is filled in before it is wrapped (and an unknown property stops
the batch with the usual message, instead of running it).

## What changed

* `script-properties.ts`: `onlyAVariableProblem(text)`: a script whose only effective content is one `{{agent.*}}` or
  `{{customer.*}}` (ignoring blank lines, `#`, `<# #>`, `rem`, `::` comments) gives a message that includes the fix.
  `isSafeToInline` also refuses `%` and `^` (cmd reads them).
* `jobs.service.ts`: `prepareScript` (the substitution, now shared) refuses such a script with a `400`; `createRunScriptJob` uses it
  so every run is covered (dialog, bulk, saved and unsaved test runs, API v1, schedules).
* `scripts.service.ts`: saving a script that is only a variable is a `400` too. The read-only preview still shows it (the editor
  warns already).
* `runs.service.ts`: cmd fills the variables in.
* The inline warning in the dialog, the example per shell in the hint, the preview and the history hint came with the
  variables panel work (`docs/changes/mobileux.md`) and are used as they are.
* `docs/API.md`: the two new rules.

## Tests

* `backend/test/script-properties.cjs`: the bare-variable check (comments, case, spaces, what is not flagged) and `%`, `^`.
* `backend/test/script-variables-http.e2e.cjs` (added to the backend workflow): text around the variable on every line through
  every entry point, cmd, saved script with parameters, both-systems scripts, alias versus host name, refusal of the bare
  placeholder (nothing queued), saving refused.
* Also green: `scripts-api-http.e2e`, `script-preview-http.e2e`, `checks-scripts.e2e`.

## Steps for the tester

1. Device page, Run Script, PowerShell: `Write-Output "{{agent.hostname}}"`. The output is the host name.
2. Enter only `{{agent.hostname}}`: the dialog warns, and a run is refused with the message and the corrected script.
3. Choose cmd and run `echo {{agent.hostname}}`: the host name is printed (it was the literal text before).
