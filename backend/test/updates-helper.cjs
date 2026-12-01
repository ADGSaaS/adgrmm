// Runs the shell tests of the upgrade helper (install/updater/test-helper.sh): its request validation, the release checks, the lock, the
// status and log files, and the helper's installer. No real install is touched; install.sh is a stub. Linux only (it needs bash, flock, curl).
"use strict";
const { spawnSync } = require("node:child_process");
const path = require("node:path");
if (process.platform !== "linux") { console.log("skipped: the helper tests need Linux (run them in WSL or a container)"); process.exit(0); }
const script = path.join(__dirname, "..", "..", "install", "updater", "test-helper.sh");
const r = spawnSync("bash", [script], { stdio: "inherit" });
process.exit(r.status === 0 ? 0 : 1);
