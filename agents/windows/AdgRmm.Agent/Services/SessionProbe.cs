using System.Runtime.InteropServices;
using AdgRmm.Agent.Shared;

namespace AdgRmm.Agent.Services;

/// <summary>
/// The logon sessions on this PC with their state and whether each is locked. Read from the service (session 0) with the Terminal Services
/// API, which needs no user token and works the same whether the console is locked, an RDP session is disconnected, or nobody is signed in.
/// </summary>
internal static class SessionProbe
{
    private static readonly string[] States = { "Active", "Connected", "ConnectQuery", "Shadow", "Disconnected", "Idle", "Listen", "Reset", "Down", "Init" };

    [StructLayout(LayoutKind.Sequential)]
    private struct WTS_SESSION_INFO { public int SessionId; public IntPtr WinStationName; public int State; }

    [DllImport("wtsapi32.dll", SetLastError = true, EntryPoint = "WTSEnumerateSessionsW")]
    private static extern bool WTSEnumerateSessions(IntPtr server, int reserved, int version, out IntPtr info, out int count);
    [DllImport("wtsapi32.dll", SetLastError = true, EntryPoint = "WTSQuerySessionInformationW")]
    private static extern bool WTSQuerySessionInformation(IntPtr server, int session, int infoClass, out IntPtr buffer, out int bytes);
    [DllImport("wtsapi32.dll")] private static extern void WTSFreeMemory(IntPtr p);
    [DllImport("kernel32.dll")] private static extern uint WTSGetActiveConsoleSessionId();

    private const int WTSUserName = 5, WTSDomainName = 7, WTSSessionInfoEx = 25;

    private static string Str(int session, int cls)
    {
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, cls, out var p, out _)) return "";
        try { return Marshal.PtrToStringUni(p) ?? ""; } finally { WTSFreeMemory(p); }
    }

    /// <summary>SessionFlags of WTSINFOEX: 0 = locked, 1 = unlocked, anything else = not reported.</summary>
    private static bool? LockedOf(int session)
    {
        if (!WTSQuerySessionInformation(IntPtr.Zero, session, WTSSessionInfoEx, out var p, out var bytes)) return null;
        try
        {
            if (bytes < 16) return null;
            // WTSINFOEXW: Level (4), then level 1: SessionId (4), SessionState (4), SessionFlags (4)
            if (Marshal.ReadInt32(p, 0) != 1) return null;
            return Marshal.ReadInt32(p, 12) switch { 0 => true, 1 => false, _ => null };
        }
        finally { WTSFreeMemory(p); }
    }

    public static (List<SessionInfo> Sessions, int? ConsoleSessionId) Read()
    {
        var list = new List<SessionInfo>();
        var console = WTSGetActiveConsoleSessionId();
        if (!WTSEnumerateSessions(IntPtr.Zero, 0, 1, out var buf, out var count)) return (list, console == 0xFFFFFFFF ? null : (int)console);
        try
        {
            var size = Marshal.SizeOf<WTS_SESSION_INFO>();
            for (var i = 0; i < count; i++)
            {
                var info = Marshal.PtrToStructure<WTS_SESSION_INFO>(buf + i * size);
                if (info.SessionId == 0 && string.IsNullOrEmpty(Str(info.SessionId, WTSUserName))) continue; // the services session
                var state = info.State >= 0 && info.State < States.Length ? States[info.State] : info.State.ToString();
                if (state is "Listen" or "Init") continue;
                var user = Str(info.SessionId, WTSUserName);
                var domain = Str(info.SessionId, WTSDomainName);
                var account = string.IsNullOrWhiteSpace(user) ? null : (string.IsNullOrWhiteSpace(domain) ? user : domain + "\\" + user);
                list.Add(new SessionInfo(info.SessionId, state, account, account is null ? null : LockedOf(info.SessionId)));
            }
        }
        finally { WTSFreeMemory(buf); }
        return (list, console == 0xFFFFFFFF ? null : (int)console);
    }
}
