using System.Diagnostics;
using System.Text;
using Microsoft.Win32;
using AdgRmm.Agent.Shared;

namespace AdgRmm.Agent.Services;

internal static partial class RegistryUninstallReader
{
    internal static string? ProfileFolderOf(string hiveName)
    {
        var sid = hiveName.StartsWith("AdgRmm_", StringComparison.Ordinal) ? hiveName["AdgRmm_".Length..].Replace('_', '-') : hiveName;
        try
        {
            using var p = Registry.LocalMachine.OpenSubKey(UserSoftwareReader.ProfileListKey + "\\" + sid);
            var folder = p?.GetValue("ProfileImagePath")?.ToString();
            return string.IsNullOrWhiteSpace(folder) ? null : Environment.ExpandEnvironmentVariables(folder);
        }
        catch { return null; }
    }

    private static List<RegRaw> ReadHive(string hiveName, string account)
    {
        var list = new List<RegRaw>();
        var folder = ProfileFolderOf(hiveName);
        var paths = UserSoftwareReader.UninstallPaths;
        for (var i = 0; i < paths.Length; i++)
        {
            using var key = Registry.Users.OpenSubKey(hiveName + "\\" + paths[i]);
            if (key is null) continue;
            foreach (var sub in key.GetSubKeyNames()) ReadOne(key, sub, "user", account, i == 0 ? "user" : "user32", folder, list);
        }
        return list;
    }

    /// <summary>Every real user's own programs. <paramref name="onlyAccount"/> limits it to one user (and skips loading the others).</summary>
    public static List<RegRaw> ReadUsers(string? onlyAccount = null, Action<string>? log = null) =>
        UserSoftwareReader.ReadUserHives(ReadHive, onlyAccount is null ? null : a => SoftwareInventoryCore.SameAccount(a, onlyAccount, Environment.MachineName), log);

    public static List<RegUninstallEntry> Scan(RegUninstallEntry? focus = null)
    {
        var raws = new List<RegRaw>();
        if (focus is null || focus.Scope == "machine") raws.AddRange(ReadMachine());
        if (focus is null || focus.Scope == "user") raws.AddRange(ReadUsers(focus?.User));
        return RegistryUninstall.FromRaws(raws);
    }
}
/// <summary>The real machine for <see cref="RegistryUninstallRunner"/>.</summary>
internal sealed class WindowsRegistryUninstallHost : IRegistryUninstallHost
{
    private static string LogDir => Path.Combine(PrivateFolders.DataDir, "uninstall-logs");
    private const int MaxOutput = SoftwareInstall.MaxOutputBytes;

    public Task<IReadOnlyList<RegUninstallEntry>> ScanAsync(RegUninstallEntry? focus, CancellationToken ct) =>
        Task.Run<IReadOnlyList<RegUninstallEntry>>(() => RegistryUninstallReader.Scan(focus), ct);

    public string ExpandEnvironment(string text) => Environment.ExpandEnvironmentVariables(text);

    public byte[]? ReadHead(string path, int max)
    {
        try
        {
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var buf = new byte[(int)Math.Min(max, fs.Length)];
            var read = 0;
            while (read < buf.Length) { var n = fs.Read(buf, read, buf.Length - read); if (n <= 0) break; read += n; }
            return read == buf.Length ? buf : buf[..read];
        }
        catch { return null; }
    }

    public string NewLogPath()
    {
        Directory.CreateDirectory(LogDir);
        return Path.Combine(LogDir, "msi-" + Guid.NewGuid().ToString("N") + ".log");
    }

    public string? ReadLogTail(string path)
    {
        try
        {
            if (!File.Exists(path)) return null;
            using var fs = new FileStream(path, FileMode.Open, FileAccess.Read, FileShare.ReadWrite | FileShare.Delete);
            var take = (int)Math.Min(fs.Length, RegistryUninstall.MaxLogTailBytes * 2L);
            fs.Seek(-take, SeekOrigin.End);
            var buf = new byte[take];
            var read = 0;
            while (read < take) { var n = fs.Read(buf, read, take - read); if (n <= 0) break; read += n; }
            // Cutting a UTF-16 log at an odd offset would garble every character: start on an even one.
            var skip = (fs.Length - take) % 2 == 0 ? 0 : 1;
            return RegistryUninstall.DecodeLogTail(buf[skip..read]);
        }
        catch { return null; }
    }

    public void DeleteLog(string path) { try { File.Delete(path); } catch { /* best effort */ } }

    private static string Resolve(string file) =>
        file.Equals("msiexec.exe", StringComparison.OrdinalIgnoreCase) ? Path.Combine(Environment.SystemDirectory, "msiexec.exe") : file;

    public async Task<ProcessOutcome> RunAsSystemAsync(string file, string arguments, TimeSpan timeout, CancellationToken ct)
    {
        var exe = Resolve(file);
        if (!File.Exists(exe)) return new ProcessOutcome(null, "", "", false, NotFound: true);
        var psi = new ProcessStartInfo(exe)
        {
            Arguments = arguments,
            UseShellExecute = false,
            CreateNoWindow = true,
            RedirectStandardOutput = true,
            RedirectStandardError = true,
            RedirectStandardInput = true,
            WorkingDirectory = Environment.SystemDirectory,
        };
        using var proc = new Process { StartInfo = psi };
        var so = new StringBuilder();
        var se = new StringBuilder();
        void Add(StringBuilder sb, string? line)
        {
            if (line is null) return;
            lock (sb) { if (sb.Length < MaxOutput) sb.AppendLine(line); }
        }
        proc.OutputDataReceived += (_, e) => Add(so, e.Data);
        proc.ErrorDataReceived += (_, e) => Add(se, e.Data);
        proc.Start();
        try { proc.StandardInput.Close(); } catch { /* ignore */ }
        proc.BeginOutputReadLine();
        proc.BeginErrorReadLine();

        using var cts = CancellationTokenSource.CreateLinkedTokenSource(ct);
        cts.CancelAfter(timeout);
        var timedOut = false;
        try
        {
            await proc.WaitForExitAsync(cts.Token);
            // Output readers can be held open by a grandchild; do not wait for them for long.
            await Task.Run(() => proc.WaitForExit(3000), CancellationToken.None);
        }
        catch (OperationCanceledException)
        {
            timedOut = !ct.IsCancellationRequested;
            try { proc.Kill(entireProcessTree: true); } catch { /* already gone */ }
            try { await proc.WaitForExitAsync(CancellationToken.None).WaitAsync(TimeSpan.FromSeconds(10)); } catch { /* ignore */ }
            if (!timedOut) throw;
        }
        string Take(StringBuilder sb) { lock (sb) return sb.ToString(); }
        return new ProcessOutcome(timedOut ? null : proc.ExitCode, Take(so), Take(se), timedOut);
    }

    public Task<bool> IsUserSignedInAsync(string account, CancellationToken ct) =>
        Task.Run(() => UserSessions.Find(account, includeDisconnected: true) is not null, ct);

    public Task<ProcessOutcome> RunInUserSessionAsync(string account, string file, string arguments, TimeSpan timeout, CancellationToken ct) =>
        UserSessions.RunAsync(account, Resolve(file), Array.Empty<string>(), timeout, MaxOutput, ct, rawArguments: arguments, includeDisconnected: true);

    public Task<string?> LaunchVisibleAsync(string? account, string file, string arguments, CancellationToken ct)
    {
        return Task.Run<string?>(() =>
        {
            try
            {
                var sessions = UserSessions.ActiveSessions();
                var s = account is null ? sessions.FirstOrDefault() : sessions.FirstOrDefault(x => SoftwareInventoryCore.SameAccount(x.Account, account, Environment.MachineName));
                if (s is null) return account is null
                    ? "Nobody is signed in on this device, so there is no desktop to show the uninstaller on."
                    : $"{account} has no active session on this device right now, so there is no desktop to show the uninstaller on.";
                UserSessions.Launch(s.Id, Resolve(file), arguments);
                return null;
            }
            catch (Exception ex) { return "The uninstaller could not be started on the user's desktop: " + ex.Message; }
        }, ct);
    }

    public Task DelayAsync(TimeSpan delay, CancellationToken ct) => Task.Delay(delay, ct);
}
