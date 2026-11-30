# Security baseline profiles

The Security tab of a device judges it against a **baseline**. Until now there was one: **MSP hygiene**, a fixed list of practical checks
(antivirus, firewall, BitLocker, accounts, network and system hygiene) for Windows and Linux. It is still the default and is unchanged.

A **profile** lets you choose a different baseline. ADG RMM ships one extra profile and can import your own:

| Profile | What it is |
|---|---|
| **MSP hygiene (default)** | The existing baseline and its own scan. Untouched. |
| **CIS-aligned Level 1 (Windows 10/11)** | About 80 Windows hardening checks of the kind found in CIS-style Level 1 baselines. |
| Imported profiles | Your own list of checks, as JSON. |

> **Honest labelling.** The CIS-aligned profile is *aligned with CIS-style Level 1 hardening*. It is **not** the CIS Benchmark, not certified, not
> CIS-endorsed, and does not use CIS's text, titles or numbering (that material is copyrighted). It was written for ADG RMM from general, widely documented
> Windows hardening practice. A pass does not show CIS compliance, and it is not a substitute for a benchmark audit tool.

## Choosing a profile

Administration > Security > **Security baseline profiles**:

* **Profile for all customers**: the global choice (default: MSP hygiene).
* **Per customer**: a different profile for one customer, or "same as all customers".
* Per device group is **not** implemented: devices belong to customers and sites, and the choice is made at the customer and global level.

A device is judged against its customer's choice, else the global one, else the default. The device's Security tab says which profile applies and why.
Every change is audited (`security.profile.assign`).

## What a profile scan does

For a profile other than the default, the Security tab shows a **Baseline profile** panel with a button **Scan against this profile**. It queues a signed,
**read-only** PowerShell job (the same mechanism as the normal scan; no new agent version is needed). The device returns raw observations; the server
judges them. Nothing is remediated. The panel shows the profile score and grade, every check as pass, fail, could-not-read or not-applicable, what was found and
expected, how to fix it, and the history of earlier scans of this profile. Results are stored per profile and per profile version; a changed profile shows
"scan again to compare like with like".

The score is the weighted share of passed checks among those that apply and could be read (weights: critical 8, high 5, medium 3, low 1). Unreadable checks and checks
that do not apply are left out. Grades: A 90+, B 80+, C 70+, D 60+, F below. (The default baseline additionally caps the grade when critical checks fail; profiles do not.)

## Check types

A check is data: `id`, `title`, `description`, `category`, `severity`, `type`, `params`, `expect`, optional `absentIs`, `remediation`.

| type | params | what is read |
|---|---|---|
| `registry` | `path` (must start `HKLM\`), `name` | a registry value |
| `secpol` | `setting` (one of MinimumPasswordAge, MaximumPasswordAge, MinimumPasswordLength, PasswordComplexity, PasswordHistorySize, LockoutBadCount, ResetLockoutCount, LockoutDuration, ClearTextPassword, EnableAdminAccount, EnableGuestAccount, RequireLogonToChangePassword, ForceLogoffWhenHourExpire) | the local security policy (`secedit /export` to a temporary file that is deleted) |
| `auditpol` | `subcategory` | an advanced audit policy subcategory (`Success`, `Failure`, `Success and Failure`, `No Auditing`; English Windows only, otherwise "could not read") |
| `service` | `name`, `field` (`state` or `start`) | a service's running state or start type |
| `firewall` | `profile` (domain/private/public), `property` | a Windows Firewall profile property (Enabled, DefaultInboundAction, ...) |
| `feature` | `name` | an optional Windows feature state |
| `command` | `id` from a fixed list | one of: `bitlocker-os-protection`, `tpm-ready`, `secure-boot`, `local-admin-count`, `defender-realtime`, `firewall-service` |

`expect` is one of `eq`, `ne`, `in`, `notin` (value or list), `range` (`min` and/or `max`, inclusive), `contains`, `matches` (pattern, case-insensitive).
Numbers are compared as numbers and text without case. `absentIs` (`pass`, `fail` default, `not_applicable`) says what a setting that is not configured at all means:
for example, a hardening switch that is only ever set to disable something is `pass` when absent.

**Safety model.** A profile can only name these seven kinds of reads. It cannot carry command text: `command` takes only an id from the fixed list, registry paths
are restricted to plain `HKLM\` key names, and all values are validated and delivered to the script as base64 JSON data, never as script text. The generated script uses only
read operations; a test asserts it contains no setting, starting, stopping or writing verbs. Reading some items needs administrator rights, which the agent has; if one cannot be read
the check is "could not read", never "failed".

## Writing a profile

```json
{
  "key": "acme-minimum",
  "name": "Acme minimum",
  "description": "What we require of every Acme workstation.",
  "version": 1,
  "checks": [
    {
      "id": "uac.enabled",
      "title": "User Account Control is on",
      "description": "UAC is the prompt that stops programs silently running as administrator.",
      "category": "User Account Control",
      "severity": "critical",
      "type": "registry",
      "params": { "path": "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System", "name": "EnableLUA" },
      "expect": { "op": "eq", "value": 1 },
      "remediation": "Turn User Account Control on and restart the device."
    }
  ]
}
```

Import it under Security baseline profiles > Import a profile (needs `settings.write`); problems are named per check. Importing a key again needs a higher `version`.
Built-in keys (`msp-hygiene`, `cis-aligned-l1-win`) cannot be replaced. Removing a custom profile returns the customers that used it to the global choice; stored results are kept.

The agent also contains a platform-neutral evaluator of the same format (`agents/shared/BaselineCore.cs`) with a read-only probe interface. Today the runtime path is the
generated script; both judge identically, proven by shared test vectors (`agents/tests/AgentCoreTests/samples/baseline-vectors.json`).

## How the CIS-aligned profile maps to settings

Categories (about 80 checks), each naming its setting and expected value in the console:

| Category | Reads | Examples of what is expected |
|---|---|---|
| Account policies | `secpol` | password length 14 or more, complexity on, history 24, maximum age 1 to 365 days, lockout after 1 to 5 bad sign-ins, lockout duration and reset 15 minutes or more, Guest disabled |
| Credential protection | `registry` (Lsa and related) | NTLMv2 only (`LmCompatibilityLevel` 5), no LM hash, anonymous enumeration restricted, LSA protection (`RunAsPPL`), WDigest not keeping passwords, VBS where supported |
| User Account Control / sign-in screen | `registry` (`Policies\System`) | `EnableLUA` 1, admin prompt, secure desktop, inactivity lock of 900 seconds or less |
| Network protocols | `registry`, `feature`, `service` | SMBv1 absent, SMB signing required (client and server), no insecure guest, LLMNR off, source routing and ICMP redirects off, Point and Print restricted |
| Remote access | `registry` | RDP network-level authentication, RDP encryption level, Remote Assistance off, WinRM Basic and unencrypted off |
| Removable media, installers, logging | `registry` | AutoRun off, `AlwaysInstallElevated` off, PowerShell script block logging, event log sizes |
| Updates and Defender | `registry`, `command` | automatic updates not disabled, Defender not disabled by policy, real-time protection running |
| Windows Firewall | `firewall`, `command` | service running; each profile on and inbound default Block (or NotConfigured, which falls back to Block) |
| Services | `service` | Remote Registry, Telnet, FTP, UPnP, SNMP disabled or absent |
| Audit policy | `auditpol` | credential validation, account management, process creation, logon and logoff, lockout, policy change, system integrity |
| Device protection | `command` | BitLocker on the system drive, TPM ready, Secure Boot, at most three local administrators |

Thresholds are the commonly recommended values, chosen by the author; they are judgement calls, not quotations of any benchmark.

## Mapping OpenIntuneBaseline

[OpenIntuneBaseline](https://github.com/SkipToTheEndpoint/OpenIntuneBaseline) is a community-maintained set of Microsoft Intune policies for Windows (settings-catalog
policies for security, Defender, Edge and others). *This section describes an approach; no bridge is built, and I did not re-read the project's current contents for this
document, so verify setting names against its repository.*

**How an Intune baseline's settings relate to ADG checks.** Intune's settings catalog writes the same underlying Windows settings that ADG's checks read: a catalog setting
becomes a registry value (policy CSP, for example under `HKLM\SOFTWARE\Policies\...`), a local security policy value, an audit subcategory, a service start type or a firewall
profile property. So an Intune setting can be expressed as an ADG check with the same `type`, `params` and an `expect` equal to the value the policy configures. ADG then
answers a different question than Intune does: not "was the policy assigned?" but "is the setting actually in effect on the device now?".

**A future Intune bridge could:**

1. **Import**: read an exported Intune policy (settings catalog JSON or the repository's files) and translate each setting that has a known registry/CSP mapping into a profile
   check (`registry` for most CSP settings, `secpol`, `auditpol`, `service`, `firewall`), carrying the Intune setting name into `description`. Settings with no read-only mapping
   are listed as "not representable" rather than silently dropped.
2. **Compare**: for a device that Intune manages, show per check whether ADG observes the value the Intune policy intends, which exposes drift, conflicting policies (GPO versus
   Intune), and devices where the policy was assigned but not applied. Authentication to Microsoft Graph would be a read-only application permission configured by the administrator.
3. **Keep versions honest**: an imported baseline becomes a profile with its own `key` and `version`, so history stays comparable per baseline version, and a new upstream release is a new version.

Open questions for such a bridge: reading the CSP-backed registry locations reliably (some are volatile or ADMX-backed), settings that have no registry representation, and avoiding
a second source of truth (the profile would be generated from Intune, not edited by hand). The Windows device would still only be read, never changed.

## Existing data

Nothing existing changes: the default baseline, its scans (`device_security_scans`), fleet page, reports and automation are untouched. New tables
(`security_profiles`, `security_profile_assignments`, `device_profile_scans`, `device_profile_scan_history`) are additive.
Not done: profile results in the fleet page and reports, scheduled profile scans, and Linux profiles.
