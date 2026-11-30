using System.Text;
using AdgRmm.Agent.Shared;

/// <summary>
/// Tests for removing a program by its own registry entry. A fake registry and fake processes stand in for the machine, so nothing is
/// uninstalled. The one test that uses the real registry only touches a throwaway key under HKCU and is skipped on other systems.
/// </summary>
static class RegistryUninstallTests
{
    const string Code = "{AC76BA86-7AD7-1033-7B44-AC0F074E4100}";

    static RegRaw Raw(string key, Dictionary<string, object?> v, string scope = "machine", string? user = null, string view = "64") =>
        new(scope, user, view, key, v);

    static Dictionary<string, object?> Vals(string name, string? uninstall = null, string? quiet = null, object? msi = null, object? sysComp = null, object? noRemove = null, string? publisher = null, string? parent = null) =>
        new(StringComparer.OrdinalIgnoreCase)
        {
            ["DisplayName"] = name, ["UninstallString"] = uninstall, ["QuietUninstallString"] = quiet, ["WindowsInstaller"] = msi,
            ["SystemComponent"] = sysComp, ["NoRemove"] = noRemove, ["Publisher"] = publisher, ["ParentKeyName"] = parent,
        };

    sealed class Probe : RegistryUninstall.IProbe
    {
        public Dictionary<string, byte[]> Files = new(StringComparer.OrdinalIgnoreCase);
        public string ExpandEnvironment(string t) => t.Replace("%ProgramFiles%", @"C:\Program Files").Replace("%LOCALAPPDATA%", @"C:\Users\x\AppData\Local");
        public byte[]? ReadHead(string path, int max) => Files.TryGetValue(path, out var b) ? b : null;
    }

    static byte[] Exe(string marker)
    {
        var b = new byte[4096];
        b[0] = (byte)'M'; b[1] = (byte)'Z';
        Encoding.ASCII.GetBytes(marker).CopyTo(b, 2000);
        return b;
    }

    sealed class FakeHost : IRegistryUninstallHost
    {
        public List<RegUninstallEntry> Registry = new();
        public Func<string, string, ProcessOutcome>? OnRun;
        public Action<FakeHost>? AfterRun;
        public int? Exit = 0;
        public bool TimedOut;
        public bool ScanThrows;
        public int ScanThrowsAfter = int.MaxValue;
        public bool UserSignedIn = true;
        public string? LaunchProblem;
        public string? LogTail;
        public List<(string Kind, string File, string Args)> Runs = new();
        public int Delays, Scans;
        public Probe P = new();
        public string ExpandEnvironment(string t) => P.ExpandEnvironment(t);
        public byte[]? ReadHead(string path, int max) => P.ReadHead(path, max);
        public Task<IReadOnlyList<RegUninstallEntry>> ScanAsync(RegUninstallEntry? focus, CancellationToken ct)
        {
            Scans++;
            if (ScanThrows && Scans > ScanThrowsAfter) throw new IOException("registry unreadable");
            return Task.FromResult<IReadOnlyList<RegUninstallEntry>>(Registry.ToList());
        }
        public string NewLogPath() => @"C:\ProgramData\AdgRmm\uninstall-logs\msi-test.log";
        public string? ReadLogTail(string path) => LogTail;
        public void DeleteLog(string path) { }
        ProcessOutcome Run(string kind, string file, string args)
        {
            Runs.Add((kind, file, args));
            var o = OnRun?.Invoke(file, args) ?? new ProcessOutcome(TimedOut ? null : Exit, "uninstaller output", "", TimedOut);
            AfterRun?.Invoke(this);
            return o;
        }
        public Task<ProcessOutcome> RunAsSystemAsync(string file, string arguments, TimeSpan timeout, CancellationToken ct) => Task.FromResult(Run("system", file, arguments));
        public Task<bool> IsUserSignedInAsync(string account, CancellationToken ct) => Task.FromResult(UserSignedIn);
        public Task<ProcessOutcome> RunInUserSessionAsync(string account, string file, string arguments, TimeSpan timeout, CancellationToken ct) => Task.FromResult(Run("user:" + account, file, arguments));
        public Task<string?> LaunchVisibleAsync(string? account, string file, string arguments, CancellationToken ct)
        {
            if (LaunchProblem is null) { Runs.Add(("visible:" + account, file, arguments)); AfterRun?.Invoke(this); }
            return Task.FromResult(LaunchProblem);
        }
        public Task DelayAsync(TimeSpan delay, CancellationToken ct) { Delays++; return Task.CompletedTask; }
        public void RemoveEntry(string id) => Registry.RemoveAll(e => e.Id == id);
    }

    static RegUninstallEntry Entry(RegRaw raw) => RegistryUninstall.FromRaw(raw)!;

    static RegistryUninstallRequest Req(string id, string mode = "auto", string? custom = null, bool confirm = false)
    {
        var d = new Dictionary<string, string?> { ["regId"] = id, ["name"] = "X", ["mode"] = mode, ["customArgs"] = custom, ["confirmSecurity"] = confirm ? "true" : null };
        Check.Ok(RegistryUninstallRequest.TryParse(k => d.GetValueOrDefault(k), out var r, out var err), err);
        return r;
    }

    // Keeps the helper above honest without passing the Check callback everywhere.
    static class Check { public static void Ok(bool ok, string msg) { if (!ok) throw new InvalidOperationException("test setup: " + msg); } }

    public static async Task Run(Action<string, bool> Check)
    {
        // ── Parsing the registry ────────────────────────────────────────
        var msi = Entry(Raw(Code, Vals("Adobe Acrobat", $"MsiExec.exe /I{Code}")));
        Check("regun: an MSI key gets its product code from the key name", msi.ProductCode == Code && msi.WindowsInstaller);
        var msi2 = Entry(Raw("Some-Key", Vals("Thing", $"\"C:\\Windows\\System32\\msiexec.exe\" /X{Code}")));
        Check("regun: the product code is also found in an msiexec uninstall string", msi2.ProductCode == Code && msi2.WindowsInstaller);
        var exe = Entry(Raw("7-Zip", Vals("7-Zip 23.01", "\"C:\\Program Files\\7-Zip\\Uninstall.exe\"", publisher: "Igor Pavlov")));
        Check("regun: an exe entry has no product code and no quiet string", exe.ProductCode is null && exe.QuietUninstallString is null && !exe.WindowsInstaller && exe.Publisher == "Igor Pavlov");
        Check("regun: no DisplayName is not a program", RegistryUninstall.FromRaw(Raw("K", Vals("   "))) is null && RegistryUninstall.FromRaw(Raw("K", new Dictionary<string, object?>())) is null);
        var malformed = Entry(Raw("K", new Dictionary<string, object?> { ["DisplayName"] = 12345, ["UninstallString"] = new byte[] { 1, 2, 3 }, ["SystemComponent"] = "1", ["NoRemove"] = 1u, ["Publisher"] = null }));
        Check("regun: malformed values do not throw (a number name, binary string, flags as text)", malformed.DisplayName == "12345" && malformed.UninstallString is null && malformed.SystemComponent && malformed.NoRemove);
        var ctl = Entry(Raw("K", Vals("Bad\u0000Name\r\nHere", "C:\\x\\u.exe")));
        Check("regun: control characters are stripped from names", !ctl.DisplayName.Any(char.IsControl));
        Check("regun: a very long value is cut", Entry(Raw("K", Vals(new string('n', 900), new string('u', 5000)))).DisplayName.Length == 256);
        Check("regun: an over-long key name is refused", RegistryUninstall.FromRaw(Raw(new string('k', 300), Vals("X"))) is null);

        var idA = RegistryUninstall.MakeId("machine", null, "64", "Foo");
        Check("regun: the id is stable and case-insensitive on the key", idA == RegistryUninstall.MakeId("machine", null, "64", "FOO") && RegistryUninstall.IsValidId(idA));
        Check("regun: another view, scope or user gets another id", idA != RegistryUninstall.MakeId("machine", null, "32", "Foo") && idA != RegistryUninstall.MakeId("user", "PC\\a", "user", "Foo")
            && RegistryUninstall.MakeId("user", "PC\\a", "user", "Foo") != RegistryUninstall.MakeId("user", "PC\\b", "user", "Foo"));
        var perUser = Entry(Raw("Teams", Vals("Teams Machine-Wide", "C:\\x\\t.exe"), scope: "user", user: "PC\\alice", view: "user"));
        Check("regun: a per-user entry remembers its owner", perUser.Scope == "user" && perUser.User == "PC\\alice");
        var both = RegistryUninstall.FromRaws(new[] { Raw("A", Vals("A")), Raw("A", Vals("A"), view: "32"), Raw("A", Vals("A")) });
        Check("regun: the 64 and 32 bit copies are both kept, an exact repeat is not", both.Count == 2);

        // ── Splitting an uninstall string ───────────────────────────────
        string F(string s, out string a) { RegistryUninstall.TrySplit(s, new Probe().ExpandEnvironment, out var f, out a); return f; }
        Check("regun: a quoted path with arguments", F("\"C:\\Program Files\\X Y\\unins000.exe\" /SILENT /DIR=\"C:\\a b\"", out var a1) == "C:\\Program Files\\X Y\\unins000.exe" && a1 == "/SILENT /DIR=\"C:\\a b\"");
        Check("regun: an unquoted path with spaces stops at .exe", F("C:\\Program Files\\X\\unins000.exe /S", out var a2) == "C:\\Program Files\\X\\unins000.exe" && a2 == "/S");
        Check("regun: environment variables are expanded in the path", F("\"%ProgramFiles%\\X\\u.exe\" -x", out _) == "C:\\Program Files\\X\\u.exe");
        Check("regun: text with no program is not split", !RegistryUninstall.TrySplit("just words", s => s, out _, out _) && !RegistryUninstall.TrySplit("\"unterminated.exe /x", s => s, out _, out _) && !RegistryUninstall.TrySplit("", s => s, out _, out _));
        Check("regun: control characters stop a split", !RegistryUninstall.TrySplit("C:\\a.exe /x\r\nC:\\b.exe", s => s, out _, out _));

        // ── Plans ───────────────────────────────────────────────────────
        var probe = new Probe();
        var plan = RegistryUninstall.Plan(msi, "auto", null, probe, @"C:\log.log");
        Check("regun: MSI is msiexec /x with the product code, no UI, and a log", plan.Kind == "msi" && plan.File == "msiexec.exe" && plan.ArgumentString == $"/x {Code} /qn /norestart /L*v C:\\log.log" && plan.LogPath == @"C:\log.log");
        Check("regun: MSI is never turned into /i", !plan.ArgumentString.Contains("/i", StringComparison.Ordinal));
        var quietEntry = Entry(Raw("App", Vals("App", "\"C:\\a\\unins000.exe\"", "\"C:\\a\\unins000.exe\" /VERYSILENT /NORESTART")));
        plan = RegistryUninstall.Plan(quietEntry, "auto", null, probe, "l");
        Check("regun: the QuietUninstallString is preferred and run as registered", plan.Kind == "quiet" && plan.File == "C:\\a\\unins000.exe" && plan.ArgumentString == "/VERYSILENT /NORESTART");
        var noQuiet = Entry(Raw("App", Vals("App", "\"C:\\Program Files\\App\\setup.exe\" -uninstall")));
        plan = RegistryUninstall.Plan(noQuiet, "auto", null, probe, "l");
        Check("regun: no quiet string and an unknown installer: no silent method, and it says so", plan.Kind == "none" && plan.Why!.Contains("no silent uninstall") && plan.Why.Contains("interactively"));
        probe.Files["C:\\Program Files\\App\\unins000.exe"] = Exe("Inno Setup Setup Data (6.2.2)");
        var inno = Entry(Raw("App_is1", Vals("App", "\"C:\\Program Files\\App\\unins000.exe\"")));
        plan = RegistryUninstall.Plan(inno, "auto", null, probe, "l");
        Check("regun: a confirmed Inno Setup uninstaller gets its known silent switches", plan.Kind == "known" && plan.ArgumentString == "/VERYSILENT /SUPPRESSMSGBOXES /NORESTART");
        var innoNamedOnly = Entry(Raw("App2", Vals("App2", "\"C:\\Program Files\\App2\\unins000.exe\"")));
        Check("regun: a file only NAMED unins000.exe is not assumed to be Inno", RegistryUninstall.Plan(innoNamedOnly, "auto", null, probe, "l").Kind == "none");
        probe.Files["C:\\Program Files\\Nsis\\uninst.exe"] = Exe("Nullsoft Install System v3.08");
        plan = RegistryUninstall.Plan(Entry(Raw("Nsis", Vals("Nsis", "C:\\Program Files\\Nsis\\uninst.exe"))), "auto", null, probe, "l");
        Check("regun: a confirmed NSIS uninstaller gets /S and a longer wait", plan.Kind == "known" && plan.ArgumentString == "/S" && plan.SettleSeconds >= 120);
        Check("regun: an MZ file with no marker is not recognised", RegistryUninstall.DetectFamily(Exe("hello")) is null && RegistryUninstall.DetectFamily(new byte[10]) is null && RegistryUninstall.DetectFamily(null) is null);
        plan = RegistryUninstall.Plan(noQuiet, "interactive", null, probe, "l");
        Check("regun: interactive runs the registered command as it is, for a person", plan.Kind == "interactive" && plan.Interactive && plan.ArgumentString == "-uninstall");
        plan = RegistryUninstall.Plan(noQuiet, "custom", "/quiet /norestart", probe, "l");
        Check("regun: custom switches are added to the registered arguments", plan.Kind == "custom" && plan.ArgumentString == "-uninstall /quiet /norestart");
        plan = RegistryUninstall.Plan(msi, "custom", "REBOOT=ReallySuppress", probe, "l");
        Check("regun: custom switches on an MSI come after the fixed ones", plan.Kind == "msi" && plan.ArgumentString.EndsWith("REBOOT=ReallySuppress"));
        Check("regun: no uninstall command at all is clear", RegistryUninstall.Plan(Entry(Raw("N", Vals("N"))), "auto", null, probe, "l").Why!.Contains("did not register"));
        foreach (var bad in new[] { "cmd.exe /c del C:\\x", "powershell.exe -File x.ps1", "rundll32.exe dfshim.dll,ShOpenVerbApplication", "\"C:\\a\\run.exe\" & calc" })
        {
            var e = Entry(Raw("B", Vals("B", bad)));
            var p = RegistryUninstall.Plan(e, "auto", null, probe, "l");
            Check($"regun: '{bad}' is never run as a silent removal", p.Kind == "none" || (p.File == "C:\\a\\run.exe" && !p.File!.Contains('&')));
        }
        Check("regun: a relative program path is refused", RegistryUninstall.Plan(Entry(Raw("R", Vals("R", "uninstall.exe /S"))), "auto", null, probe, "l").Kind == "none");
        Check("regun: an msiexec string without a product code is refused", RegistryUninstall.Plan(Entry(Raw("M", Vals("M", "msiexec.exe /x something.msi"))), "auto", null, probe, "l").Kind == "none");
        Check("regun: a script uninstaller is refused", RegistryUninstall.Plan(Entry(Raw("S", Vals("S", "C:\\a\\remove.bat"))), "auto", null, probe, "l").Kind == "none");

        // ── No command injection ────────────────────────────────────────
        foreach (var name in new[] { "Evil\" & calc.exe & \"", "A | B; C", "x`whoami`", "$(calc)", "..\\..\\x \"/S\"", "name' --force" })
        {
            var e = Entry(Raw(Code, Vals(name, $"MsiExec.exe /I{Code}")));
            var p = RegistryUninstall.Plan(e, "auto", null, probe, @"C:\l.log");
            Check($"regun: the display name never reaches the command ({name.Length} chars)", p.Kind == "msi" && !p.CommandLine.Contains("calc", StringComparison.OrdinalIgnoreCase) && p.CommandLine == $"msiexec.exe /x {Code} /qn /norestart /L*v C:\\l.log");
        }
        foreach (var weird in new[] { "/S & calc", "/S | more", "/S; calc", "/S > out.txt", "/S ^& x", "%COMSPEC%", "$(x)", "/S`x", "bad\nline", new string('a', 300), "/x !y" })
            Check($"regun: custom switches '{(weird.Length > 20 ? "long" : weird.Replace("\n", "\\n"))}' are rejected", !RegistryUninstall.TryCleanCustomArgs(weird, out _, out _));
        Check("regun: ordinary switches pass", RegistryUninstall.TryCleanCustomArgs("/quiet /norestart REBOOT=ReallySuppress /dir=\"C:\\a b\"", out var okArgs, out _) && okArgs!.StartsWith("/quiet"));
        bool P(Dictionary<string, string?> d, out string err) => SoftwareInstallRequest.TryParse(k => d.GetValueOrDefault(k), out _, out err);
        Check("regun: a task with a bad id is refused", !P(new() { ["action"] = "uninstall", ["method"] = "registry", ["regId"] = "..\\..\\x; calc" }, out _) && !P(new() { ["action"] = "uninstall", ["method"] = "registry", ["regId"] = "ABC" }, out _) && !P(new() { ["action"] = "uninstall", ["method"] = "registry" }, out _));
        Check("regun: a task with a good id and mode passes", P(new() { ["action"] = "uninstall", ["method"] = "registry", ["regId"] = idA }, out _));
        Check("regun: a registry install is refused", !P(new() { ["action"] = "install", ["method"] = "registry", ["regId"] = idA }, out _));
        Check("regun: custom mode needs switches and other modes refuse them", !P(new() { ["action"] = "uninstall", ["method"] = "registry", ["regId"] = idA, ["mode"] = "custom" }, out _) && !P(new() { ["action"] = "uninstall", ["method"] = "registry", ["regId"] = idA, ["mode"] = "auto", ["customArgs"] = "/S" }, out _));
        Check("regun: an unknown mode and a bad timeout are refused", !P(new() { ["action"] = "uninstall", ["method"] = "registry", ["regId"] = idA, ["mode"] = "force" }, out _) && !P(new() { ["action"] = "uninstall", ["method"] = "registry", ["regId"] = idA, ["timeoutMinutes"] = "999" }, out _));

        // ── Guards ──────────────────────────────────────────────────────
        Check("regun: the ADG agent itself is refused", RegistryUninstall.RefusalFor(Entry(Raw("{1}", Vals("ADG RMM Agent", "x.exe")))) is not null && RegistryUninstall.RefusalFor(Entry(Raw("AdgRmm", Vals("Something", "x.exe")))) is not null);
        Check("regun: a name that merely contains letters of it is not refused", RegistryUninstall.RefusalFor(Entry(Raw("{2}", Vals("Madgrmmx Tool", "x.exe")))) is null);
        Check("regun: a system component is refused", RegistryUninstall.RefusalFor(Entry(Raw("K", Vals("Hidden thing", "x.exe", sysComp: 1)))) is not null);
        Check("regun: NoRemove is refused", RegistryUninstall.RefusalFor(Entry(Raw("K", Vals("Locked", "x.exe", noRemove: 1)))) is not null);
        Check("regun: updates are refused", RegistryUninstall.RefusalFor(Entry(Raw("K", Vals("Update for Windows (KB5012345)", "x.exe")))) is not null && RegistryUninstall.RefusalFor(Entry(Raw("K", Vals("Patch", "x.exe", parent: "Office")))) is not null);
        Check("regun: security software is flagged for confirmation", RegistryUninstall.IsSecuritySoftware(Entry(Raw("K", Vals("CrowdStrike Windows Sensor", "x.exe")))) && RegistryUninstall.IsSecuritySoftware(Entry(Raw("K", Vals("Sophos Endpoint Agent", "x.exe", publisher: "Sophos Limited")))));
        Check("regun: an ordinary program is not flagged", !RegistryUninstall.IsSecuritySoftware(Entry(Raw("K", Vals("7-Zip", "x.exe", publisher: "Igor Pavlov")))));
        var info = RegistryUninstall.InfoFor(msi);
        Check("regun: inventory facts for an MSI item", info.Msi && info.Silent == "msi" && info.Refused is null);
        Check("regun: inventory facts say refused for the agent", RegistryUninstall.InfoFor(Entry(Raw("K", Vals("ADG RMM Agent", "x.exe")))).Silent == "refused");
        Check("regun: inventory facts for a quiet string and for none", RegistryUninstall.InfoFor(quietEntry).Silent == "quiet" && RegistryUninstall.InfoFor(noQuiet).Silent == "none");

        // ── Running it, against a fake machine ──────────────────────────
        var target = Entry(Raw("App", Vals("App 1.0", "\"C:\\a\\unins000.exe\"", "\"C:\\a\\unins000.exe\" /VERYSILENT")));
        var host = new FakeHost { Registry = { target } };
        host.AfterRun = h => h.RemoveEntry(target.Id);
        var res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: success is confirmed by the registry", res.Ok && res.Verified && res.Method == "registry" && res.Action == "uninstall" && res.ExitCode == 0 && res.Message.Contains("confirmed"));
        Check("regun: it ran once, as system, with the registered command", host.Runs.Count == 1 && host.Runs[0].Kind == "system" && host.Runs[0].File == "C:\\a\\unins000.exe" && host.Runs[0].Args == "/VERYSILENT");

        host = new FakeHost { Registry = { target } };
        res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: exit 0 but the entry is still there is a failure, said plainly", !res.Ok && !res.Verified && res.Message.Contains("still listed") && host.Delays >= 2);

        host = new FakeHost { Registry = { target }, Exit = 3010 };
        host.AfterRun = h => h.RemoveEntry(target.Id);
        res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: exit 3010 is success with a restart note", res.Ok && res.ExitCode == 3010 && res.Message.Contains("restart"));
        host = new FakeHost { Registry = { target }, Exit = 1641 };
        host.AfterRun = h => h.RemoveEntry(target.Id);
        res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: exit 1641 is success with a restart note", res.Ok && res.Message.Contains("restart"));
        host = new FakeHost { Registry = { target }, Exit = 3010 };
        res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: exit 3010 with the entry still listed asks for a restart and is not claimed verified", !res.Ok && !res.Verified && res.Message.Contains("restart"));

        host = new FakeHost { Registry = { target }, Exit = 1603 };
        res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: a failing exit code with the program still there fails", !res.Ok && res.ExitCode == 1603 && res.Message.Contains("failed"));
        host = new FakeHost { Registry = { target }, Exit = 1 };
        host.AfterRun = h => h.RemoveEntry(target.Id);
        res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: a failing exit code but the entry gone is treated as removed, with the code shown", res.Ok && res.Verified && res.Message.Contains("exited with code 1"));
        host = new FakeHost { Registry = { target }, TimedOut = true };
        res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: a timeout is a failure that says so", !res.Ok && res.Message.Contains("did not finish"));
        host = new FakeHost { Registry = { target }, ScanThrows = true, ScanThrowsAfter = 1 };
        res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: an unreadable registry after the run is never reported as success", !res.Ok && !res.Verified && res.Message.Contains("could not be confirmed"));
        host = new FakeHost { Registry = { target }, ScanThrows = true, ScanThrowsAfter = 0 };
        res = await RegistryUninstallRunner.RunAsync(Req(target.Id), host, CancellationToken.None);
        Check("regun: an unreadable registry before the run runs nothing", !res.Ok && host.Runs.Count == 0);
        host = new FakeHost { Registry = { target } };
        res = await RegistryUninstallRunner.RunAsync(Req(RegistryUninstall.MakeId("machine", null, "64", "NotThere")), host, CancellationToken.None);
        Check("regun: an id not in the device's own registry runs nothing", !res.Ok && host.Runs.Count == 0 && res.Message.Contains("not in this device"));

        var agent = Entry(Raw("AdgRmm Agent", Vals("ADG RMM Agent", "\"C:\\Program Files\\AdgRmm\\unins.exe\"", "\"C:\\Program Files\\AdgRmm\\unins.exe\" /S")));
        host = new FakeHost { Registry = { agent } };
        res = await RegistryUninstallRunner.RunAsync(Req(agent.Id, "custom", "/S"), host, CancellationToken.None);
        Check("regun: the agent itself is never removed, whatever the mode", !res.Ok && host.Runs.Count == 0 && res.Message.Contains("agent itself"));
        var sys = Entry(Raw("Sys", Vals("Some Runtime", "C:\\a\\u.exe", sysComp: 1)));
        host = new FakeHost { Registry = { sys } };
        res = await RegistryUninstallRunner.RunAsync(Req(sys.Id), host, CancellationToken.None);
        Check("regun: a system component is not removed", !res.Ok && host.Runs.Count == 0);

        var av = Entry(Raw("{AV}", Vals("Sophos Endpoint Agent", "\"C:\\s\\u.exe\"", "\"C:\\s\\u.exe\" /quiet")));
        host = new FakeHost { Registry = { av } };
        res = await RegistryUninstallRunner.RunAsync(Req(av.Id), host, CancellationToken.None);
        Check("regun: security software needs the confirm flag, and without it nothing runs", !res.Ok && host.Runs.Count == 0 && res.Message.Contains("explicit confirmation"));
        host = new FakeHost { Registry = { av } };
        host.AfterRun = h => h.RemoveEntry(av.Id);
        res = await RegistryUninstallRunner.RunAsync(Req(av.Id, confirm: true), host, CancellationToken.None);
        Check("regun: security software with the confirm flag is removed", res.Ok && host.Runs.Count == 1);

        host = new FakeHost { Registry = { noQuiet } };
        res = await RegistryUninstallRunner.RunAsync(Req(noQuiet.Id), host, CancellationToken.None);
        Check("regun: no known silent method runs nothing and tells the tech what they can do", !res.Ok && host.Runs.Count == 0 && res.Message.Contains("custom switches"));
        host = new FakeHost { Registry = { noQuiet } };
        host.AfterRun = h => h.RemoveEntry(noQuiet.Id);
        res = await RegistryUninstallRunner.RunAsync(Req(noQuiet.Id, "custom", "/quiet"), host, CancellationToken.None);
        Check("regun: with custom switches it runs the registered command plus them", res.Ok && host.Runs[0].Args == "-uninstall /quiet");

        var msiHost = new FakeHost { Registry = { msi }, LogTail = "MSI (s) Removal completed successfully." };
        msiHost.AfterRun = h => h.RemoveEntry(msi.Id);
        res = await RegistryUninstallRunner.RunAsync(Req(msi.Id), msiHost, CancellationToken.None);
        Check("regun: an MSI removal runs msiexec /x with the code and returns the log tail", res.Ok && msiHost.Runs[0].File == "msiexec.exe" && msiHost.Runs[0].Args.StartsWith($"/x {Code} /qn /norestart") && res.Stdout.Contains("Removal completed"));

        // Per-user: only inside that user's session.
        var tUser = Entry(Raw("Teams", Vals("Teams", "\"C:\\Users\\alice\\AppData\\Local\\T\\Update.exe\" --uninstall", "\"C:\\Users\\alice\\AppData\\Local\\T\\Update.exe\" --uninstall -s"), scope: "user", user: "PC\\alice", view: "user"));
        host = new FakeHost { Registry = { tUser }, UserSignedIn = false };
        res = await RegistryUninstallRunner.RunAsync(Req(tUser.Id), host, CancellationToken.None);
        Check("regun: a per-user program is not run when its user is not signed in", !res.Ok && host.Runs.Count == 0 && res.Message.Contains("not signed in"));
        host = new FakeHost { Registry = { tUser }, UserSignedIn = true };
        host.AfterRun = h => h.RemoveEntry(tUser.Id);
        res = await RegistryUninstallRunner.RunAsync(Req(tUser.Id), host, CancellationToken.None);
        Check("regun: a per-user program runs in its user's session, not as system", res.Ok && host.Runs[0].Kind == "user:PC\\alice");

        // Interactive.
        host = new FakeHost { Registry = { noQuiet } };
        host.AfterRun = h => { };
        var interactiveRes = await RegistryUninstallRunner.RunAsync(Req(noQuiet.Id, "interactive"), new FakeHost { Registry = { noQuiet }, LaunchProblem = "Nobody is signed in on this device, so there is no desktop." }, CancellationToken.None);
        Check("regun: interactive with nobody signed in fails clearly and runs nothing", !interactiveRes.Ok && interactiveRes.Message.Contains("Nobody is signed in"));
        host = new FakeHost { Registry = { noQuiet } };
        host.AfterRun = h => h.RemoveEntry(noQuiet.Id);
        interactiveRes = await RegistryUninstallRunner.RunAsync(Req(noQuiet.Id, "interactive"), host, CancellationToken.None);
        Check("regun: interactive that the person completes is confirmed by the registry", interactiveRes.Ok && interactiveRes.Verified && host.Runs[0].Kind.StartsWith("visible"));
        host = new FakeHost { Registry = { noQuiet } };
        interactiveRes = await RegistryUninstallRunner.RunAsync(Req(noQuiet.Id, "interactive"), host, CancellationToken.None);
        Check("regun: interactive that nobody completes is a failure after the wait", !interactiveRes.Ok && interactiveRes.Message.Contains("still installed"));

        // NSIS: the first process exits at once; the entry goes later. The runner waits and watches.
        probe = new Probe();
        var nsis = Entry(Raw("Nsis", Vals("Nsis App", "C:\\Program Files\\Nsis\\uninst.exe")));
        host = new FakeHost { Registry = { nsis } };
        host.P.Files["C:\\Program Files\\Nsis\\uninst.exe"] = Exe("Nullsoft Install System");
        host.OnRun = (f, a) => new ProcessOutcome(0, "", "", false);
        // The entry disappears on the fourth look after the process exits.
        var nsisHost = new GoneLaterHost(host, nsis.Id, 4);
        res = await RegistryUninstallRunner.RunAsync(Req(nsis.Id), nsisHost, CancellationToken.None);
        Check("regun: a silent NSIS removal is watched until the entry goes", res.Ok && res.Verified && nsisHost.Delays >= 3);

        // ── Log tail decoding ───────────────────────────────────────────
        Check("regun: a UTF-16 log with a byte order mark is read as text", RegistryUninstall.DecodeLogTail(Encoding.Unicode.GetPreamble().Concat(Encoding.Unicode.GetBytes("Product: X -- Removal completed")).ToArray()) == "Product: X -- Removal completed");
        Check("regun: a UTF-16 log without one is read as text", RegistryUninstall.DecodeLogTail(Encoding.Unicode.GetBytes("Removal completed successfully")).Contains("Removal completed"));
        Check("regun: a UTF-8 log is read as text and a long one keeps its end", RegistryUninstall.DecodeLogTail(Encoding.UTF8.GetBytes("plain log")) == "plain log" && RegistryUninstall.DecodeLogTail(Encoding.UTF8.GetBytes(new string('a', 10000) + "THE END")).EndsWith("THE END"));
        Check("regun: an empty log is empty", RegistryUninstall.DecodeLogTail(Array.Empty<byte>()) == "");

        // ── The real registry (Windows only) ────────────────────────────
        if (!OperatingSystem.IsWindows())
        {
            Check("regun: SKIPPED the real-registry test, it needs Windows (skipped, counted as pass)", true);
            return;
        }
        var root = @"Software\AdgRmmTest_" + Guid.NewGuid().ToString("N") + @"\Uninstall";
        try
        {
            using (var k = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(root + "\\" + Code))
            {
                k!.SetValue("DisplayName", "Test MSI Product");
                k.SetValue("DisplayVersion", "1.2.3");
                k.SetValue("UninstallString", $"MsiExec.exe /I{Code}");
                k.SetValue("WindowsInstaller", 1, Microsoft.Win32.RegistryValueKind.DWord);
            }
            using (var k = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(root + "\\TestExe"))
            {
                k!.SetValue("DisplayName", "Test Exe \"& calc\"");
                k.SetValue("UninstallString", "\"C:\\Program Files\\T\\u.exe\" /x", Microsoft.Win32.RegistryValueKind.ExpandString);
                k.SetValue("QuietUninstallString", "\"C:\\Program Files\\T\\u.exe\" /x /quiet");
                k.SetValue("SystemComponent", 1, Microsoft.Win32.RegistryValueKind.DWord);
                k.SetValue("Junk", new byte[] { 1, 2 }, Microsoft.Win32.RegistryValueKind.Binary);
            }
            using (var k = Microsoft.Win32.Registry.CurrentUser.CreateSubKey(root + "\\NoName")) { k!.SetValue("Other", "x"); }
            var raws = AdgRmm.Agent.Services.RegistryUninstallReader.ReadMachine(Microsoft.Win32.RegistryHive.CurrentUser, root);
            var entries = RegistryUninstall.FromRaws(raws);
            var m = entries.FirstOrDefault(e => e.ProductCode == Code);
            var x = entries.FirstOrDefault(e => e.KeyName == "TestExe");
            Check("regun: the real registry is read, the key without a name is skipped", entries.Count >= 2 && m is not null && x is not null && !entries.Any(e => e.KeyName == "NoName"));
            Check("regun: real values are parsed (version, MSI flag, quiet string, system component flag)", m!.Version == "1.2.3" && m.WindowsInstaller && x!.QuietUninstallString!.EndsWith("/quiet") && x.SystemComponent);
            Check("regun: a real weird DisplayName stays only a name", x!.DisplayName == "Test Exe \"& calc\"" && RegistryUninstall.Plan(x, "auto", null, new Probe(), "l").CommandLine.Contains("calc") == false);
            Check("regun: the real ids are stable between reads", RegistryUninstall.FromRaws(AdgRmm.Agent.Services.RegistryUninstallReader.ReadMachine(Microsoft.Win32.RegistryHive.CurrentUser, root)).Any(e => e.Id == m.Id));
            Microsoft.Win32.Registry.CurrentUser.DeleteSubKey(root + "\\" + Code);
            var after = RegistryUninstall.FromRaws(AdgRmm.Agent.Services.RegistryUninstallReader.ReadMachine(Microsoft.Win32.RegistryHive.CurrentUser, root));
            Check("regun: after the key is deleted a rescan no longer lists it (the verify step)", !after.Any(e => e.Id == m.Id) && after.Any(e => e.KeyName == "TestExe"));
        }
        finally
        {
            try { Microsoft.Win32.Registry.CurrentUser.DeleteSubKeyTree(root.Split('\\')[0] + "\\" + root.Split('\\')[1].Split('\\')[0], false); } catch { /* best effort */ }
            try { Microsoft.Win32.Registry.CurrentUser.DeleteSubKeyTree(root[..root.LastIndexOf('\\')], false); } catch { /* best effort */ }
        }
    }

    /// <summary>Wraps a fake host so the entry vanishes on the Nth scan after the uninstaller ran (a slow, self-relaunching uninstaller).</summary>
    sealed class GoneLaterHost : IRegistryUninstallHost
    {
        private readonly FakeHost _inner; private readonly string _id; private readonly int _after; private int _scansAfterRun; private bool _ran;
        public int Delays => _inner.Delays;
        public GoneLaterHost(FakeHost inner, string id, int after) { _inner = inner; _id = id; _after = after; }
        public string ExpandEnvironment(string t) => _inner.ExpandEnvironment(t);
        public byte[]? ReadHead(string p, int m) => _inner.ReadHead(p, m);
        public Task<IReadOnlyList<RegUninstallEntry>> ScanAsync(RegUninstallEntry? focus, CancellationToken ct)
        {
            if (_ran && ++_scansAfterRun >= _after) _inner.RemoveEntry(_id);
            return _inner.ScanAsync(focus, ct);
        }
        public string NewLogPath() => _inner.NewLogPath();
        public string? ReadLogTail(string p) => _inner.ReadLogTail(p);
        public void DeleteLog(string p) => _inner.DeleteLog(p);
        public async Task<ProcessOutcome> RunAsSystemAsync(string f, string a, TimeSpan t, CancellationToken ct) { var o = await _inner.RunAsSystemAsync(f, a, t, ct); _ran = true; return o; }
        public Task<bool> IsUserSignedInAsync(string a, CancellationToken ct) => _inner.IsUserSignedInAsync(a, ct);
        public Task<ProcessOutcome> RunInUserSessionAsync(string a, string f, string ar, TimeSpan t, CancellationToken ct) => _inner.RunInUserSessionAsync(a, f, ar, t, ct);
        public Task<string?> LaunchVisibleAsync(string? a, string f, string ar, CancellationToken ct) => _inner.LaunchVisibleAsync(a, f, ar, ct);
        public Task DelayAsync(TimeSpan d, CancellationToken ct) => _inner.DelayAsync(d, ct);
    }
}
