using System.Text.Json;
using AdgRmm.Agent.Shared;

/// <summary>
/// Tests for keeping the agent reporting while the screen is locked, an RDP session is disconnected, or nobody is signed in: session changes,
/// a missing helper or user session, a stuck lookup, and long gaps. Pure logic; nothing here needs a Windows session.
/// </summary>
static class LivenessTests
{
    static SessionInfo S(int id, string state, string? user = "PC\\alice", bool? locked = null) => new(id, state, user, locked);

    public static async Task Run(Action<string, bool> Check)
    {
        // ── Session state ───────────────────────────────────────────────
        var active = new[] { S(1, "Active", locked: false) };
        var locked = new[] { S(1, "Active", locked: true) };
        var disconnected = new[] { S(2, "Disconnected", locked: true) };
        Check("live: an active unlocked session is attended", !AgentLiveness.IsUnattended(active));
        Check("live: a locked console is unattended", AgentLiveness.IsUnattended(locked));
        Check("live: a disconnected RDP session is unattended", AgentLiveness.IsUnattended(disconnected));
        Check("live: no session at all is unattended", AgentLiveness.IsUnattended(Array.Empty<SessionInfo>()));
        Check("live: only the services session or a listener is not a user", AgentLiveness.IsUnattended(new[] { S(0, "Active", user: null), S(65536, "Listen", user: null) }));
        Check("live: one unlocked active session among others is attended", !AgentLiveness.IsUnattended(new[] { disconnected[0], active[0] }));

        var lines = AgentLiveness.DescribeChanges(active, locked);
        Check("live: a lock is logged with before and after", lines.Count == 1 && lines[0].Contains("Active -> Active, locked") && lines[0].Contains("alice"));
        lines = AgentLiveness.DescribeChanges(locked, active);
        Check("live: an unlock is logged", lines.Count == 1 && lines[0].Contains("locked -> Active"));
        lines = AgentLiveness.DescribeChanges(active, disconnected);
        Check("live: an RDP disconnect is logged as the old session ending and the new state appearing", lines.Count == 2 && lines.Any(l => l.Contains("ended")) && lines.Any(l => l.Contains("Disconnected")));
        Check("live: nothing changed logs nothing, and the first look logs nothing", AgentLiveness.DescribeChanges(active, active).Count == 0 && AgentLiveness.DescribeChanges(null, active).Count == 0);
        Check("live: a sign-in is logged", AgentLiveness.DescribeChanges(Array.Empty<SessionInfo>(), active).Any(l => l.Contains("appeared")));
        Check("live: the services session appearing is not noise", AgentLiveness.DescribeChanges(Array.Empty<SessionInfo>(), new[] { S(0, "Active", user: null) }).Count == 0);

        // ── A stuck lookup never stops the beat ─────────────────────────
        var sw = System.Diagnostics.Stopwatch.StartNew();
        var stuck = new ManualResetEventSlim();
        var r = await AgentLiveness.BoundedAsync<int>(() => { stuck.Wait(); return 1; }, TimeSpan.FromMilliseconds(300), CancellationToken.None);
        Check("live: a lookup that never answers is given up on after the time box", !r.Done && sw.ElapsedMilliseconds < 3000);
        stuck.Set();
        r = await AgentLiveness.BoundedAsync(() => 42, TimeSpan.FromSeconds(5), CancellationToken.None);
        Check("live: a quick lookup returns its value", r.Done && r.Value == 42 && r.Error is null);
        r = await AgentLiveness.BoundedAsync<int>(() => throw new InvalidOperationException("wmi broke"), TimeSpan.FromSeconds(5), CancellationToken.None);
        Check("live: a lookup that throws is reported, not thrown", r.Done && r.Error is InvalidOperationException);
        using var cts = new CancellationTokenSource(100);
        var cancelled = false;
        try { await AgentLiveness.BoundedAsync<int>(() => { Thread.Sleep(2000); return 1; }, TimeSpan.FromSeconds(30), cts.Token); } catch (OperationCanceledException) { cancelled = true; }
        Check("live: shutting down still stops the wait", cancelled);

        // The heartbeat loop shape: the user lookup hangs on every beat (a locked session that a WMI provider will not answer for), and
        // the beats still go out, on time, with the timeout noted.
        var beats = new List<AgentHealth>();
        var hang = new ManualResetEventSlim();
        var stats = new AgentLiveness.BeatStats(DateTimeOffset.UtcNow);
        for (var i = 0; i < 3; i++)
        {
            var health = new AgentHealth { Sessions = locked.ToList() };
            var probe = await AgentLiveness.BoundedAsync<string?>(() => { hang.Wait(); return "x"; }, TimeSpan.FromMilliseconds(100), CancellationToken.None);
            health.ProbeTimedOut = !probe.Done;
            health.Unattended = AgentLiveness.IsUnattended(health.Sessions);
            stats.Ok(DateTimeOffset.UtcNow);
            health.Beats = stats.Beats;
            beats.Add(health);
        }
        hang.Set();
        Check("live: with the lookup hung on every beat, all three beats are still sent, flagged unattended", beats.Count == 3 && beats.All(b => b.ProbeTimedOut && b.Unattended) && beats[2].Beats == 3);

        // ── No helper / no user session: the heartbeat does not depend on one ──
        var noSessions = new AgentHealth { Sessions = new List<SessionInfo>(), Unattended = AgentLiveness.IsUnattended(Array.Empty<SessionInfo>()) };
        Check("live: a device nobody is signed in to still produces a complete health report", noSessions.Unattended && JsonSerializer.Serialize(noSessions).Contains("\"unattended\":true"));

        // ── Long gaps and failures ──────────────────────────────────────
        var t0 = DateTimeOffset.UtcNow;
        var s2 = new AgentLiveness.BeatStats(t0);
        var interval = TimeSpan.FromSeconds(60);
        Check("live: the first beat is never late", s2.Late(t0, interval) == 0);
        s2.Ok(t0);
        Check("live: a beat on time is not late", s2.Late(t0 + interval, interval) == 0 && s2.Late(t0 + interval + TimeSpan.FromSeconds(10), interval) == 10);
        Check("live: a six hour gap (the process was suspended) shows as about six hours late", Math.Abs(s2.Late(t0 + TimeSpan.FromHours(6), interval) - (6 * 3600 - 60)) <= 1);
        Check("live: the late warning threshold is above normal jitter", AgentLiveness.LateWarnAfter > TimeSpan.FromSeconds(30));
        s2.Failed(t0 + interval, "connection refused");
        s2.Failed(t0 + interval * 2, "connection refused");
        Check("live: failures in a row are counted with the last message", s2.ConsecutiveFailures == 2 && s2.LastError == "connection refused" && s2.Beats == 3);
        s2.Ok(t0 + interval * 3);
        Check("live: one success resets the failure run and keeps the last error for diagnosis", s2.ConsecutiveFailures == 0 && s2.LastError == "connection refused" && s2.LastErrorAt is not null);
        s2.Failed(t0, new string('e', 1000));
        Check("live: a long error is cut", s2.LastError!.Length == 200);
        Check("live: uptime counts from the start", s2.UptimeSec(t0 + TimeSpan.FromSeconds(90)) == 90);

        // The wire shape the backend stores.
        var json = JsonSerializer.Serialize(new AgentHealth { Sessions = locked.ToList(), ConsoleSessionId = 1, Unattended = true, LateSec = 7 });
        Check("live: the health report uses the names the server reads", json.Contains("\"consoleSessionId\":1") && json.Contains("\"sessions\":[{\"id\":1,\"state\":\"Active\",\"user\":\"PC\\\\alice\",\"locked\":true}]") && json.Contains("\"lateSec\":7"));
    }
}
