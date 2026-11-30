using System.Security.Cryptography;
using System.Text;
using System.Text.Json.Serialization;
using System.Text.RegularExpressions;

namespace AdgRmm.Agent.Shared;

// Removing a Windows program with the uninstall string the program itself registered (Add/Remove Programs), not only through Chocolatey.
//
// Rules this file keeps:
//   * The target is chosen by a stable id taken from the device's OWN registry (a hash of scope, user, registry view and key name).
//     The server never sends a command, a file name or a switch that is not on the fixed list below.
//   * Nothing goes through a shell. The command is a file plus an argument string handed to CreateProcess.
//   * No switch is invented. A silent method is used only when the program registered one (QuietUninstallString), when it is an MSI
//     product (msiexec /x {ProductCode}), or when the uninstaller is positively identified as Inno Setup or NSIS. Otherwise the plan says
//     "none" and the technician chooses custom switches or an interactive run.
//   * After the uninstaller returns, the registry is read again and the result says honestly whether the entry is gone.

/// <summary>One raw Uninstall key as read from the registry, before any interpretation. Values are whatever the registry held.</summary>
public sealed record RegRaw(string Scope, string? User, string View, string KeyName, IReadOnlyDictionary<string, object?> Values);

/// <summary>One program listed under an Uninstall key.</summary>
public sealed class RegUninstallEntry
{
    public string Id { get; init; } = "";
    /// <summary>"machine" (HKLM) or "user" (a user's own hive).</summary>
    public string Scope { get; init; } = "machine";
    public string? User { get; init; }
    /// <summary>"64" or "32" for HKLM, "user" for a hive under HKEY_USERS.</summary>
    public string View { get; init; } = "64";
    public string KeyName { get; init; } = "";
    public string DisplayName { get; init; } = "";
    public string? Version { get; init; }
    public string? Publisher { get; init; }
    public string? UninstallString { get; init; }
    public string? QuietUninstallString { get; init; }
    public bool WindowsInstaller { get; init; }
    public string? ProductCode { get; init; }
    public bool SystemComponent { get; init; }
    public string? ParentKeyName { get; init; }
    public bool NoRemove { get; init; }
    public string? ReleaseType { get; init; }
}

/// <summary>What the inventory tells the server about how an item could be removed. Nothing here is a command.</summary>
public sealed class UninstallInfo
{
    /// <summary>"msi", "quiet" (the program's own QuietUninstallString), "known" (a switch known for that installer family), "none" or "refused".</summary>
    [JsonPropertyName("silent")] public string Silent { get; set; } = "none";
    [JsonPropertyName("hasUninstallString")] public bool HasUninstallString { get; set; }
    [JsonPropertyName("msi")] public bool Msi { get; set; }
    /// <summary>Why a removal is refused outright (agent itself, system component, update, not removable), or null.</summary>
    [JsonPropertyName("refused"), JsonIgnore(Condition = JsonIgnoreCondition.WhenWritingNull)] public string? Refused { get; set; }
    /// <summary>Security software: removal needs an explicit confirmation.</summary>
    [JsonPropertyName("security")] public bool Security { get; set; }
}

public sealed record UninstallPlan(string Kind, string? File, IReadOnlyList<string> Args, string? RawArgs, string Description, string? LogPath, bool Interactive, int SettleSeconds, string? Why)
{
    public bool Runnable => Kind != "none";
    /// <summary>The arguments as one string, exactly as registered (or, for msiexec, quoted from the fixed list). No shell reads it.</summary>
    public string ArgumentString => RawArgs ?? string.Join(" ", Args.Select(SoftwareInstall.QuoteArg));
    /// <summary>The whole command line: the quoted file, then the arguments.</summary>
    public string CommandLine => SoftwareInstall.QuoteArg(File!) + (ArgumentString.Length > 0 ? " " + ArgumentString : "");
}

public static class RegistryUninstall
{
    public static readonly TimeSpan DefaultTimeout = TimeSpan.FromMinutes(20);
    public const int MaxLogTailBytes = 4096;

    private static readonly Regex Guid = new(@"^\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}$", RegexOptions.Compiled);
    private static readonly Regex GuidInText = new(@"\{[0-9A-Fa-f]{8}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{4}-[0-9A-Fa-f]{12}\}", RegexOptions.Compiled);
    private static readonly Regex IdRx = new("^[0-9a-f]{20}$", RegexOptions.Compiled);

    public static bool IsValidId(string? id) => id is not null && IdRx.IsMatch(id);
    public static bool IsProductCode(string? s) => s is not null && Guid.IsMatch(s);

    // ── Reading ────────────────────────────────────────────────────────────

    /// <summary>A stable id for one Uninstall key: the same key gives the same id on every scan; another user's or view's copy gets another.</summary>
    public static string MakeId(string scope, string? user, string view, string keyName)
    {
        var text = $"{scope.ToLowerInvariant()}|{(user ?? "").ToLowerInvariant()}|{view.ToLowerInvariant()}|{keyName.ToLowerInvariant()}";
        return Convert.ToHexString(SHA256.HashData(Encoding.UTF8.GetBytes(text))).ToLowerInvariant()[..20];
    }

    private static string? Text(IReadOnlyDictionary<string, object?> v, string name, int max)
    {
        if (!v.TryGetValue(name, out var o) || o is null) return null;
        string? s = o switch
        {
            string str => str,
            int or uint or long or ulong or short or ushort or byte => Convert.ToString(o, System.Globalization.CultureInfo.InvariantCulture),
            _ => null, // byte[] (REG_BINARY) and anything else is not text
        };
        if (s is null) return null;
        var cleaned = new string(s.Where(c => !char.IsControl(c) || c == '\t').ToArray()).Trim();
        if (cleaned.Length == 0) return null;
        return cleaned.Length > max ? cleaned[..max] : cleaned;
    }

    private static bool Flag(IReadOnlyDictionary<string, object?> v, string name)
    {
        if (!v.TryGetValue(name, out var o) || o is null) return false;
        return o switch
        {
            int i => i == 1,
            uint u => u == 1,
            long l => l == 1,
            string s => s.Trim() == "1",
            _ => false,
        };
    }

    /// <summary>Turns a raw key into an entry, or null when it is not a listed program (no usable DisplayName).</summary>
    public static RegUninstallEntry? FromRaw(RegRaw raw)
    {
        if (string.IsNullOrWhiteSpace(raw.KeyName) || raw.KeyName.Length > 256) return null;
        var name = Text(raw.Values, "DisplayName", 256);
        if (name is null) return null;
        var uninstall = Text(raw.Values, "UninstallString", 2048);
        var quiet = Text(raw.Values, "QuietUninstallString", 2048);
        var msiFlag = Flag(raw.Values, "WindowsInstaller");
        string? code = Guid.IsMatch(raw.KeyName) ? raw.KeyName : null;
        if (code is null && uninstall is not null && IsMsiexec(uninstall, out _))
        {
            var m = GuidInText.Match(uninstall);
            if (m.Success) code = m.Value;
        }
        return new RegUninstallEntry
        {
            Id = MakeId(raw.Scope, raw.User, raw.View, raw.KeyName),
            Scope = raw.Scope == "user" ? "user" : "machine",
            User = raw.Scope == "user" ? raw.User : null,
            View = raw.View,
            KeyName = raw.KeyName,
            DisplayName = name,
            Version = Text(raw.Values, "DisplayVersion", 128),
            Publisher = Text(raw.Values, "Publisher", 256),
            UninstallString = uninstall,
            QuietUninstallString = quiet,
            WindowsInstaller = msiFlag || (code is not null && uninstall is not null && IsMsiexec(uninstall, out _)),
            ProductCode = code,
            SystemComponent = Flag(raw.Values, "SystemComponent"),
            ParentKeyName = Text(raw.Values, "ParentKeyName", 256),
            NoRemove = Flag(raw.Values, "NoRemove"),
            ReleaseType = Text(raw.Values, "ReleaseType", 64),
        };
    }

    /// <summary>The same program in the 64 and 32 bit views of HKLM is two keys; both are kept (each has its own id).</summary>
    public static List<RegUninstallEntry> FromRaws(IEnumerable<RegRaw> raws)
    {
        var list = new List<RegUninstallEntry>();
        var seen = new HashSet<string>();
        foreach (var r in raws)
        {
            var e = FromRaw(r);
            if (e is not null && seen.Add(e.Id)) list.Add(e);
        }
        return list;
    }

    // ── Command parsing ────────────────────────────────────────────────────

    /// <summary>
    /// Splits an uninstall string into the program and its arguments, keeping the arguments as written. A quoted path is taken up to the closing
    /// quote; an unquoted one up to the first ".exe" or ".msi" that is followed by a space or the end (so "C:\Program Files\X\unins000.exe /S" works).
    /// Returns false for text with no recognisable program.
    /// </summary>
    public static bool TrySplit(string? commandLine, Func<string, string> expand, out string file, out string args)
    {
        file = args = "";
        if (string.IsNullOrWhiteSpace(commandLine)) return false;
        var s = commandLine.Trim();
        if (s.Any(c => char.IsControl(c) && c != '\t')) return false;
        if (s[0] == '"')
        {
            var close = s.IndexOf('"', 1);
            if (close < 2) return false;
            file = s[1..close];
            args = s[(close + 1)..].Trim();
        }
        else
        {
            var m = Regex.Match(s, @"^(.+?\.(?:exe|msi))(?=\s|$)(.*)$", RegexOptions.IgnoreCase | RegexOptions.Singleline);
            if (!m.Success) return false;
            file = m.Groups[1].Value;
            args = m.Groups[2].Value.Trim();
        }
        file = expand(file.Trim());
        return file.Length > 0 && file.Length <= 520;
    }

    private static bool IsAbsolute(string f) => Regex.IsMatch(f, @"^(?:[A-Za-z]:[\\/]|\\\\[^\\]+\\)");

    public static string BaseName(string file)
    {
        var i = file.LastIndexOfAny(new[] { '\\', '/' });
        return i >= 0 ? file[(i + 1)..] : file;
    }

    public static bool IsMsiexec(string commandLine, out string args)
    {
        args = "";
        var m = Regex.Match(commandLine.Trim(), @"^""?(?:[A-Za-z]:[\\/][^""]*[\\/])?msiexec(?:\.exe)?""?(?:\s+(.*))?$", RegexOptions.IgnoreCase | RegexOptions.Singleline);
        if (!m.Success) return false;
        args = m.Groups[1].Success ? m.Groups[1].Value : "";
        return true;
    }

    // ── Guards ─────────────────────────────────────────────────────────────

    private static readonly Regex AgentSelf = new(@"(^|[^A-Za-z0-9])(ADG[ _-]?RMM|AdgRmm|RemoteIQ)([^A-Za-z0-9]|$)", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex UpdateName = new(@"^(Security Update|Update for|Hotfix|Cumulative Update|Service Pack)\b|\bKB\d{6,8}\b", RegexOptions.Compiled | RegexOptions.IgnoreCase);
    private static readonly Regex SecurityProduct = new(
        @"defender|crowdstrike|falcon sensor|sentinel ?one|sophos|bitdefender|eset\b|webroot|malwarebytes|huntress|kaspersky|trend micro|symantec|norton|mcafee|cylance|carbon black|cortex xdr|traps\b|avast|\bavg\b|avira|f-secure|elastic (agent|endpoint)|sysmon|microsoft (security|endpoint)|blackpoint|threatlocker|cisco secure endpoint|amp for endpoints|emsisoft|vipre|panda (security|adaptive)|watchguard (epdr|endpoint)",
        RegexOptions.Compiled | RegexOptions.IgnoreCase);

    /// <summary>Why this entry may never be removed from here, or null. The agent's own entry, system components, updates and programs that say they cannot be removed.</summary>
    public static string? RefusalFor(RegUninstallEntry e)
    {
        if (AgentSelf.IsMatch(e.DisplayName) || AgentSelf.IsMatch(e.KeyName) || (e.Publisher is not null && AgentSelf.IsMatch(e.Publisher)))
            return "This is the ADG RMM agent itself. Removing it would cut this device off, so it is never removed from here.";
        if (e.SystemComponent) return "This is a system component (SystemComponent is set), not a program that is meant to be removed.";
        if (e.NoRemove) return "This program is marked as not removable (NoRemove is set).";
        if (!string.IsNullOrWhiteSpace(e.ParentKeyName) || (e.ReleaseType is not null && Regex.IsMatch(e.ReleaseType, "update|hotfix", RegexOptions.IgnoreCase)) || UpdateName.IsMatch(e.DisplayName))
            return "This is an update of another product. Updates are removed through Windows Update or the patch tools, not here.";
        return null;
    }

    public static bool IsSecuritySoftware(RegUninstallEntry e) =>
        SecurityProduct.IsMatch(e.DisplayName) || (e.Publisher is not null && SecurityProduct.IsMatch(e.Publisher) && !Regex.IsMatch(e.DisplayName, "redistributable|runtime", RegexOptions.IgnoreCase));

    // ── Planning ───────────────────────────────────────────────────────────

    /// <summary>
    /// What a plan can learn about the machine. "inno" and "nsis" are decided from the uninstaller's own bytes (see <see cref="DetectFamily"/>),
    /// never from its name alone.
    /// </summary>
    public interface IProbe
    {
        string ExpandEnvironment(string text);
        /// <summary>The first bytes of a file, or null when it cannot be read.</summary>
        byte[]? ReadHead(string path, int max);
    }

    public const int FamilyProbeBytes = 4 * 1024 * 1024;

    private static bool Contains(byte[] data, string ascii)
    {
        var needle = Encoding.ASCII.GetBytes(ascii);
        return data.AsSpan().IndexOf(needle) >= 0;
    }

    /// <summary>"inno" (Inno Setup uninstaller), "nsis" (Nullsoft installer) or null. Looks for the strings those tools embed in every uninstaller.</summary>
    public static string? DetectFamily(byte[]? head)
    {
        if (head is null || head.Length < 1024 || head[0] != (byte)'M' || head[1] != (byte)'Z') return null;
        if (Contains(head, "Inno Setup Setup Data") || Contains(head, "Inno Setup Messages") || Contains(head, "Inno Setup")) return "inno";
        if (Contains(head, "Nullsoft Install System")) return "nsis";
        return null;
    }

    private static readonly string[] SilentSwitches = { "/S", "/SILENT", "/VERYSILENT", "/QUIET", "/Q", "/QN", "-S", "-SILENT", "--SILENT", "--QUIET", "--UNINSTALL" };

    private static bool HasSilent(string args) =>
        SoftwareInstall.SplitArgs(args).Any(a => SilentSwitches.Contains(a.ToUpperInvariant()));

    /// <summary>
    /// Chooses how to run the removal. <paramref name="mode"/> is "auto" (silent only), "custom" (the program's uninstall string plus the
    /// technician's switches) or "interactive" (the program's uninstall string as it is, shown to a signed-in user).
    /// </summary>
    public static UninstallPlan Plan(RegUninstallEntry e, string mode, string? customArgs, IProbe probe, string logPath)
    {
        UninstallPlan None(string why) => new("none", null, Array.Empty<string>(), null, "No removal method.", null, false, 0, why);

        // MSI: the product code is on the key (or in the uninstall string). msiexec /x with no UI, and a log whose tail is returned.
        var quiet = e.QuietUninstallString;
        var normal = e.UninstallString;
        if (e.ProductCode is not null && (e.WindowsInstaller || (normal is not null && IsMsiexec(normal, out _))) && mode != "interactive")
        {
            var args = new List<string> { "/x", e.ProductCode, "/qn", "/norestart", "/L*v", logPath };
            if (mode == "custom" && customArgs is not null) args.AddRange(SoftwareInstall.SplitArgs(customArgs));
            return new UninstallPlan("msi", "msiexec.exe", args, null, $"msiexec /x {e.ProductCode} (silent, logged)", logPath, false, 0, null);
        }

        var source = mode == "auto" ? (quiet ?? normal) : normal ?? quiet;
        if (source is null) return None("This program did not register an uninstall command.");

        // An msiexec string with no usable product code is not run: its switches are not ours to rewrite.
        if (IsMsiexec(source, out _) && e.ProductCode is null)
            return None("The uninstall string runs msiexec but names no product code, so it cannot be turned into a safe silent removal.");

        if (!TrySplit(source, probe.ExpandEnvironment, out var file, out var rawArgs))
            return None("The registered uninstall command could not be understood (no program path found).");
        var baseName = BaseName(file);
        if (!baseName.EndsWith(".exe", StringComparison.OrdinalIgnoreCase))
            return None($"The uninstall command runs {baseName}, which is not a program file. Scripts and installer packages are not run from here.");
        if (!IsAbsolute(file) && !baseName.Equals("msiexec.exe", StringComparison.OrdinalIgnoreCase))
            return None("The uninstall command does not give a full path to its program, so it is not run.");
        if (Regex.IsMatch(baseName, @"^(cmd|powershell|pwsh|wscript|cscript|mshta|rundll32|regsvr32|explorer)\.exe$", RegexOptions.IgnoreCase))
            return None($"The uninstall command runs {baseName}, which is a shell or launcher, not an uninstaller. It is not run from here.");

        if (mode == "interactive")
            return new UninstallPlan("interactive", file, Array.Empty<string>(), rawArgs, $"{baseName} as registered (the user sees it)", null, true, 0, null);

        if (mode == "custom")
        {
            var extra = customArgs ?? "";
            var raw = (rawArgs + " " + extra).Trim();
            return new UninstallPlan("custom", file, Array.Empty<string>(), raw, $"{baseName} with the registered arguments plus the switches you gave", null, false, 30, null);
        }

        // auto: the program's own quiet string, run exactly as registered.
        if (quiet is not null)
            return new UninstallPlan("quiet", file, Array.Empty<string>(), rawArgs, $"{baseName} (the program's own QuietUninstallString)", null, false, 30, null);

        // Only the plain UninstallString is left: use a known silent switch if the installer family is certain.
        var family = DetectFamily(probe.ReadHead(file, FamilyProbeBytes));
        if (family == "inno")
        {
            if (HasSilent(rawArgs)) return new UninstallPlan("known", file, Array.Empty<string>(), rawArgs, "Inno Setup uninstaller (already silent as registered)", null, false, 30, null);
            var raw = (rawArgs + " /VERYSILENT /SUPPRESSMSGBOXES /NORESTART").Trim();
            return new UninstallPlan("known", file, Array.Empty<string>(), raw, "Inno Setup uninstaller: /VERYSILENT /SUPPRESSMSGBOXES /NORESTART", null, false, 30, null);
        }
        if (family == "nsis")
        {
            // An NSIS uninstaller copies itself to a temp folder and the first process exits early, so the registry is watched for longer.
            var raw = HasSilent(rawArgs) ? rawArgs : (rawArgs + " /S").Trim();
            return new UninstallPlan("known", file, Array.Empty<string>(), raw, "NSIS uninstaller: /S", null, false, 180, null);
        }
        return None($"{baseName} registered no silent uninstall (no QuietUninstallString, not an MSI product, and it is not recognised as Inno Setup or NSIS). "
            + "Give custom switches if you know them, or run it interactively for a person who is signed in on the device.");
    }

    /// <summary>What the inventory reports about removal, without reading any file: fixed facts only.</summary>
    public static UninstallInfo InfoFor(RegUninstallEntry e)
    {
        var info = new UninstallInfo { HasUninstallString = e.UninstallString is not null || e.QuietUninstallString is not null };
        var refusal = RefusalFor(e);
        info.Security = IsSecuritySoftware(e);
        if (refusal is not null) { info.Silent = "refused"; info.Refused = refusal; return info; }
        info.Msi = e.ProductCode is not null && (e.WindowsInstaller || (e.UninstallString is not null && IsMsiexec(e.UninstallString, out _)));
        info.Silent = info.Msi ? "msi" : e.QuietUninstallString is not null ? "quiet" : "none"; // "known" is decided on the device from the file
        return info;
    }

    // ── Technician switches ────────────────────────────────────────────────

    /// <summary>Custom switches: short, one line, and none of the characters a shell, a redirect or a variable would use. They are not run through a shell anyway.</summary>
    public static bool TryCleanCustomArgs(string? raw, out string? cleaned, out string error)
    {
        cleaned = null; error = "";
        if (string.IsNullOrWhiteSpace(raw)) return true;
        var s = raw.Trim();
        if (s.Length > 200) { error = "customArgs is longer than 200 characters."; return false; }
        if (s.Any(char.IsControl)) { error = "customArgs has control characters."; return false; }
        if (s.IndexOfAny(new[] { '&', '|', ';', '<', '>', '^', '%', '`', '$', '!', '\n', '\r' }) >= 0) { error = "customArgs may not contain & | ; < > ^ % ` $ or !."; return false; }
        if (!Regex.IsMatch(s, @"^[A-Za-z0-9 /\-_=.:,""'\\()+@#*{}\[\]]+$")) { error = "customArgs has characters that are not allowed in a switch."; return false; }
        cleaned = s;
        return true;
    }

    // ── Log tail ───────────────────────────────────────────────────────────

    /// <summary>The last <paramref name="maxBytes"/> of a log, decoded. Windows Installer logs are UTF-16 (with or without a byte order mark); others are text.</summary>
    public static string DecodeLogTail(byte[] bytes, int maxChars = MaxLogTailBytes)
    {
        if (bytes.Length == 0) return "";
        string text;
        var utf16 = (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) || (bytes.Length >= 8 && bytes.Skip(1).Take(8).Count(b => b == 0) >= 3 && bytes[1] == 0);
        if (utf16)
        {
            var start = (bytes.Length >= 2 && bytes[0] == 0xFF && bytes[1] == 0xFE) ? 2 : 0;
            text = Encoding.Unicode.GetString(bytes, start, (bytes.Length - start) & ~1);
        }
        else text = Encoding.UTF8.GetString(bytes);
        text = new string(text.Where(c => !char.IsControl(c) || c is '\n' or '\r' or '\t').ToArray());
        return text.Length <= maxChars ? text : "[...]\n" + text[^maxChars..];
    }
}

/// <summary>A software_install task with method "registry": checked strictly before anything runs.</summary>
public sealed class RegistryUninstallRequest
{
    public string RegId { get; private set; } = "";
    public string Name { get; private set; } = "";
    /// <summary>"auto", "custom" or "interactive".</summary>
    public string Mode { get; private set; } = "auto";
    public string? CustomArgs { get; private set; }
    public bool ConfirmSecurity { get; private set; }
    public TimeSpan Timeout { get; private set; } = RegistryUninstall.DefaultTimeout;

    public static bool TryParse(Func<string, string?> read, out RegistryUninstallRequest request, out string error)
    {
        request = new RegistryUninstallRequest();
        error = "";
        string? Get(string k) { var v = read(k); return string.IsNullOrWhiteSpace(v) ? null : v.Trim(); }
        var id = Get("regId")?.ToLowerInvariant();
        if (!RegistryUninstall.IsValidId(id)) { error = "regId is missing or not a valid inventory id."; return false; }
        var mode = Get("mode")?.ToLowerInvariant() ?? "auto";
        if (mode is not ("auto" or "custom" or "interactive")) { error = "mode must be auto, custom or interactive."; return false; }
        if (!RegistryUninstall.TryCleanCustomArgs(Get("customArgs"), out var custom, out error)) return false;
        if (mode == "custom" && custom is null) { error = "mode custom needs customArgs."; return false; }
        if (mode != "custom" && custom is not null) { error = "customArgs is only used with mode custom."; return false; }
        var name = Get("name");
        request.RegId = id!;
        request.Mode = mode;
        request.CustomArgs = custom;
        request.ConfirmSecurity = string.Equals(Get("confirmSecurity"), "true", StringComparison.OrdinalIgnoreCase);
        request.Name = name is null ? "the program" : (name.Length > 200 ? name[..200] : name);
        var minutes = Get("timeoutMinutes");
        if (minutes is not null)
        {
            if (!int.TryParse(minutes, out var m) || m < 1 || m > 60) { error = "timeoutMinutes must be 1 to 60."; return false; }
            request.Timeout = TimeSpan.FromMinutes(m);
        }
        return true;
    }
}

/// <summary>Everything the registry uninstall does to the machine. Tests replace it with a fake registry and fake processes.</summary>
public interface IRegistryUninstallHost : RegistryUninstall.IProbe
{
    /// <summary>
    /// The Uninstall keys the agent can see right now. With no <paramref name="focus"/>: HKLM (both views) and every user hive. With one: only where that
    /// entry lives (HKLM, or that one user's hive), which is cheap enough to repeat while waiting for an uninstaller.
    /// </summary>
    Task<IReadOnlyList<RegUninstallEntry>> ScanAsync(RegUninstallEntry? focus, CancellationToken ct);
    string NewLogPath();
    string? ReadLogTail(string path);
    void DeleteLog(string path);
    /// <summary>Runs a program as the agent's account (SYSTEM) without a window.</summary>
    Task<ProcessOutcome> RunAsSystemAsync(string file, string arguments, TimeSpan timeout, CancellationToken ct);
    /// <summary>True when the account has a session that can run things right now.</summary>
    Task<bool> IsUserSignedInAsync(string account, CancellationToken ct);
    /// <summary>Runs a program hidden in a signed-in user's session and waits for it.</summary>
    Task<ProcessOutcome> RunInUserSessionAsync(string account, string file, string arguments, TimeSpan timeout, CancellationToken ct);
    /// <summary>Starts a program visibly on a signed-in user's desktop (the given account's, or any signed-in user's when null). Does not wait. Null on success, otherwise why not.</summary>
    Task<string?> LaunchVisibleAsync(string? account, string file, string arguments, CancellationToken ct);
    Task DelayAsync(TimeSpan delay, CancellationToken ct);
}

public static class RegistryUninstallRunner
{
    public static readonly TimeSpan SettleStep = TimeSpan.FromSeconds(3);
    public const int MinVerifyAttempts = 3;

    public static async Task<SoftwareInstallResult> RunAsync(RegistryUninstallRequest req, IRegistryUninstallHost host, CancellationToken ct)
    {
        var stdout = new StringBuilder();
        var stderr = new StringBuilder();
        string? logPath = null;
        SoftwareInstallResult Done(bool ok, int? code, string message, bool verified = false) =>
            new(ok, "registry", "uninstall", code, message, SoftwareInstall.Truncate(stdout.ToString()), SoftwareInstall.Truncate(stderr.ToString()), verified);

        try
        {
            IReadOnlyList<RegUninstallEntry> all;
            try { all = await host.ScanAsync(null, ct); }
            catch (OperationCanceledException) { throw; }
            catch (Exception ex) { return Done(false, null, $"The device's installed-program list could not be read: {ex.Message}"); }

            var entry = all.FirstOrDefault(x => x.Id == req.RegId);
            if (entry is null)
                return Done(false, null, "That program is not in this device's own registry any more (it may already be removed, or the inventory is out of date). Nothing was run.");

            var refusal = RegistryUninstall.RefusalFor(entry);
            if (refusal is not null) return Done(false, null, refusal);
            if (RegistryUninstall.IsSecuritySoftware(entry) && !req.ConfirmSecurity)
                return Done(false, null, $"{entry.DisplayName} looks like security software. Removing it leaves the device less protected, so it needs an explicit confirmation. Nothing was run.");

            logPath = host.NewLogPath();
            var plan = RegistryUninstall.Plan(entry, req.Mode, req.CustomArgs, host, logPath);
            if (!plan.Runnable) return Done(false, null, plan.Why ?? "No removal method is available.");

            if (entry.Scope == "user" && string.IsNullOrEmpty(entry.User))
                return Done(false, null, "This is a per-user program but the owner could not be determined, so it is not run.");
            if (plan.Interactive)
            {
                var why = await host.LaunchVisibleAsync(entry.Scope == "user" ? entry.User : null, plan.File!, plan.ArgumentString, ct);
                if (why is not null) return Done(false, null, why);
                stdout.AppendLine($"Started {plan.Description} on the signed-in user's desktop; waiting for it to be completed.");
                var gone = await WaitForGoneAsync(host, entry, req.Timeout, ct);
                return gone.Present == false
                    ? Done(true, null, $"{entry.DisplayName} was removed by the person at the device and the registry entry is gone.", true)
                    : Done(false, null, $"The uninstaller was shown to the signed-in user but {entry.DisplayName} was still installed after {(int)req.Timeout.TotalMinutes} minutes (they may have cancelled it or not seen it).");
            }

            ProcessOutcome o;
            if (entry.Scope == "user")
            {
                if (!await host.IsUserSignedInAsync(entry.User!, ct))
                    return Done(false, null, $"{entry.User} is not signed in on this device right now. A program installed for one user is removed inside that user's session, so it cannot run until they sign in.");
                o = await host.RunInUserSessionAsync(entry.User!, plan.File!, plan.ArgumentString, req.Timeout, ct);
            }
            else o = await host.RunAsSystemAsync(plan.File!, plan.ArgumentString, req.Timeout, ct);

            stdout.Append(o.Stdout); stderr.Append(o.Stderr);
            if (plan.LogPath is not null)
            {
                var tail = host.ReadLogTail(plan.LogPath);
                if (!string.IsNullOrEmpty(tail)) stdout.AppendLine().AppendLine("--- msiexec log (end) ---").Append(tail);
            }
            if (o.NotFound) return Done(false, null, $"The uninstaller program ({RegistryUninstall.BaseName(plan.File!)}) was not found on this device.");
            if (o.TimedOut) return Done(false, null, $"The uninstaller for {entry.DisplayName} did not finish within {(int)req.Timeout.TotalMinutes} minutes and was stopped. {plan.Description}.");
            if (o.ExitCode is not int code) return Done(false, null, $"The uninstaller for {entry.DisplayName} did not return an exit code.");

            var ok = SoftwareInstall.IsSuccess(code, out var reboot);
            var probe = await WaitForGoneAsync(host, entry, TimeSpan.FromSeconds(Math.Max(plan.SettleSeconds, 0)), ct);
            var restart = reboot ? " A restart is needed to finish." : "";

            if (probe.Present == false)
                return ok
                    ? Done(true, code, $"Uninstalled {entry.DisplayName} ({plan.Description}) and confirmed its registry entry is gone.{restart}", true)
                    : Done(true, code, $"The uninstaller exited with code {code}, but {entry.DisplayName}'s registry entry is gone, so it is treated as removed. See the output.{restart}", true);
            if (probe.Present is null)
                return Done(false, code, $"The uninstaller exited with code {code}, but the registry could not be read afterwards, so the removal of {entry.DisplayName} could not be confirmed.");
            if (ok && reboot)
                return Done(false, code, $"The uninstaller of {entry.DisplayName} finished and asked for a restart; the entry is still listed until the device restarts. Restart it and check again.", false);
            return ok
                ? Done(false, code, $"The uninstaller exited with code {code} (success), but {entry.DisplayName} is still listed as installed afterwards. It did not remove it.")
                : Done(false, code, $"The uninstaller of {entry.DisplayName} failed (exit code {code}), and the program is still installed.");
        }
        catch (OperationCanceledException) when (ct.IsCancellationRequested)
        {
            return Done(false, null, "The uninstall was cancelled.");
        }
        catch (Exception ex)
        {
            stderr.AppendLine(ex.Message);
            return Done(false, null, $"The uninstall failed: {ex.Message}");
        }
        finally
        {
            if (logPath is not null) { try { host.DeleteLog(logPath); } catch { /* best effort */ } }
        }
    }

    /// <summary>Whether the entry is still listed. Looks at least <see cref="MinVerifyAttempts"/> times, a few seconds apart, and keeps looking until <paramref name="window"/> has passed or it is gone.</summary>
    public sealed record Presence(bool? Present);

    public static async Task<Presence> WaitForGoneAsync(IRegistryUninstallHost host, RegUninstallEntry entry, TimeSpan window, CancellationToken ct)
    {
        var waited = TimeSpan.Zero;
        var attempt = 0;
        while (true)
        {
            if (attempt > 0)
            {
                var step = window >= TimeSpan.FromMinutes(1) ? TimeSpan.FromSeconds(5) : SettleStep;
                await host.DelayAsync(step, ct);
                waited += step;
            }
            attempt++;
            IReadOnlyList<RegUninstallEntry> now;
            try { now = await host.ScanAsync(entry, ct); }
            catch (OperationCanceledException) { throw; }
            catch { return new Presence(null); }
            if (!now.Any(x => x.Id == entry.Id)) return new Presence(false);
            if (attempt >= MinVerifyAttempts && waited >= window) return new Presence(true);
        }
    }
}
