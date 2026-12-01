using System.Net.Sockets;
using System.Security.Authentication;
using System.Text.Json;
using AdgRmm.Agent.Shared;

/// <summary>
/// Tests for coming back after a long outage: the wait between tries (bounded, spread), what kind of failure it was, the agent's own record of
/// its link (kept on a monotonic clock, so a jumping wall clock cannot change it), and a simulated 35 hour outage with clock jumps.
/// </summary>
static class ReconTests
{
    public static Task Run(Action<string, bool> Check)
    {
        var interval = TimeSpan.FromSeconds(30);
        var rnd = new Random(7);

        // ── The wait between tries ──────────────────────────────────────
        var okAll = true;
        for (var i = 0; i < 2000; i++)
        {
            var failures = rnd.Next(0, 5000);
            var d = AgentRecon.NextDelay(failures, interval, rnd.NextDouble);
            if (d <= TimeSpan.Zero || d > TimeSpan.FromSeconds(360.001)) okAll = false;
        }
        Check("recon: the wait is always positive and never above six minutes, for any number of failures", okAll);
        Check("recon: after many failures the wait settles near five minutes", AgentRecon.NextDelay(100, interval, () => 0.5) == TimeSpan.FromSeconds(300) && AgentRecon.NextDelay(int.MaxValue, interval, () => 0.0) >= TimeSpan.FromMinutes(4));
        Check("recon: the first failure waits the interval at least", AgentRecon.NextDelay(1, interval, () => 0.5) == interval && AgentRecon.NextDelay(1, TimeSpan.FromSeconds(15), () => 0.5) == TimeSpan.FromSeconds(15));
        Check("recon: the wait grows with failures (30s interval: 30, 40, 80, 160, 300)",
            new[] { 1, 3, 4, 5, 6 }.Select(n => (int)AgentRecon.NextDelay(n, interval, () => 0.5).TotalSeconds).SequenceEqual(new[] { 30, 40, 80, 160, 300 }));
        Check("recon: success waits the interval, spread by at most 20 percent", AgentRecon.NextDelay(0, interval, () => 0.0) == TimeSpan.FromSeconds(24) && AgentRecon.NextDelay(0, interval, () => 0.999999) < TimeSpan.FromSeconds(36.01));
        var spread = Enumerable.Range(0, 200).Select(_ => AgentRecon.NextDelay(6, interval, rnd.NextDouble)).Distinct().Count();
        Check("recon: retries are jittered so a fleet does not come back in step", spread > 100);
        Check("recon: a random source that misbehaves (negative, above 1) cannot break the bounds", AgentRecon.NextDelay(3, interval, () => -5) > TimeSpan.Zero && AgentRecon.NextDelay(3, interval, () => 9) < TimeSpan.FromMinutes(6));

        // ── The interval from the settings ──────────────────────────────
        Check("recon: an interval of zero or less is raised to 15 seconds", AgentRecon.ClampInterval(0) == TimeSpan.FromSeconds(15) && AgentRecon.ClampInterval(-60) == TimeSpan.FromSeconds(15));
        Check("recon: a stray huge interval (35 hours of seconds) is cut to five minutes", AgentRecon.ClampInterval(126_000) == TimeSpan.FromMinutes(5) && AgentRecon.ClampInterval(int.MaxValue) == TimeSpan.FromMinutes(5));
        Check("recon: a sane interval is kept", AgentRecon.ClampInterval(30) == TimeSpan.FromSeconds(30));
        Check("recon: even a huge interval passed to the delay is bounded", AgentRecon.NextDelay(0, TimeSpan.FromDays(3), () => 0.5) <= TimeSpan.FromMinutes(6));

        // ── What kind of failure ────────────────────────────────────────
        LinkError C(Exception e) => AgentRecon.Classify(e, null);
        Check("recon: a failed name lookup is dns", C(new HttpRequestException("x", new SocketException((int)SocketError.HostNotFound))).Kind == LinkErrorKind.Dns);
        Check("recon: a refused connection is connect", C(new HttpRequestException("x", new SocketException((int)SocketError.ConnectionRefused))).Kind == LinkErrorKind.Connect);
        Check("recon: unreachable network is connect", C(new HttpRequestException("x", new SocketException((int)SocketError.NetworkUnreachable))).Kind == LinkErrorKind.Connect);
        Check("recon: a handshake failure is tls and mentions the date", C(new HttpRequestException("x", new AuthenticationException("The remote certificate is invalid"))) is { Kind: LinkErrorKind.Tls } t && t.Text.Contains("date or time"));
        Check("recon: a client timeout is timeout", C(new TaskCanceledException("timeout", new TimeoutException())).Kind == LinkErrorKind.Timeout && C(new TaskCanceledException()).Kind == LinkErrorKind.Timeout);
        Check("recon: anything else is other, with its own message", C(new InvalidOperationException("odd")) is { Kind: LinkErrorKind.Other } o && o.Text == "odd");
        Check("recon: 401 is unauthorized", AgentRecon.Classify(null, 401).Kind == LinkErrorKind.Unauthorized);
        Check("recon: 403 is forbidden", AgentRecon.Classify(null, 403).Kind == LinkErrorKind.Forbidden);
        Check("recon: 429 is rate limited", AgentRecon.Classify(null, 429).Kind == LinkErrorKind.RateLimited);
        Check("recon: 400 is rejected and the body is shown (cut, without control characters)", AgentRecon.Classify(null, 400, "bad\r\nfield " + new string('x', 400)) is { Kind: LinkErrorKind.Rejected } r && r.Text.Length < 260 && !r.Text.Contains('\n') && r.Text.Contains("400"));
        Check("recon: 500 is a server error", AgentRecon.Classify(null, 500, "Internal").Kind == LinkErrorKind.ServerError);
        Check("recon: only network-level failures rebuild the connections, and only server answers send less",
            C(new HttpRequestException("x", new SocketException((int)SocketError.TimedOut))).ResetsConnections && !AgentRecon.Classify(null, 500).ResetsConnections && AgentRecon.Classify(null, 500).ServerAnswered && !AgentRecon.Classify(null, 401).ServerAnswered);

        // ── The agent's record of its own link, on a monotonic clock ────
        long mono = 1_000_000;                   // milliseconds
        var link = new AgentRecon.LinkState(() => mono);
        var wall = new DateTimeOffset(2026, 11, 30, 12, 0, 0, TimeSpan.Zero);
        link.Ok();
        mono += 90_000;
        var snap = link.Snapshot(wall);
        Check("recon: last success is shown as the time it was, from the monotonic age", snap.LastOkAt == wall - TimeSpan.FromSeconds(90) && snap.ConsecutiveFailures == 0 && snap.LastError is null);
        // the wall clock is now wrong in both directions: the age is still 90 seconds
        var jumpedForward = link.Snapshot(wall + TimeSpan.FromDays(400));
        var jumpedBack = link.Snapshot(wall - TimeSpan.FromDays(400));
        Check("recon: a wall clock that jumps does not change how long ago the last success was", (jumpedForward.LastOkAt!.Value - (wall + TimeSpan.FromDays(400))) == TimeSpan.FromSeconds(-90) && (jumpedBack.LastOkAt!.Value - (wall - TimeSpan.FromDays(400))) == TimeSpan.FromSeconds(-90));
        link.Failed(new LinkError(LinkErrorKind.Dns, "no name"));
        link.Failed(new LinkError(LinkErrorKind.Connect, "no route"));
        link.RetryIn(TimeSpan.FromSeconds(80));
        mono += 20_000;
        snap = link.Snapshot(wall);
        Check("recon: failures, the last error and its kind are kept", snap.ConsecutiveFailures == 2 && snap.LastError == "no route" && snap.LastErrorKind == LinkErrorKind.Connect);
        Check("recon: the time to the next try counts down", snap.NextRetryInSec == 60 && snap.NextRetryAt == wall + TimeSpan.FromSeconds(60));
        mono += 500_000;
        Check("recon: a try that is overdue shows zero, not a negative time", link.Snapshot(wall).NextRetryInSec == 0);
        link.Ok();
        snap = link.Snapshot(wall);
        Check("recon: a success clears the failures and the retry but keeps the last error for the record", snap.ConsecutiveFailures == 0 && snap.NextRetryInSec is null && snap.LastError == "no route");

        // ── Lateness on the monotonic clock ─────────────────────────────
        long m2 = 0;
        var stats = new AgentLiveness.BeatStats(wall, () => m2);
        Check("recon: the first beat is never late", stats.LateMono(interval) == 0);
        stats.Ok(wall);
        m2 += 95_000;
        Check("recon: lateness comes from the monotonic clock (95s after a 30s interval is 65 late)", stats.LateMono(interval) == 65);
        // a time sync moves the wall clock a year while only 95 seconds really passed: lateness does not follow it
        Check("recon: a year-long wall clock jump does not make a beat look a year late", stats.LateMono(interval) == 65 && stats.Late(wall + TimeSpan.FromDays(365), interval) > 1_000_000);
        stats.Failed(wall, "x");
        Check("recon: a failed beat also resets the lateness", stats.LateMono(interval) == 0);

        // ── The loop watchdog ───────────────────────────────────────────
        Check("recon: a loop that progressed a minute ago is not stuck", !AgentRecon.IsStuck(0, 60_000));
        Check("recon: the longest honest wait (a six minute backoff plus time boxes) is not stuck", !AgentRecon.IsStuck(0, (long)TimeSpan.FromMinutes(10).TotalMilliseconds));
        Check("recon: sixteen minutes of no progress is stuck", AgentRecon.IsStuck(0, (long)TimeSpan.FromMinutes(16).TotalMilliseconds));

        // ── A 35 hour outage, with clock trouble, simulated beat by beat ─
        // The VM was off: every try fails until the network is back at hour 35; the wall clock reads a different year for a while.
        long clock = 0;
        var simLink = new AgentRecon.LinkState(() => clock);
        var failuresRun = 0; var tries = 0; long firstOkAt = -1;
        var outageEnd = (long)TimeSpan.FromHours(35).TotalMilliseconds;
        var rng2 = new Random(3);
        var wallNow = wall;
        while (firstOkAt < 0 && tries < 100_000)
        {
            tries++;
            if (clock >= outageEnd) { firstOkAt = clock; simLink.Ok(); break; }
            failuresRun++;
            simLink.Failed(new LinkError(LinkErrorKind.Connect, "down"));
            var d = AgentRecon.NextDelay(failuresRun, interval, rng2.NextDouble);
            simLink.RetryIn(d);
            clock += (long)d.TotalMilliseconds;
            if (tries == 50) wallNow += TimeSpan.FromDays(-900);   // the clock is wrong for a while ...
            if (tries == 200) wallNow += TimeSpan.FromDays(900);   // ... and then put right
        }
        Check("recon: after a 35 hour outage the first success comes within six minutes of the network returning", firstOkAt >= outageEnd && firstOkAt - outageEnd <= (long)TimeSpan.FromMinutes(6).TotalMilliseconds);
        Check("recon: a 35 hour outage costs about 420 retries, not thousands", tries is > 380 and < 520);
        Check("recon: the record says it is healthy again", simLink.Snapshot(wallNow).ConsecutiveFailures == 0);

        // From any prior state: a restart starts with no history and the first beat is due at once, wherever the clock is.
        Check("recon: a fresh start has no failures, no retry and no error", new AgentRecon.LinkState(() => 5).Snapshot(wall) is { ConsecutiveFailures: 0, NextRetryInSec: null, LastError: null, LastOkAt: null });

        // ── The health block carries the new fields ─────────────────────
        var h = new AgentHealth { LastErrorKind = "tls", OutageSec = 126_000, OutageFailures = 420, Degraded = true, LocalUtc = "2026-11-30T12:00:00Z" };
        using var doc = JsonDocument.Parse(JsonSerializer.Serialize(h));
        var root = doc.RootElement;
        Check("recon: the health block reports the error kind, the outage, a degraded beat and the agent's own clock",
            root.GetProperty("lastErrorKind").GetString() == "tls" && root.GetProperty("outageSec").GetInt32() == 126_000 && root.GetProperty("outageFailures").GetInt32() == 420
            && root.GetProperty("degraded").GetBoolean() && root.GetProperty("localUtc").GetString() == "2026-11-30T12:00:00Z");
        return Task.CompletedTask;
    }
}
