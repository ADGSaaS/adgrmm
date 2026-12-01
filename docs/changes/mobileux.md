# Phone use and script variables

Two groups of changes: the console on a phone (ticket conversation, script run output, pop-out), and a clearer way to use `{{agent.*}}` variables in scripts.

## 1. Phone

### What was wrong

* **Ticket page.** Below the `lg` breakpoint the page was a fixed `100dvh` frame with `overflow-hidden`. The summary card took up to 32% of the height, the reply box up to 48%, and the conversation got whatever was left, which on a phone was almost nothing. The conversation, the reply box and the description were each their own tiny scroll area, so the thread could not be read.
* **Script run history.** The expanded run showed its output in a box limited to 72 pixels of rows on top of the page scroll; on a phone the box filled the screen, so a swipe always scrolled the box and never the page. The **script editor window** was a `90vh` window with `overflow-hidden` and a fixed footer: on a phone its parts (name, settings, editor, parameters, buttons) did not fit and the lower parts could not be reached.
* **Pop-out.** The buttons existed on the history rows, but the ticket page's Pop out button was only in the desktop layout, and the pop-out pages were built as fixed frames that did not leave room for the thread once the reply box was drawn.
* **Device page.** The row of actions (Export report, Create ticket, Run Script, Reboot) did not wrap, so Run Script and Reboot were off the right edge, and unreachable because the page does not scroll sideways.

### What changed (per screen)

| Screen | Before | After |
|---|---|---|
| Ticket page, below `lg` | Fixed-height frame, thread squeezed to nothing, nested scroll areas | The page flows and scrolls as one document: summary, Pop out button, tabs (Replies, Internal notes, History, Details, Linked), the list, then the reply box **after** the thread. Long words and wide text wrap or scroll sideways inside their own box. From `lg` up nothing changed |
| Ticket pop-out (`/tickets/<id>/popout`) | Fixed frame; thread and reply box fought for room | On a phone the whole page scrolls (thread, then reply box), starting at the end of the thread. From `sm` up it is still the fixed frame with the thread scrolling inside. It follows the part of the screen that is visible when the keyboard is open (`visualViewport`, falling back to `100dvh`). **Back to ticket** link next to the close button, for tabs that a script may not close. It still refreshes every 10 seconds |
| Pop out buttons | Ticket page: desktop only | The ticket page shows Pop out on a phone too (a new tab; if the browser blocks it, the same tab goes there). Output **Enlarge** opens a new tab on a phone, with a link to open it in the same tab if blocked |
| Script output window (`/output`) | Back only by closing the window | A **Back** button (closes the window, else goes back, else to the run history); narrower line numbers; follows the visible part of the screen; the output is one bounded box with touch scrolling |
| Automation, History | Output boxes could trap the swipe | Output boxes are at most 40% of the screen height on a phone (30% for errors), so the page can be scrolled past them; Enlarge opens the whole output |
| Script editor window | Did not fit a phone | On a phone the whole window scrolls (header, editor at half the screen height, parameters, variables) and the buttons stay at the bottom. From `lg` up it is unchanged |
| Device page | Actions cut off | The actions wrap onto more lines |

Checked at 375x812, 390x844 (same layout as 375) and 768x1024, dark and light, in a real browser against a throwaway backend; Tickets, Customers (devices list), Device, Automation, Reports and Administration had no sideways overflow.

### How to test (on a phone, or the browser's device mode)

1. Open a ticket with many replies. Scroll with one finger: the whole page moves, the thread is readable end to end, the reply box is at the bottom and never covers a message. Tap the box: the keyboard opens and the box stays visible.
2. Tap **Pop out** on the ticket. A new tab opens with the conversation. Scroll to the reply box, send a reply, wait 10 seconds for a new reply to appear. Tap **Back to ticket**.
3. Automation, History: open a run with long output. Swipe on the text (the box scrolls), swipe on the grey area around it (the page scrolls). Tap **Enlarge**: a new tab with the whole output, search, Copy; tap **Back**.
4. Automation, Scripts, New script: the window scrolls; reach the parameters and **Save** at the bottom.
5. A device page: Run Script and Reboot are reachable.

## 2. Script variables

`{{agent.hostname}}` and the other variables are replaced with **plain text before the script is sent** (unchanged, by design). A script that was only `{{agent.hostname}}` became the bare word `OCI-PF5WDSTA`, which PowerShell correctly tried to run as a command. The substitution rules did not change; the editor now explains and helps.

* **Variables panel** in the script editor (and the Run script dialog): every agent property with what it is, the customer's custom fields, click to insert at the cursor, the environment variable of each, and the rule for the chosen language: "Variables are replaced with text before the script runs. In PowerShell use `Write-Output "{{agent.hostname}}"` or read `$env:ADG_AGENT_HOSTNAME`." with the bash and cmd forms, and three examples per language. The list comes from `GET /api/scripts/variables`.
* **Preview for a device**: pick any device you may see and see the script exactly as it would be sent, with the part for that device's system, or the clear message a run would stop with (unknown, empty or unsafe value). Also in **Test on device** ("Preview for this device"). `POST /api/scripts/preview`: read-only, uses the same function as a real run, creates no job and no run, needs `automation.read` and sight of the device, and is not audited.
* **Warning in the editor** when a line is only a variable: it will become a bare word.
* **Hint in the run history** when a run failed with "is not recognized" (PowerShell, cmd) or "command not found" (bash) for exactly a value that a variable filled in, and that value stood alone on a line of what was sent. The server checks it from what was sent (only for failed runs that match), so it never reads other runs' scripts.
* Documented, with three examples per shell, in [../API.md](../API.md), "Device and customer variables in the script text".

### How to test

1. Scripts, New script (Windows), type `{{agent.hostname}}` alone on a line: the amber warning appears under the editor.
2. Open **Variables** in the right column, click `agent.hostname`: it is inserted. Change the line to `Write-Output "{{agent.hostname}}"`: the warning goes.
3. **Preview for a device**, choose a device: the text has the host name in it. Type `{{agent.nope}}`: the preview shows the message a run would stop with.
4. Run the original one-line script on a test device (it fails as before), then open Automation, History, expand it: the hint explains the cause.

## Tests

* `backend/test/script-preview-http.e2e.cjs` (HTTP flow, added to the backend workflow): permissions, unknown property, empty and unsafe values, customer fields, scripts for several systems, device scope, bad input, no job or run created by a preview, the variables list, and the history hint.
* `backend/test/script-properties.cjs` (unit, added to the workflow): the hint's rules for PowerShell, cmd and bash.
* Frontend: `npx tsc --noEmit`, `npx eslint .` (no errors) and `next build` pass.

## Not done

* Real-phone checks (iOS Safari, Android Chrome) were not possible: layout was checked with the browser's device emulation. The keyboard behaviour (`visualViewport`) is untested on real devices.
* The mobile ticket page still shows Replies and Internal notes as separate tabs; a single combined thread like the desktop one would be a larger change.
* No `{{variables}}` preview in the Run script dialog on a device (only the editor and Test on device have it), and its bare-word warning is a plain text check.
* Other Administration tabs were sampled, not all of them.
