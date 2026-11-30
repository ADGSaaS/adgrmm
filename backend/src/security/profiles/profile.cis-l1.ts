// backend/src/security/profiles/profile.cis-l1.ts
//
// "CIS-aligned Level 1 (Windows 10/11)": a profile of widely documented workstation hardening settings, written for ADG RMM from general
// Windows hardening knowledge. It is ALIGNED WITH the kind of settings a CIS-style Level 1 baseline contains. It is NOT the CIS Benchmark,
// it is NOT a certified or CIS-endorsed product, it does not use the benchmark's text, titles or numbering, and passing it proves nothing
// about a CIS audit. Every check names the registry value, policy setting, service or command it reads and the value it expects.
import type { Expect, ProfileCheck, Profile, Severity, CheckType } from "./profile.core";

type Opts = { absent?: "pass" | "fail" | "not_applicable" };
const mk = (
    id: string, category: string, severity: Severity, title: string, description: string, type: CheckType, params: Record<string, string>,
    expect: Expect, remediation: string, o: Opts = {},
): ProfileCheck => ({ id, title, description, category, severity, type, params, expect, remediation, ...(o.absent ? { absent: o.absent } : {}) });

const reg = (id: string, cat: string, sev: Severity, title: string, desc: string, path: string, name: string, expect: Expect, fix: string, o: Opts = {}) =>
    mk(id, cat, sev, title, desc, "registry", { path, name }, expect, fix, o);
const sec = (id: string, sev: Severity, title: string, desc: string, setting: string, expect: Expect, fix: string) =>
    mk(id, "Account policies", sev, title, desc, "secpol", { setting }, expect, fix);
const aud = (id: string, sev: Severity, title: string, sub: string, expect: Expect) =>
    mk(id, "Audit policy", sev, title, `The audit policy for the "${sub}" subcategory records the events an investigation needs.`, "auditpol", { subcategory: sub }, expect,
        `Set the "${sub}" audit subcategory with Group Policy (Advanced Audit Policy Configuration) or: auditpol /set /subcategory:"${sub}" /success:enable /failure:enable (use only the success or failure part the check expects).`);
const svc = (id: string, sev: Severity, title: string, name: string, field: "state" | "start", expect: Expect, fix: string) =>
    mk(id, "Services", sev, title, `The ${name} service is read for its ${field === "start" ? "start type" : "running state"}.`, "service", { name, field }, expect, fix, { absent: "pass" });
const fw = (id: string, sev: Severity, title: string, profile: string, property: string, expect: Expect, fix: string) =>
    mk(id, "Windows Firewall", sev, title, `The ${profile} firewall profile's ${property} setting is read.`, "firewall", { profile, property }, expect, fix);

const LSA = "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Lsa";
const SYSPOL = "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\System";
const EXPLORER = "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer";
const LANMAN_SRV = "HKLM\\SYSTEM\\CurrentControlSet\\Services\\LanmanServer\\Parameters";
const LANMAN_WKS = "HKLM\\SYSTEM\\CurrentControlSet\\Services\\LanmanWorkstation\\Parameters";
const POL_WIN = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows";
const TS_POL = "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows NT\\Terminal Services";
const eq1 = { op: "eq", value: 1 } as const;
const eq0 = { op: "eq", value: 0 } as const;
const SAE: Expect = { op: "eq", value: "Success and Failure" };
const SUC: Expect = { op: "in", value: ["Success", "Success and Failure"] };
const FAI: Expect = { op: "in", value: ["Failure", "Success and Failure"] };

export const CIS_L1_CHECKS: ProfileCheck[] = [
    // ---- Account policies (local security policy) ----
    sec("acct.pw-min-length", "medium", "Passwords are at least 14 characters", "Short passwords are guessed quickly; length matters more than complexity rules.", "MinimumPasswordLength", { op: "range", min: 14 }, "Raise the minimum password length to 14 or more in the account policy (Group Policy or Local Security Policy)."),
    sec("acct.pw-complexity", "medium", "Password complexity is required", "Requires a mix of character types in local passwords.", "PasswordComplexity", eq1, "Enable the password-must-meet-complexity-requirements policy."),
    sec("acct.pw-history", "low", "At least 24 old passwords are remembered", "Stops people cycling back to a previous password.", "PasswordHistorySize", { op: "range", min: 24 }, "Set the enforce-password-history policy to 24."),
    sec("acct.pw-max-age", "low", "Passwords expire within a year", "A long-lived password stays useful to an attacker who stole it. A value of 0 (never expires) does not meet this check.", "MaximumPasswordAge", { op: "range", min: 1, max: 365 }, "Set the maximum password age to 365 days or less (but not 0)."),
    sec("acct.pw-min-age", "low", "Passwords must be kept at least one day", "Stops history from being bypassed by changing a password many times in a row.", "MinimumPasswordAge", { op: "range", min: 1 }, "Set the minimum password age to 1 day or more."),
    sec("acct.pw-reversible", "high", "Passwords are not stored in reversible form", "Reversible encryption is the same as storing the password in clear text.", "ClearTextPassword", eq0, "Disable the store-passwords-using-reversible-encryption policy."),
    sec("acct.lockout-threshold", "medium", "Accounts lock after 5 or fewer bad sign-ins", "Without a lockout limit, passwords can be guessed without end. A value of 0 means never locked and does not meet this check.", "LockoutBadCount", { op: "range", min: 1, max: 5 }, "Set the account lockout threshold to between 1 and 5."),
    sec("acct.lockout-duration", "low", "A locked account stays locked at least 15 minutes", "Slows down a guessing attack.", "LockoutDuration", { op: "range", min: 15 }, "Set the account lockout duration to 15 minutes or more."),
    sec("acct.lockout-reset", "low", "The bad-sign-in counter resets after at least 15 minutes", "Pairs with the lockout threshold.", "ResetLockoutCount", { op: "range", min: 15 }, "Set the reset-account-lockout-counter-after policy to 15 minutes or more."),
    sec("acct.guest-disabled", "high", "The Guest account is disabled", "The built-in Guest account allows sign-in without a personal account.", "EnableGuestAccount", eq0, "Disable the Guest account (net user Guest /active:no)."),

    // ---- Sign-in and credential protection ----
    reg("cred.blank-pw-network", "Credential protection", "high", "Accounts with blank passwords cannot sign in over the network", "Local accounts with an empty password are limited to signing in at the console.", LSA, "LimitBlankPasswordUse", eq1, "Enable the accounts-limit-local-account-use-of-blank-passwords security option.", { absent: "pass" }),
    reg("cred.lm-compat", "Credential protection", "high", "Only NTLMv2 is used for sign-in (LM and NTLMv1 refused)", "Old challenge-response protocols can be cracked quickly. Level 5 sends NTLMv2 and refuses the older ones.", LSA, "LmCompatibilityLevel", { op: "range", min: 5 }, "Set the LAN Manager authentication level to 'Send NTLMv2 response only. Refuse LM and NTLM'."),
    reg("cred.no-lm-hash", "Credential protection", "medium", "The weak LM password hash is not stored", "LM hashes are trivial to reverse.", LSA, "NoLMHash", eq1, "Enable the do-not-store-LAN-Manager-hash policy.", { absent: "pass" }),
    reg("cred.anon-restrict", "Credential protection", "medium", "Anonymous users cannot list accounts and shares", "Blocks null-session enumeration of the machine.", LSA, "RestrictAnonymous", { op: "range", min: 1 }, "Enable the do-not-allow-anonymous-enumeration-of-shares policy."),
    reg("cred.anon-sam", "Credential protection", "high", "Anonymous users cannot list local accounts", "Blocks null-session enumeration of the account database.", LSA, "RestrictAnonymousSAM", eq1, "Enable the do-not-allow-anonymous-enumeration-of-SAM-accounts policy.", { absent: "pass" }),
    reg("cred.everyone-anon", "Credential protection", "medium", "'Everyone' does not include anonymous users", "Keeps anonymous connections out of permissions granted to Everyone.", LSA, "EveryoneIncludesAnonymous", eq0, "Disable the let-Everyone-permissions-apply-to-anonymous-users policy.", { absent: "pass" }),
    reg("cred.lsa-protection", "Credential protection", "medium", "LSA runs as a protected process", "Makes it harder for malware to read credentials out of the security authority's memory.", LSA, "RunAsPPL", { op: "in", value: [1, 2] }, "Enable LSA protection (RunAsPPL) through Group Policy or the registry and restart the device."),
    reg("cred.wdigest", "Credential protection", "high", "Passwords are not kept in memory for WDigest", "WDigest can keep clear-text passwords in memory for credential theft tools.", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\SecurityProviders\\WDigest", "UseLogonCredential", eq0, "Set UseLogonCredential to 0 (or remove the value on a current Windows version).", { absent: "pass" }),
    reg("cred.vbs", "Credential protection", "low", "Virtualization-based security is turned on", "Isolates secrets from the normal operating system when the hardware supports it.", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\DeviceGuard", "EnableVirtualizationBasedSecurity", eq1, "Enable virtualization-based security with Group Policy on hardware that supports it.", { absent: "not_applicable" }),

    // ---- User Account Control and sign-in screen ----
    reg("uac.enabled", "User Account Control", "critical", "User Account Control is on", "UAC is the prompt that stops programs from silently running as administrator.", SYSPOL, "EnableLUA", eq1, "Turn User Account Control on and restart the device."),
    reg("uac.admin-prompt", "User Account Control", "high", "Administrators are asked before an elevation", "The prompt for admin approval must not be switched off.", SYSPOL, "ConsentPromptBehaviorAdmin", { op: "in", value: [1, 2] }, "Set the admin-approval-mode behaviour to prompt for credentials or consent on the secure desktop."),
    reg("uac.user-prompt", "User Account Control", "medium", "Standard users are refused elevation without an administrator", "Standard users should not be able to approve their own elevation.", SYSPOL, "ConsentPromptBehaviorUser", { op: "in", value: [0, 1] }, "Set the standard-user elevation behaviour to deny, or prompt for credentials."),
    reg("uac.builtin-admin-approval", "User Account Control", "medium", "The built-in administrator also uses admin approval mode", "Without it the built-in administrator runs everything with full rights.", SYSPOL, "FilterAdministratorToken", eq1, "Enable admin approval mode for the built-in administrator account.", { absent: "fail" }),
    reg("uac.secure-desktop", "User Account Control", "medium", "Elevation prompts appear on the secure desktop", "Stops other programs from clicking the prompt.", SYSPOL, "PromptOnSecureDesktop", eq1, "Enable the switch-to-the-secure-desktop-when-prompting option."),
    reg("uac.installer-detect", "User Account Control", "low", "Installer programs are detected and elevated with a prompt", "Detects setup programs that need elevation.", SYSPOL, "EnableInstallerDetection", eq1, "Enable the detect-application-installations option."),
    reg("logon.ctrl-alt-del", "Sign-in screen", "low", "Ctrl+Alt+Delete is needed to sign in", "Prevents a fake sign-in screen from capturing a password.", SYSPOL, "DisableCAD", eq0, "Do not disable the secure attention sequence.", { absent: "pass" }),
    reg("logon.hide-last-user", "Sign-in screen", "low", "The last signed-in user name is not shown", "Avoids handing out a valid account name on the sign-in screen.", SYSPOL, "DontDisplayLastUserName", eq1, "Enable the do-not-display-last-signed-in policy."),
    reg("logon.inactivity-lock", "Sign-in screen", "medium", "The screen locks after 15 minutes or less of inactivity", "An unattended signed-in machine is open to anyone walking past.", SYSPOL, "InactivityTimeoutSecs", { op: "range", min: 1, max: 900 }, "Set the machine inactivity limit to 900 seconds or less."),

    // ---- Network protocols ----
    mk("net.smb1-feature", "Network protocols", "high", "SMB version 1 is not installed", "SMBv1 is old, unsafe and has been used by worm malware.", "feature", { name: "SMB1Protocol" }, { op: "eq", value: "Disabled" }, "Remove the SMB 1.0 feature (Disable-WindowsOptionalFeature -Online -FeatureName SMB1Protocol) and restart.", { absent: "pass" }),
    svc("net.smb1-driver", "medium", "The SMBv1 client driver is disabled", "mrxsmb10", "start", { op: "in", value: ["Disabled", "Manual"] }, "Set the SMBv1 client driver to disabled."),
    reg("net.smb-server-signing", "Network protocols", "medium", "The SMB server requires signing", "Signing stops tampering with file-sharing traffic.", LANMAN_SRV, "RequireSecuritySignature", eq1, "Enable the always-digitally-sign-communications policy for the Microsoft network server."),
    reg("net.smb-client-signing", "Network protocols", "medium", "The SMB client requires signing", "Signing stops tampering and relay of file-sharing traffic.", LANMAN_WKS, "RequireSecuritySignature", eq1, "Enable the always-digitally-sign-communications policy for the Microsoft network client."),
    reg("net.insecure-guest", "Network protocols", "medium", "Insecure guest sign-in to shares is refused", "Guest sign-in to a file share skips authentication.", `${POL_WIN}\\LanmanWorkstation`, "AllowInsecureGuestAuth", eq0, "Disable insecure guest logons.", { absent: "pass" }),
    reg("net.llmnr", "Network protocols", "medium", "LLMNR name resolution is turned off", "LLMNR answers can be spoofed on the local network to capture credentials.", `${POL_WIN} NT\\DNSClient`, "EnableMulticast", eq0, "Turn off multicast name resolution (LLMNR) with Group Policy.", { absent: "fail" }),
    reg("net.source-routing", "Network protocols", "low", "IP source routing is fully disabled", "Source-routed packets can be used to bypass network controls.", "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters", "DisableIPSourceRouting", { op: "eq", value: 2 }, "Set the IP source routing protection level to highest.", { absent: "fail" }),
    reg("net.icmp-redirect", "Network protocols", "low", "ICMP redirects cannot change routes", "Redirects can steer traffic through another machine.", "HKLM\\SYSTEM\\CurrentControlSet\\Services\\Tcpip\\Parameters", "EnableICMPRedirect", eq0, "Disable ICMP redirects overriding OSPF routes.", { absent: "fail" }),
    reg("net.print-driver-install", "Network protocols", "medium", "Only administrators can install printer drivers through Point and Print", "Closes the route used by print spooler privilege escalations.", `${POL_WIN} NT\\Printers\\PointAndPrint`, "RestrictDriverInstallationToAdministrators", eq1, "Enable the limit-driver-installation-to-administrators setting.", { absent: "fail" }),

    // ---- Remote access ----
    reg("remote.rdp-nla", "Remote access", "high", "Remote Desktop requires network-level authentication", "NLA makes a user authenticate before a desktop session is created. Does not apply when Remote Desktop is not set up.", "HKLM\\SYSTEM\\CurrentControlSet\\Control\\Terminal Server\\WinStations\\RDP-Tcp", "UserAuthentication", eq1, "Require user authentication for remote connections by using network level authentication.", { absent: "not_applicable" }),
    reg("remote.rdp-encryption", "Remote access", "medium", "Remote Desktop uses high or FIPS-level encryption", "Sets the minimum encryption level for remote desktop connections.", TS_POL, "MinEncryptionLevel", { op: "range", min: 3 }, "Set the remote-connection encryption level to High.", { absent: "not_applicable" }),
    reg("remote.assistance", "Remote access", "low", "Solicited Remote Assistance is off", "Remote Assistance invitations let someone take over a session if the invitation leaks.", TS_POL, "fAllowToGetHelp", eq0, "Disable solicited Remote Assistance.", { absent: "fail" }),
    reg("remote.winrm-client-basic", "Remote access", "high", "The WinRM client does not use Basic authentication", "Basic sends the password with trivial encoding.", `${POL_WIN}\\WinRM\\Client`, "AllowBasic", eq0, "Disable Basic authentication for the WinRM client.", { absent: "pass" }),
    reg("remote.winrm-service-basic", "Remote access", "high", "The WinRM service does not accept Basic authentication", "Basic sends the password with trivial encoding.", `${POL_WIN}\\WinRM\\Service`, "AllowBasic", eq0, "Disable Basic authentication for the WinRM service.", { absent: "pass" }),
    reg("remote.winrm-unencrypted", "Remote access", "high", "WinRM refuses unencrypted traffic", "Remote management traffic must be encrypted.", `${POL_WIN}\\WinRM\\Service`, "AllowUnencryptedTraffic", eq0, "Disable unencrypted traffic for the WinRM service.", { absent: "pass" }),

    // ---- Autorun, installers, logging ----
    reg("misc.autorun-off", "Removable media", "medium", "AutoRun is turned off on all drive types", "AutoRun starts programs from inserted media automatically.", EXPLORER, "NoDriveTypeAutoRun", { op: "eq", value: 255 }, "Turn off AutoPlay for all drives (value 255).", { absent: "fail" }),
    reg("misc.autorun-cmds", "Removable media", "medium", "AutoRun commands are not run", "Ignores autorun.inf instructions.", "HKLM\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\Policies\\Explorer", "NoAutorun", eq1, "Set the default behaviour for AutoRun to do not execute any autorun commands.", { absent: "fail" }),
    reg("misc.installer-elevated", "Installers", "high", "Windows Installer does not always install with elevated rights", "AlwaysInstallElevated lets any user install packages as SYSTEM.", `${POL_WIN}\\Installer`, "AlwaysInstallElevated", eq0, "Disable the always-install-with-elevated-privileges policy.", { absent: "pass" }),
    reg("log.powershell-scriptblock", "Logging", "medium", "PowerShell script block logging is on", "Records the code PowerShell runs, which helps an investigation.", `${POL_WIN}\\PowerShell\\ScriptBlockLogging`, "EnableScriptBlockLogging", eq1, "Turn on PowerShell script block logging.", { absent: "fail" }),
    reg("log.security-size", "Logging", "medium", "The Security event log can hold at least 192 MB", "A small log overwrites evidence quickly.", `${POL_WIN}\\EventLog\\Security`, "MaxSize", { op: "range", min: 196608 }, "Set the maximum Security log size to 196608 KB or more.", { absent: "fail" }),
    reg("log.system-size", "Logging", "low", "The System event log can hold at least 32 MB", "A small log overwrites evidence quickly.", `${POL_WIN}\\EventLog\\System`, "MaxSize", { op: "range", min: 32768 }, "Set the maximum System log size to 32768 KB or more.", { absent: "fail" }),
    reg("log.application-size", "Logging", "low", "The Application event log can hold at least 32 MB", "A small log overwrites evidence quickly.", `${POL_WIN}\\EventLog\\Application`, "MaxSize", { op: "range", min: 32768 }, "Set the maximum Application log size to 32768 KB or more.", { absent: "fail" }),

    // ---- Updates and Defender ----
    reg("upd.auto-not-disabled", "Updates and Defender", "high", "Automatic Windows Update is not switched off", "A policy that turns off automatic updates leaves the machine unpatched.", `${POL_WIN}\\WindowsUpdate\\AU`, "NoAutoUpdate", eq0, "Do not configure Automatic Updates to be disabled.", { absent: "pass" }),
    reg("def.not-disabled", "Updates and Defender", "critical", "Microsoft Defender Antivirus is not turned off by policy", "A policy that disables Defender removes antivirus unless another product replaces it.", "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender", "DisableAntiSpyware", eq0, "Remove the policy that turns off Microsoft Defender Antivirus (or confirm another antivirus is in charge).", { absent: "pass" }),
    reg("def.realtime-not-disabled", "Updates and Defender", "critical", "Defender real-time monitoring is not turned off by policy", "A policy that disables real-time monitoring removes the main protection.", "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender\\Real-Time Protection", "DisableRealtimeMonitoring", eq0, "Remove the policy that turns off real-time monitoring.", { absent: "pass" }),
    reg("def.pua", "Updates and Defender", "low", "Unwanted-application blocking is on", "Blocks adware and bundled unwanted software.", "HKLM\\SOFTWARE\\Policies\\Microsoft\\Windows Defender", "PUAProtection", eq1, "Turn on potentially-unwanted-application protection.", { absent: "fail" }),
    mk("def.realtime-state", "Updates and Defender", "high", "Defender real-time protection is running now", "Reads the live state, not only the policy.", "command", { id: "defender-realtime" }, { op: "eq", value: "True" }, "Turn on real-time protection in Windows Security (or confirm another antivirus is in charge).", { absent: "not_applicable" }),

    // ---- Windows Firewall ----
    mk("fw.service", "Windows Firewall", "high", "The Windows Firewall service is running", "The firewall cannot filter traffic if its service is stopped.", "command", { id: "firewall-service" }, { op: "eq", value: "Running" }, "Start the Windows Defender Firewall service and set it to automatic."),
    ...(["domain", "private", "public"] as const).flatMap((p) => [
        fw(`fw.${p}-on`, "high", `The firewall is on for the ${p} profile`, p, "Enabled", { op: "eq", value: "True" }, `Turn on Windows Defender Firewall for the ${p} profile.`),
        fw(`fw.${p}-inbound`, "high", `Unsolicited inbound traffic is blocked on the ${p} profile`, p, "DefaultInboundAction", { op: "in", value: ["Block", "NotConfigured"] }, `Set the default inbound action to Block for the ${p} profile.`),
    ]),
    fw("fw.public-log-blocked", "low", "Blocked connections are logged on the public profile", "public", "LogBlocked", { op: "eq", value: "True" }, "Turn on logging of dropped packets for the public profile."),

    // ---- Services that are not needed ----
    svc("svc.remote-registry", "medium", "The Remote Registry service is disabled", "RemoteRegistry", "start", { op: "eq", value: "Disabled" }, "Disable the Remote Registry service."),
    svc("svc.telnet", "high", "The Telnet service is disabled or absent", "TlntSvr", "start", { op: "eq", value: "Disabled" }, "Disable or remove the Telnet server."),
    svc("svc.ftp", "high", "The FTP publishing service is disabled or absent", "FTPSVC", "start", { op: "eq", value: "Disabled" }, "Disable or remove the FTP server."),
    svc("svc.upnp", "low", "The UPnP device host is disabled", "upnphost", "start", { op: "eq", value: "Disabled" }, "Disable the UPnP Device Host service."),
    svc("svc.snmp", "low", "The SNMP service is disabled or absent", "SNMP", "start", { op: "eq", value: "Disabled" }, "Disable or remove the SNMP service if it is not used."),

    // ---- Audit policy ----
    aud("audit.credential-validation", "medium", "Credential validation is audited (success and failure)", "Credential Validation", SAE),
    aud("audit.user-account-mgmt", "medium", "User account changes are audited (success and failure)", "User Account Management", SAE),
    aud("audit.security-group-mgmt", "low", "Security group changes are audited (success)", "Security Group Management", SUC),
    aud("audit.process-creation", "medium", "Process creation is audited (success)", "Process Creation", SUC),
    aud("audit.account-lockout", "low", "Account lockouts are audited (failure)", "Account Lockout", FAI),
    aud("audit.logon", "medium", "Sign-ins are audited (success and failure)", "Logon", SAE),
    aud("audit.logoff", "low", "Sign-outs are audited (success)", "Logoff", SUC),
    aud("audit.special-logon", "low", "Special (administrator) sign-ins are audited (success)", "Special Logon", SUC),
    aud("audit.policy-change", "medium", "Audit policy changes are audited (success)", "Audit Policy Change", SUC),
    aud("audit.system-integrity", "medium", "System integrity events are audited (success and failure)", "System Integrity", SAE),
    aud("audit.security-state-change", "low", "Security state changes are audited (success)", "Security State Change", SUC),

    // ---- Device protection ----
    mk("dev.bitlocker", "Device protection", "high", "The system drive is protected by BitLocker", "Drive encryption protects data on a lost or stolen device. Reads the protection state of the Windows drive.", "command", { id: "bitlocker-os-protection" }, { op: "in", value: ["On", "1"] }, "Turn on BitLocker for the system drive and keep the recovery key somewhere safe.", { absent: "fail" }),
    mk("dev.tpm", "Device protection", "low", "A TPM is present and ready", "A TPM holds encryption keys and supports secure sign-in.", "command", { id: "tpm-ready" }, { op: "eq", value: "True" }, "Enable the TPM in the firmware setup; on a virtual machine, add a virtual TPM.", { absent: "not_applicable" }),
    mk("dev.secure-boot", "Device protection", "low", "Secure Boot is on", "Secure Boot stops untrusted boot software from loading.", "command", { id: "secure-boot" }, { op: "eq", value: "True" }, "Enable Secure Boot in the UEFI firmware setup.", { absent: "not_applicable" }),
    mk("dev.local-admins", "Device protection", "low", "No more than three accounts are local administrators", "Every extra local administrator is another account whose theft gives full control.", "command", { id: "local-admin-count" }, { op: "range", max: 3 }, "Remove accounts that do not need to be local administrators from the Administrators group."),
];

export const CIS_L1_NOTICE =
    "Aligned with CIS-style Level 1 hardening. This is not a certified CIS Benchmark, was written by ADG RMM from general hardening practice, and does not use CIS's text or numbering. A pass here is not evidence of CIS compliance.";

export const CIS_L1_PROFILE: Profile = {
    key: "cis-aligned-l1-win",
    name: "CIS-aligned Level 1 (Windows 10/11)",
    description:
        "Workstation hardening checks of the kind found in CIS-style Level 1 baselines: account policy, sign-in and credential protection, User Account Control, network protocols, remote access, logging, firewall, audit policy and device protection. Read-only.",
    version: 1,
    notice: CIS_L1_NOTICE,
    checks: CIS_L1_CHECKS,
};
