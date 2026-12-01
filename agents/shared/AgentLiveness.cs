using System.Text.Json.Serialization;

namespace AdgRmm.Agent.Shared;

// Keeping the agent reporting while nobody is looking at the machine (screen locked, RDP session disconnected, nobody signed in), and
// making it possible to tell afterwards what the agent was doing. Pure logic, so it is tested without Windows.

/// <summary>One logon session as the agent sees it. <see cref="Locked"/> is null when the system does not say.</summary>
public sealed record SessionInfo(
    [property: JsonPropertyName("id")] int Id,
    [property: JsonPropertyName("state")] string State,
    [property: JsonPropertyName("user")] string? User,
    [property: JsonPropertyName("locked")] bool? Locked);

/// <summary>What the heartbeat reports about the agent itself, next to the device facts. Shown on the device page to diagnose "offline" reports.</summary>
public sealed class AgentHealth
{
    [JsonPropertyName("sessions")] public List<SessionInfo> Sessions { get; set; } = new();
    /// <summary>The session on the physical console, or null when there is none.</summary>
    [JsonPropertyName("consoleSessionId")] public int? ConsoleSessionId { get; set; }
    /// <summary>True when every interactive session is locked or disconnected, or there is none: the agent is running with nobody at the keyboard.</summary>
    [JsonPropertyName("unattended")] public bool Unattended { get; set; }
    [JsonPropertyName("probeMs")] public int ProbeMs { get; set; }
    /// <summary>The interactive-user lookup did not answer in time on this beat; the previous answer was used.</summary>
    [JsonPropertyName("probeTimedOut")] public bool ProbeTimedOut { get; set; }
    [JsonPropertyName("factsTimedOut")] public bool FactsTimedOut { get; set; }
    [JsonPropertyName("consecutiveFailures")] public int ConsecutiveFailures { get; set; }
    /// <summary>Seconds since this beat's predecessor finished, minus the interval: how late the loop ran (a large number means the process was suspended or blocked).</summary>
    [JsonPropertyName("lateSec")] public int LateSec { get; set; }
    [JsonPropertyName("lastOkAt")] public string? LastOkAt { get; set; }
    [JsonPropertyName("lastErrorAt")] public string? LastErrorAt { get; set; }
    [JsonPropertyName("lastError")] public string? LastError { get; set; }
    [JsonPropertyName("serviceUptimeSec")] public long ServiceUptimeSec { get; set; }
    [JsonPropertyName("beats")] public long Beats { get; set; }
    /// <summary>What kind of failure the last one was (dns, connect, timeout, tls, unauthorized, forbidden, rejected, servererror ...), or null.</summary>
    [JsonPropertyName("lastErrorKind")] public string? LastErrorKind { get; set; }
    /// <summary>Set on the first beat that gets through after failures: how long the outage lasted (seconds, on the monotonic clock) and how many beats failed.</summary>
    [JsonPropertyName("outageSec")] public int? OutageSec { get; set; }
    [JsonPropertyName("outageFailures")] public int? OutageFailures { get; set; }
    /// <summary>This beat was sent without the device facts because the full report kept failing.</summary>
    [JsonPropertyName("degraded")] public bool Degraded { get; set; }
    /// <summary>The agent's own clock when it sent this, so the server can see a clock that is off (certificate and timing problems follow from it).</summary>
    [JsonPropertyName("localUtc")] public string? LocalUtc { get; set; }
}

public static class AgentLiveness
{
    public static readonly TimeSpan ProbeTimeout = TimeSpan.FromSeconds(10);
    public static readonly TimeSpan FactsTimeout = TimeSpan.FromSeconds(120);
    /// <summary>A heartbeat later than this much beyond its interval is worth a warning in the log.</summary>
    public static readonly TimeSpan LateWarnAfter = TimeSpan.FromSeconds(90);

    /// <summary>
    /// Runs blocking work on a pool thread and gives up waiting after <paramref name="timeout"/>. The work cannot be cancelled and may still be
    /// running; the caller carries on without it, so one stuck call (a WMI query, a session lookup) can never stop the heartbeat loop.
    /// </summary>
    public static async Task<(bool Done, T? Value, Exception? Error)> BoundedAsync<T>(Func<T> work, TimeSpan timeout, CancellationToken ct)
    {
        var task = Task.Run(work, CancellationToken.None);
        var finished = await Task.WhenAny(task, Task.Delay(timeout, ct));
        ct.ThrowIfCancellationRequested();
        if (finished != task)
        {
            // Nobody will look at the result; keep an exception from becoming unobserved noise.
            _ = task.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
            return (false, default, null);
        }
        return task.IsFaulted ? (true, default, task.Exception!.GetBaseException()) : (true, task.Result, null);
    }

    public static bool IsInteractive(SessionInfo s) => s.State is "Active" or "Connected" or "Disconnected" or "Idle" or "Shadow" && !string.IsNullOrEmpty(s.User);

    /// <summary>No interactive session is active and unlocked: nobody is using the machine right now.</summary>
    public static bool IsUnattended(IReadOnlyList<SessionInfo> sessions) =>
        !sessions.Any(s => IsInteractive(s) && s.State == "Active" && s.Locked != true);

    /// <summary>Log lines for what changed between two looks at the sessions (a lock, an unlock, a disconnect, a sign-in). Empty when nothing did.</summary>
    public static List<string> DescribeChanges(IReadOnlyList<SessionInfo>? previous, IReadOnlyList<SessionInfo> current)
    {
        var lines = new List<string>();
        if (previous is null) return lines;
        string Name(SessionInfo s) => $"session {s.Id} ({(string.IsNullOrEmpty(s.User) ? "no user" : s.User)})";
        string St(SessionInfo s) => s.State + (s.Locked == true ? ", locked" : "");
        var before = previous.ToDictionary(s => s.Id);
        foreach (var s in current)
        {
            if (!before.TryGetValue(s.Id, out var old)) { if (IsInteractive(s)) lines.Add($"{Name(s)} appeared: {St(s)}"); continue; }
            if (old.State != s.State || old.Locked != s.Locked || old.User != s.User) lines.Add($"{Name(s)} changed: {St(old)} -> {St(s)}");
        }
        foreach (var old in previous)
            if (IsInteractive(old) && current.All(c => c.Id != old.Id)) lines.Add($"{Name(old)} ended (was {St(old)})");
        return lines;
    }

    /// <summary>Counts beats and failures and remembers the last of each, for <see cref="AgentHealth"/>.</summary>
    public sealed class BeatStats
    {
        private readonly DateTimeOffset _started;
        private readonly Func<long> _monoMs;
        private long? _lastEndedMs;
        public BeatStats(DateTimeOffset started, Func<long>? monoMs = null)
        {
            _started = started;
            _monoMs = monoMs ?? (() => System.Diagnostics.Stopwatch.GetTimestamp() * 1000L / System.Diagnostics.Stopwatch.Frequency);
        }
        public long Beats { get; private set; }
        public int ConsecutiveFailures { get; private set; }
        public DateTimeOffset? LastOkAt { get; private set; }
        public DateTimeOffset? LastErrorAt { get; private set; }
        public string? LastError { get; private set; }
        private DateTimeOffset? _lastBeatEnded;

        /// <summary>How many seconds late this beat started compared with when it was due (interval after the previous one ended). 0 when on time or first.</summary>
        public int Late(DateTimeOffset now, TimeSpan interval)
        {
            if (_lastBeatEnded is null) return 0;
            var late = now - _lastBeatEnded.Value - interval;
            return late > TimeSpan.Zero ? (int)late.TotalSeconds : 0;
        }

        /// <summary>Like <see cref="Late"/> but measured on the monotonic clock, so a wall clock that jumps (a resumed VM, a time sync) cannot fake or hide lateness.</summary>
        public int LateMono(TimeSpan interval)
        {
            if (_lastEndedMs is null) return 0;
            var late = _monoMs() - _lastEndedMs.Value - (long)interval.TotalMilliseconds;
            return late > 0 ? (int)Math.Min(int.MaxValue, late / 1000) : 0;
        }

        public void Ok(DateTimeOffset now) { Beats++; ConsecutiveFailures = 0; LastOkAt = now; _lastBeatEnded = now; _lastEndedMs = _monoMs(); }
        public void Failed(DateTimeOffset now, string message)
        {
            Beats++; ConsecutiveFailures++; LastErrorAt = now; _lastBeatEnded = now; _lastEndedMs = _monoMs();
            LastError = message.Length > 200 ? message[..200] : message;
        }
        public long UptimeSec(DateTimeOffset now) => (long)(now - _started).TotalSeconds;
    }
}
