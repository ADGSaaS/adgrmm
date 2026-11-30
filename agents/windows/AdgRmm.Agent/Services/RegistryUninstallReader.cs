using System.Diagnostics;
using System.Text;
using Microsoft.Win32;
using AdgRmm.Agent.Shared;

namespace AdgRmm.Agent.Services;

/// <summary>
/// Reads the Uninstall keys: HKLM in the 64 and 32 bit views, and each real user's own hive (a signed-in user's where it is already loaded,
/// everyone else's loaded from NTUSER.DAT for a moment). The interpretation lives in <see cref="RegistryUninstall"/>.
/// </summary>
internal static partial class RegistryUninstallReader
{
    public const string UninstallPath = @"SOFTWARE\Microsoft\Windows\CurrentVersion\Uninstall";
    private static readonly string[] Names = { "DisplayName", "DisplayVersion", "Publisher", "UninstallString", "QuietUninstallString", "WindowsInstaller", "SystemComponent", "ParentKeyName", "NoRemove", "ReleaseType" };

    /// <summary>HKLM, both views. <paramref name="path"/> is only changed by the test, which points it at a key it made itself.</summary>
    public static List<RegRaw> ReadMachine(RegistryHive hive = RegistryHive.LocalMachine, string path = UninstallPath)
    {
        var list = new List<RegRaw>();
        var views = Environment.Is64BitOperatingSystem ? new[] { (RegistryView.Registry64, "64"), (RegistryView.Registry32, "32") } : new[] { (RegistryView.Registry32, "64") };
        foreach (var (view, label) in views)
        {
            try
            {
                using var root = RegistryKey.OpenBaseKey(hive, view);
                using var key = root.OpenSubKey(path);
                if (key is null) continue;
                foreach (var sub in key.GetSubKeyNames()) ReadOne(key, sub, "machine", null, label, null, list);
            }
            catch { /* this view cannot be read: the other still counts */ }
        }
        return list;
    }

    private static void ReadOne(RegistryKey parent, string sub, string scope, string? user, string view, string? profileFolder, List<RegRaw> into)
    {
        try
        {
            using var sk = parent.OpenSubKey(sub);
            if (sk is null) return;
            into.Add(ToRaw(sk, sub, scope, user, view, profileFolder));
        }
        catch { /* a key that cannot be read is skipped */ }
    }

    /// <summary>The values the uninstall logic needs, from one opened Uninstall key.</summary>
    public static RegRaw ToRaw(RegistryKey sk, string sub, string scope, string? user, string view, string? profileFolder)
    {
        var values = new Dictionary<string, object?>(StringComparer.OrdinalIgnoreCase);
        foreach (var n in Names)
        {
            // A user's REG_EXPAND_SZ must be expanded with THEIR folders, not the service's.
            var v = scope == "user" ? sk.GetValue(n, null, RegistryValueOptions.DoNotExpandEnvironmentNames) : sk.GetValue(n);
            if (v is string str && scope == "user" && profileFolder is not null) v = ExpandForUser(str, profileFolder);
            values[n] = v;
        }
        return new RegRaw(scope, user, view, sub, values);
    }

    /// <summary>Expands %USERPROFILE%, %LOCALAPPDATA%, %APPDATA% and %TEMP% for a profile folder, then the machine-wide variables.</summary>
    public static string ExpandForUser(string text, string profileFolder)
    {
        var s = text;
        s = ReplaceVar(s, "USERPROFILE", profileFolder);
        s = ReplaceVar(s, "LOCALAPPDATA", Path.Combine(profileFolder, "AppData", "Local"));
        s = ReplaceVar(s, "APPDATA", Path.Combine(profileFolder, "AppData", "Roaming"));
        s = ReplaceVar(s, "TEMP", Path.Combine(profileFolder, "AppData", "Local", "Temp"));
        s = ReplaceVar(s, "TMP", Path.Combine(profileFolder, "AppData", "Local", "Temp"));
        return Environment.ExpandEnvironmentVariables(s);
    }

    private static string ReplaceVar(string s, string name, string value) => System.Text.RegularExpressions.Regex.Replace(s, "%" + name + "%", value.Replace("$", "$$"), System.Text.RegularExpressions.RegexOptions.IgnoreCase);
}
