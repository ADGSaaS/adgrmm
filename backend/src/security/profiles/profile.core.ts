// backend/src/security/profiles/profile.core.ts
//
// Security baseline PROFILES. A profile is plain data: a list of checks, each saying what to read on a Windows device (a registry value,
// a local security policy setting, an audit policy subcategory, a service, a firewall profile property, an optional feature, or one of
// a few fixed read-only commands) and what value is expected. Reading is done by a generated, read-only PowerShell script (see
// buildProfileScript); judging is done here, from the raw observations, so a profile can be changed without touching any device.
//
// The existing "MSP hygiene" baseline (security.baseline.ts) is NOT a profile in this sense and keeps its own scan and scoring.
// It is listed beside the profiles so it can be chosen, and it stays the default.
//
// Pure functions: no database, no framework, no device.
export type Severity = "critical" | "high" | "medium" | "low";
export type CheckType = "registry" | "secpol" | "auditpol" | "service" | "firewall" | "feature" | "command";
export type CheckResult = "pass" | "fail" | "unknown" | "not_applicable";
export type Grade = "A" | "B" | "C" | "D" | "F";

export type Expect =
    | { op: "eq" | "ne"; value: string | number | boolean }
    | { op: "in" | "notin"; value: Array<string | number | boolean> }
    | { op: "range"; min?: number; max?: number }
    | { op: "contains" | "matches"; value: string };

export type ProfileCheck = {
    id: string;
    title: string;
    description: string;
    category: string;
    severity: Severity;
    type: CheckType;
    params: Record<string, string>;
    expect: Expect;
    /** What it means when the setting is not present at all. Default "fail". */
    absentIs?: "pass" | "fail" | "not_applicable";
    remediation: string;
};

export type Profile = {
    key: string;
    name: string;
    description: string;
    version: number;
    /** Said in the console wherever the profile is shown. */
    notice?: string;
    checks: ProfileCheck[];
};

/** What the script found for one check. */
export type Observation = { s: "ok" | "absent" | "error"; v?: string | number | boolean | null; d?: string };
export type Observations = Record<string, Observation>;

export const SEVERITY_WEIGHT: Record<Severity, number> = { critical: 8, high: 5, medium: 3, low: 1 };
export const CHECK_TYPES: CheckType[] = ["registry", "secpol", "auditpol", "service", "firewall", "feature", "command"];

/** The fixed read-only commands a profile may ask for. A profile names one; it can never supply command text. */
export const COMMAND_IDS = ["bitlocker-os-protection", "tpm-ready", "secure-boot", "local-admin-count", "defender-realtime", "firewall-service"] as const;
export type CommandId = (typeof COMMAND_IDS)[number];

const SECPOL_SETTINGS = [
    "MinimumPasswordAge", "MaximumPasswordAge", "MinimumPasswordLength", "PasswordComplexity", "PasswordHistorySize", "LockoutBadCount",
    "ResetLockoutCount", "LockoutDuration", "ClearTextPassword", "EnableAdminAccount", "EnableGuestAccount", "RequireLogonToChangePassword", "ForceLogoffWhenHourExpire",
];
const FIREWALL_PROFILES = ["domain", "private", "public"];
const FIREWALL_PROPS = ["Enabled", "DefaultInboundAction", "DefaultOutboundAction", "LogAllowed", "LogBlocked", "LogMaxSizeKilobytes", "NotifyOnListen"];
const SERVICE_FIELDS = ["state", "start"];
const SAFE_NAME = /^[A-Za-z0-9 _.\-]{1,100}$/;
const SAFE_REG_PATH = /^HKLM\\[A-Za-z0-9 _.\\{}()\-]{1,300}$/;

// ---- validation ----------------------------------------------------------------------------------------------------

/** Why a profile (typically an imported JSON file) is not acceptable, as sentences. Empty when it is fine. */
export function validateProfile(input: unknown): string[] {
    const bad: string[] = [];
    const p = input as any;
    if (!p || typeof p !== "object") return ["The profile must be a JSON object."];
    if (typeof p.key !== "string" || !/^[a-z0-9][a-z0-9-]{1,49}$/.test(p.key)) bad.push("key must be 2 to 50 lower case letters, digits or dashes.");
    if (typeof p.name !== "string" || !p.name.trim() || p.name.length > 120) bad.push("name is required (at most 120 characters).");
    if (typeof p.description !== "string" || p.description.length > 2000) bad.push("description must be text (at most 2000 characters).");
    if (!Number.isInteger(p.version) || p.version < 1 || p.version > 100000) bad.push("version must be a whole number of 1 or more.");
    if (!Array.isArray(p.checks) || p.checks.length === 0) bad.push("checks must be a list with at least one check.");
    else if (p.checks.length > 400) bad.push("A profile may have at most 400 checks.");
    else {
        const seen = new Set<string>();
        p.checks.forEach((c: any, i: number) => {
            const at = `Check ${i + 1}${typeof c?.id === "string" ? ` (${c.id.slice(0, 40)})` : ""}`;
            for (const m of validateCheck(c)) bad.push(`${at}: ${m}`);
            if (typeof c?.id === "string") { if (seen.has(c.id)) bad.push(`${at}: the id is used twice.`); seen.add(c.id); }
        });
    }
    return bad.slice(0, 30);
}

export function validateCheck(c: any): string[] {
    const bad: string[] = [];
    if (!c || typeof c !== "object") return ["must be an object."];
    if (typeof c.id !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{1,59}$/.test(c.id)) bad.push("id must be 2 to 60 letters, digits, dots, dashes or underscores.");
    for (const f of ["title", "description", "category", "remediation"]) {
        if (typeof c[f] !== "string" || !c[f].trim() || c[f].length > 1500) bad.push(`${f} is required text.`);
    }
    if (!["critical", "high", "medium", "low"].includes(c.severity)) bad.push("severity must be critical, high, medium or low.");
    if (c.absentIs !== undefined && !["pass", "fail", "not_applicable"].includes(c.absentIs)) bad.push("absentIs must be pass, fail or not_applicable.");
    if (!CHECK_TYPES.includes(c.type)) { bad.push(`type must be one of ${CHECK_TYPES.join(", ")}.`); return bad; }
    const params = c.params && typeof c.params === "object" ? c.params : null;
    if (!params) { bad.push("params is required."); return bad; }
    const s = (k: string) => (typeof params[k] === "string" ? (params[k] as string) : "");
    switch (c.type as CheckType) {
        case "registry":
            if (!SAFE_REG_PATH.test(s("path")) || s("path").includes("..")) bad.push("params.path must start with HKLM\\ and use only plain key-name characters.");
            if (!SAFE_NAME.test(s("name"))) bad.push("params.name must be a plain value name.");
            break;
        case "secpol":
            if (!SECPOL_SETTINGS.includes(s("setting"))) bad.push(`params.setting must be one of ${SECPOL_SETTINGS.join(", ")}.`);
            break;
        case "auditpol":
            if (!SAFE_NAME.test(s("subcategory"))) bad.push("params.subcategory must be an audit subcategory name such as Logon.");
            break;
        case "service":
            if (!SAFE_NAME.test(s("name"))) bad.push("params.name must be a service name.");
            if (!SERVICE_FIELDS.includes(s("field"))) bad.push("params.field must be state or start.");
            break;
        case "firewall":
            if (!FIREWALL_PROFILES.includes(s("profile"))) bad.push("params.profile must be domain, private or public.");
            if (!FIREWALL_PROPS.includes(s("property"))) bad.push(`params.property must be one of ${FIREWALL_PROPS.join(", ")}.`);
            break;
        case "feature":
            if (!SAFE_NAME.test(s("name"))) bad.push("params.name must be a Windows optional feature name.");
            break;
        case "command":
            if (!(COMMAND_IDS as readonly string[]).includes(s("id"))) bad.push(`params.id must be one of ${COMMAND_IDS.join(", ")}. A profile cannot carry its own command text.`);
            break;
    }
    bad.push(...validateExpect(c.expect));
    return bad;
}

function validateExpect(e: any): string[] {
    if (!e || typeof e !== "object") return ["expect is required."];
    const scalar = (v: unknown) => ["string", "number", "boolean"].includes(typeof v);
    switch (e.op) {
        case "eq": case "ne": return scalar(e.value) ? [] : ["expect.value must be a text, number or true/false."];
        case "in": case "notin": return Array.isArray(e.value) && e.value.length > 0 && e.value.length <= 50 && e.value.every(scalar) ? [] : ["expect.value must be a list of up to 50 values."];
        case "range": {
            const ok = (v: unknown) => v === undefined || (typeof v === "number" && Number.isFinite(v));
            if (!ok(e.min) || !ok(e.max) || (e.min === undefined && e.max === undefined)) return ["expect needs a number min, max or both."];
            if (e.min !== undefined && e.max !== undefined && e.min > e.max) return ["expect.min is above expect.max."];
            return [];
        }
        case "contains": return typeof e.value === "string" && e.value.length > 0 && e.value.length <= 200 ? [] : ["expect.value must be text (up to 200 characters)."];
        case "matches": {
            if (typeof e.value !== "string" || !e.value || e.value.length > 200) return ["expect.value must be a pattern (up to 200 characters)."];
            try { new RegExp(e.value, "i"); } catch { return ["expect.value is not a valid pattern."]; }
            if (/(\([^)]*[+*][^)]*\))[+*{]/.test(e.value)) return ["expect.value has a nested repeat that could run very long; simplify it."];
            return [];
        }
        default: return ["expect.op must be eq, ne, in, notin, range, contains or matches."];
    }
}

// ---- judging -------------------------------------------------------------------------------------------------------

const norm = (v: unknown): string => String(v).trim().toLowerCase();
const asNumber = (v: unknown): number | null => {
    if (typeof v === "number") return Number.isFinite(v) ? v : null;
    if (typeof v === "boolean") return v ? 1 : 0;
    if (typeof v === "string" && v.trim() !== "" && Number.isFinite(Number(v))) return Number(v);
    return null;
};

/** Whether a value read from the device meets the expectation. Text is compared without regard to case; numbers by value. */
export function meets(expect: Expect, actual: string | number | boolean): boolean {
    const same = (a: unknown, b: unknown) => {
        const na = asNumber(a), nb = asNumber(b);
        return na !== null && nb !== null && typeof a !== "boolean" && typeof b !== "boolean" ? na === nb : norm(a) === norm(b);
    };
    switch (expect.op) {
        case "eq": return same(actual, expect.value);
        case "ne": return !same(actual, expect.value);
        case "in": return expect.value.some((v) => same(actual, v));
        case "notin": return !expect.value.some((v) => same(actual, v));
        case "range": {
            const n = asNumber(actual);
            return n !== null && (expect.min === undefined || n >= expect.min) && (expect.max === undefined || n <= expect.max);
        }
        case "contains": return norm(actual).includes(norm(expect.value));
        case "matches": try { return new RegExp(expect.value, "i").test(String(actual).slice(0, 4000)); } catch { return false; }
    }
}

export function describeExpect(e: Expect): string {
    switch (e.op) {
        case "eq": return `equal to ${e.value}`;
        case "ne": return `anything but ${e.value}`;
        case "in": return `one of ${e.value.join(", ")}`;
        case "notin": return `none of ${e.value.join(", ")}`;
        case "range": return e.min !== undefined && e.max !== undefined ? `from ${e.min} to ${e.max}` : e.min !== undefined ? `${e.min} or more` : `${e.max} or less`;
        case "contains": return `containing "${e.value}"`;
        case "matches": return `matching ${e.value}`;
    }
}

export type CheckOutcome = { id: string; result: CheckResult; actual: string | number | boolean | null; detail: string };

export function evaluateCheck(check: ProfileCheck, obs: Observation | undefined): CheckOutcome {
    const base = { id: check.id };
    if (!obs) return { ...base, result: "unknown", actual: null, detail: "The device did not report this setting." };
    if (obs.s === "error") return { ...base, result: "unknown", actual: null, detail: `Could not be read${obs.d ? `: ${String(obs.d).slice(0, 200)}` : "."}` };
    if (obs.s === "absent") {
        const how = check.absentIs ?? "fail";
        const detail = "The setting is not configured on this device.";
        return { ...base, result: how === "pass" ? "pass" : how === "fail" ? "fail" : "not_applicable", actual: null, detail };
    }
    const v = obs.v;
    if (v === null || v === undefined) return { ...base, result: "unknown", actual: null, detail: "The value was empty." };
    const ok = meets(check.expect, v);
    return { ...base, result: ok ? "pass" : "fail", actual: v, detail: ok ? `Value ${v}.` : `Value ${v}; expected ${describeExpect(check.expect)}.` };
}

export type ProfileEvaluation = {
    score: number | null;
    grade: Grade | null;
    counts: Record<CheckResult, number>;
    failedBySeverity: Record<Severity, number>;
    results: CheckOutcome[];
};

export function gradeFor(score: number): Grade {
    return score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F";
}

/**
 * The score is the weighted share of passed checks among those that apply and could be read (pass + fail); weights come from the
 * severity. Unreadable checks and checks that do not apply are in neither part. With nothing readable there is no score.
 */
export function evaluateProfile(profile: Pick<Profile, "checks">, obs: Observations): ProfileEvaluation {
    const counts: Record<CheckResult, number> = { pass: 0, fail: 0, unknown: 0, not_applicable: 0 };
    const failedBySeverity: Record<Severity, number> = { critical: 0, high: 0, medium: 0, low: 0 };
    let pass = 0, fail = 0;
    const results = profile.checks.map((c) => {
        const o = evaluateCheck(c, obs?.[c.id]);
        counts[o.result]++;
        const w = SEVERITY_WEIGHT[c.severity];
        if (o.result === "pass") pass += w;
        if (o.result === "fail") { fail += w; failedBySeverity[c.severity]++; }
        return o;
    });
    const score = pass + fail === 0 ? null : Math.round((100 * pass) / (pass + fail));
    return { score, grade: score === null ? null : gradeFor(score), counts, failedBySeverity, results };
}

// ---- reading (the generated script) --------------------------------------------------------------------------------

/** The part of a check the script needs; judging is not given to the device. */
const probeOf = (c: ProfileCheck) => ({ id: c.id, t: c.type, p: c.params });

export const PROFILE_OUTPUT_MARKER = "ADG_PROFILE_JSON:";

/**
 * A PowerShell script that READS what the checks ask about and prints one JSON line of observations. It changes nothing: every branch
 * is a Get-* cmdlet, a registry read, `secedit /export` (to a temporary file that is deleted), `auditpol /get`, or one of the fixed
 * commands in COMMAND_SNIPPETS. Only validated parameters are put into it, and as data (base64 JSON), never as script text.
 */
export function buildProfileScript(checks: ProfileCheck[]): string {
    for (const c of checks) {
        const bad = validateCheck(c);
        if (bad.length) throw new Error(`Check ${c.id}: ${bad[0]}`);
    }
    const b64 = Buffer.from(JSON.stringify(checks.map(probeOf)), "utf8").toString("base64");
    return `$ErrorActionPreference = 'Continue'
$ProgressPreference = 'SilentlyContinue'
$checks = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')) | ConvertFrom-Json
$out = [ordered]@{}
function Put($id, $s, $v, $d) { $out[$id] = [ordered]@{ s = $s; v = $v; d = $d } }
$script:sec = $null; $script:audit = $null; $script:fw = @{}
function Get-SecMap {
    if ($null -eq $script:sec) {
        $map = @{}
        $f = Join-Path $env:TEMP ('adg-sec-' + [guid]::NewGuid().ToString('N') + '.inf')
        try {
            & secedit.exe /export /cfg $f /areas SECURITYPOLICY | Out-Null
            if (Test-Path $f) { foreach ($l in (Get-Content $f)) { if ($l -match '^\\s*([A-Za-z]+)\\s*=\\s*(.*)$') { $map[$matches[1]] = $matches[2].Trim() } } }
        } catch { } finally { if (Test-Path $f) { Remove-Item $f -Force -ErrorAction SilentlyContinue } }
        $script:sec = $map
    }
    return $script:sec
}
function Get-AuditMap {
    if ($null -eq $script:audit) {
        $map = @{}
        try { foreach ($r in (& auditpol.exe /get /category:* /r | ConvertFrom-Csv)) { $map[$r.Subcategory] = $r.'Inclusion Setting' } } catch { }
        $script:audit = $map
    }
    return $script:audit
}
foreach ($c in $checks) {
    try {
        $p = $c.p
        switch ($c.t) {
            'registry' {
                $path = 'Registry::HKEY_LOCAL_MACHINE\\' + $p.path.Substring(5)
                $item = Get-ItemProperty -LiteralPath $path -Name $p.name -ErrorAction SilentlyContinue
                if ($null -eq $item -or $null -eq $item.($p.name)) { Put $c.id 'absent' $null $null } else { Put $c.id 'ok' ($item.($p.name) -join ',') $null }
            }
            'secpol' {
                $m = Get-SecMap
                if ($m.Count -eq 0) { Put $c.id 'error' $null 'secedit could not be read (needs administrator rights)' }
                elseif ($m.ContainsKey($p.setting)) { Put $c.id 'ok' $m[$p.setting] $null } else { Put $c.id 'absent' $null $null }
            }
            'auditpol' {
                $m = Get-AuditMap
                if ($m.Count -eq 0) { Put $c.id 'error' $null 'auditpol could not be read' }
                elseif ($m.ContainsKey($p.subcategory)) {
                    $v = [string]$m[$p.subcategory]
                    if ($v -match 'Success and Failure') { $n = 'Success and Failure' } elseif ($v -match '^Success$') { $n = 'Success' } elseif ($v -match '^Failure$') { $n = 'Failure' } elseif ($v -match 'No Auditing') { $n = 'No Auditing' } else { $n = $null }
                    if ($null -eq $n) { Put $c.id 'error' $null 'The audit setting is not in English and could not be read' } else { Put $c.id 'ok' $n $null }
                } else { Put $c.id 'absent' $null $null }
            }
            'service' {
                $s = Get-CimInstance -ClassName Win32_Service -Filter ("Name='" + $p.name + "'") -ErrorAction Stop
                if ($null -eq $s) { Put $c.id 'absent' $null $null } elseif ($p.field -eq 'state') { Put $c.id 'ok' ([string]$s.State) $null } else { Put $c.id 'ok' ([string]$s.StartMode) $null }
            }
            'firewall' {
                if (-not $script:fw.ContainsKey($p.profile)) { $script:fw[$p.profile] = Get-NetFirewallProfile -Name $p.profile -ErrorAction Stop }
                $v = $script:fw[$p.profile].($p.property)
                if ($null -eq $v) { Put $c.id 'absent' $null $null } else { Put $c.id 'ok' ([string]$v) $null }
            }
            'feature' {
                $f = Get-WindowsOptionalFeature -Online -FeatureName $p.name -ErrorAction SilentlyContinue
                if ($null -eq $f) { Put $c.id 'absent' $null $null } else { Put $c.id 'ok' ([string]$f.State) $null }
            }
            'command' {
${COMMAND_SNIPPETS}
            }
            default { Put $c.id 'error' $null 'Unknown check type' }
        }
    } catch { Put $c.id 'error' $null ($_.Exception.Message) }
}
Write-Output ('${PROFILE_OUTPUT_MARKER}' + ($out | ConvertTo-Json -Depth 4 -Compress))
`;
}

/** The fixed commands. Each only reads, and prints a short plain value. Indented to sit inside the script's switch. */
const COMMAND_SNIPPETS = `                switch ($p.id) {
                    'bitlocker-os-protection' { $v = Get-BitLockerVolume -MountPoint $env:SystemDrive -ErrorAction Stop; Put $c.id 'ok' ([string]$v.ProtectionStatus) $null }
                    'tpm-ready' { $t = Get-Tpm -ErrorAction Stop; Put $c.id 'ok' ([string]($t.TpmPresent -and $t.TpmReady)) $null }
                    'secure-boot' { try { Put $c.id 'ok' ([string](Confirm-SecureBootUEFI -ErrorAction Stop)) $null } catch { Put $c.id 'ok' 'Unsupported' $null } }
                    'local-admin-count' { $m = @(Get-LocalGroupMember -SID 'S-1-5-32-544' -ErrorAction Stop); Put $c.id 'ok' $m.Count $null }
                    'defender-realtime' { $d = Get-MpComputerStatus -ErrorAction Stop; Put $c.id 'ok' ([string]$d.RealTimeProtectionEnabled) $null }
                    'firewall-service' { $s = Get-CimInstance -ClassName Win32_Service -Filter "Name='mpssvc'" -ErrorAction Stop; Put $c.id 'ok' ([string]$s.State) $null }
                    default { Put $c.id 'error' $null 'Unknown command' }
                }`;

/** Reads the script's output. Throws a sentence when there is no result in it. */
export function parseProfileOutput(stdout: string, stderr = ""): Observations {
    const line = String(stdout ?? "").split(/\r?\n/).reverse().find((l) => l.startsWith(PROFILE_OUTPUT_MARKER));
    if (!line) {
        const why = String(stderr ?? "").trim().split(/\r?\n/)[0];
        throw new Error(why ? `The scan did not return a result: ${why.slice(0, 200)}` : "The scan did not return a result.");
    }
    let raw: any;
    try { raw = JSON.parse(line.slice(PROFILE_OUTPUT_MARKER.length)); } catch { throw new Error("The scan result could not be read."); }
    const out: Observations = {};
    if (raw && typeof raw === "object") {
        for (const [id, o] of Object.entries<any>(raw)) {
            if (!o || typeof o !== "object") continue;
            const s = o.s === "ok" || o.s === "absent" || o.s === "error" ? o.s : "error";
            const v = typeof o.v === "string" || typeof o.v === "number" || typeof o.v === "boolean" ? o.v : null;
            out[id] = { s, v, ...(typeof o.d === "string" ? { d: o.d.slice(0, 300) } : {}) };
        }
    }
    return out;
}
