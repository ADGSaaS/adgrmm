using System.Net;
using System.Net.Sockets;
using System.Security.Authentication;

namespace AdgRmm.Agent.Shared;

// Coming back after a long outage: how long to wait between tries, what kind of failure it was, and what the agent knows about its own
// link to the server. Pure logic with no clock of its own (every method takes the time it should use), so a machine that was off for a day
// and woke up with the wrong date can be simulated in the tests.

/// <summary>Why a call to the server failed, in terms a log reader and the device page can act on.</summary>
public enum LinkErrorKind
{
    None,
    /// <summary>Name resolution failed: no network yet, or DNS not up after a resume.</summary>
    Dns,
    /// <summary>Nothing answered: refused, unreachable, reset, or the connect timed out.</summary>
    Connect,
    /// <summary>The server did not answer in time.</summary>
    Timeout,
    /// <summary>The TLS handshake failed: a wrong clock (certificate "not yet valid" or "expired"), a changed certificate, or a proxy in the way.</summary>
    Tls,
    /// <summary>401: the server does not know this agent's token.</summary>
    Unauthorized,
    /// <summary>403: refused, for example by the agent network list.</summary>
    Forbidden,
    /// <summary>429: slow down.</summary>
    RateLimited,
    /// <summary>Another 4xx: the server did not accept what was sent.</summary>
    Rejected,
    /// <summary>5xx: the server broke on this request.</summary>
    ServerError,
    Other,
}

public sealed record LinkError(LinkErrorKind Kind, string Text)
{
    /// <summary>Kinds where the connection itself is suspect: the HTTP connection pool is rebuilt so no dead socket or stale name is reused.</summary>
    public bool ResetsConnections => Kind is LinkErrorKind.Dns or LinkErrorKind.Connect or LinkErrorKind.Timeout or LinkErrorKind.Tls or LinkErrorKind.Other;

    /// <summary>The server answered but refused this request. Another try with less in it may get through.</summary>
    public bool ServerAnswered => Kind is LinkErrorKind.Rejected or LinkErrorKind.ServerError;
}

public static class AgentRecon
{
    /// <summary>The longest wait between tries, however many have failed. A machine that comes back is heard from within this.</summary>
    public static readonly TimeSpan MaxBackoff = TimeSpan.FromMinutes(5);
    public static readonly TimeSpan MinBackoff = TimeSpan.FromSeconds(10);
    public static readonly TimeSpan MinInterval = TimeSpan.FromSeconds(15);
    public static readonly TimeSpan MaxInterval = TimeSpan.FromMinutes(5);
    /// <summary>A loop that has not made progress for this long is stuck, not slow: it is longer than any wait or time box in a beat.</summary>
    public static readonly TimeSpan StuckAfter = TimeSpan.FromMinutes(15);

    /// <summary>The heartbeat interval from the settings, kept sane: a zero would spin, and a huge value (a stray number of hours) would read as "offline for a day".</summary>
    public static TimeSpan ClampInterval(int seconds)
    {
        var s = TimeSpan.FromSeconds(Math.Clamp((long)seconds, (long)MinInterval.TotalSeconds, (long)MaxInterval.TotalSeconds));
        return s;
    }

    /// <summary>
    /// How long to wait before the next try. After a success it is the interval; after failures it doubles from <see cref="MinBackoff"/> up to
    /// <see cref="MaxBackoff"/> and no further. Always spread by up to 20 percent either side, so a fleet that lost the server together does not
    /// come back together. <paramref name="random01"/> returns a number in [0,1).
    /// </summary>
    public static TimeSpan NextDelay(int consecutiveFailures, TimeSpan interval, Func<double> random01)
    {
        interval = ClampInterval((int)Math.Min(int.MaxValue, interval.TotalSeconds));
        TimeSpan baseDelay;
        if (consecutiveFailures <= 0) baseDelay = interval;
        else
        {
            // 10, 20, 40, 80, 160, 300 ... never above the cap, never overflowing for a huge count
            var doublings = Math.Min(consecutiveFailures - 1, 10);
            var seconds = MinBackoff.TotalSeconds * Math.Pow(2, doublings);
            baseDelay = TimeSpan.FromSeconds(Math.Min(seconds, MaxBackoff.TotalSeconds));
            // a short interval is the floor: never retry faster than the normal beat
            if (baseDelay < interval) baseDelay = interval;
        }
        var spread = 0.8 + 0.4 * Math.Clamp(random01(), 0, 0.999999);
        var d = TimeSpan.FromSeconds(baseDelay.TotalSeconds * spread);
        var cap = TimeSpan.FromSeconds(MaxBackoff.TotalSeconds * 1.2);
        return d > cap ? cap : d;
    }

    /// <summary>
    /// A connection to the server that has gone dead without the machine noticing (a VM that was paused or moved, a NAT that forgot it) is found and
    /// closed by a ping every 20 seconds: writing to a dead socket fails, so the reconnect loop gets to run instead of waiting on it for good.
    /// </summary>
    public static void KeepAlive(System.Net.WebSockets.ClientWebSocketOptions options)
    {
        options.KeepAliveInterval = TimeSpan.FromSeconds(20);
    }

    /// <summary>Sorts a failed call into a kind and a one-line text. <paramref name="status"/> is the HTTP status when the server answered, else null.</summary>
    public static LinkError Classify(Exception? ex, int? status, string? body = null)
    {
        if (status is int code)
        {
            var snippet = string.IsNullOrWhiteSpace(body) ? "" : ": " + Squash(body!, 160);
            var kind = code switch
            {
                401 => LinkErrorKind.Unauthorized,
                403 => LinkErrorKind.Forbidden,
                429 => LinkErrorKind.RateLimited,
                >= 500 => LinkErrorKind.ServerError,
                >= 400 => LinkErrorKind.Rejected,
                _ => LinkErrorKind.Other,
            };
            return new LinkError(kind, $"the server answered {code}{snippet}");
        }
        if (ex is null) return new LinkError(LinkErrorKind.Other, "unknown error");
        for (Exception? e = ex; e is not null; e = e.InnerException)
        {
            switch (e)
            {
                case AuthenticationException:
                    return new LinkError(LinkErrorKind.Tls, "the secure connection failed (a wrong date or time on this computer, a changed certificate or a proxy can cause this): " + Squash(e.Message, 160));
                case SocketException se when se.SocketErrorCode is SocketError.HostNotFound or SocketError.TryAgain or SocketError.NoData:
                    return new LinkError(LinkErrorKind.Dns, "the server's name could not be looked up (no network or DNS yet)");
                case SocketException se:
                    return new LinkError(LinkErrorKind.Connect, $"could not connect to the server ({se.SocketErrorCode})");
                case TimeoutException:
                    return new LinkError(LinkErrorKind.Timeout, "the server did not answer in time");
            }
        }
        if (ex is TaskCanceledException or OperationCanceledException) return new LinkError(LinkErrorKind.Timeout, "the server did not answer in time");
        return new LinkError(LinkErrorKind.Other, Squash(ex.GetBaseException().Message, 200));
    }

    private static string Squash(string s, int max)
    {
        var t = new string(s.Select(c => char.IsControl(c) ? ' ' : c).ToArray()).Trim();
        return t.Length <= max ? t : t[..max];
    }

    /// <summary>True when a loop that last made progress at <paramref name="lastProgressMs"/> (monotonic milliseconds) is stuck at <paramref name="nowMs"/>.</summary>
    public static bool IsStuck(long lastProgressMs, long nowMs) => nowMs - lastProgressMs > (long)StuckAfter.TotalMilliseconds;

    /// <summary>
    /// What the agent knows about its own link to the server, for the log, the health block and the tray. Times are kept on the monotonic clock,
    /// so a wall clock that jumps (a resumed VM, a time sync) cannot make "last check" read as the future or as 35 hours ago.
    /// </summary>
    public sealed class LinkState
    {
        private readonly Func<long> _monoMs;
        private readonly object _lock = new();
        private long? _lastOkMs;
        private long? _lastErrorMs;
        private long? _nextRetryMs;
        private LinkError? _lastError;
        private int _failures;

        public LinkState(Func<long>? monoMs = null) { _monoMs = monoMs ?? (() => System.Diagnostics.Stopwatch.GetTimestamp() * 1000L / System.Diagnostics.Stopwatch.Frequency); }

        public void Ok()
        {
            lock (_lock) { _lastOkMs = _monoMs(); _failures = 0; _nextRetryMs = null; }
        }

        public void Failed(LinkError error)
        {
            lock (_lock) { _lastErrorMs = _monoMs(); _lastError = error; _failures++; }
        }

        public void RetryIn(TimeSpan delay)
        {
            lock (_lock) { _nextRetryMs = _monoMs() + (long)delay.TotalMilliseconds; }
        }

        public LinkSnapshot Snapshot(DateTimeOffset wallNow)
        {
            lock (_lock)
            {
                var now = _monoMs();
                DateTimeOffset? At(long? ms) => ms is long m ? wallNow - TimeSpan.FromMilliseconds(Math.Max(0, now - m)) : null;
                var retry = _nextRetryMs is long r ? Math.Max(0, (int)((r - now) / 1000)) : (int?)null;
                return new LinkSnapshot(_failures, At(_lastOkMs), At(_lastErrorMs), _lastError?.Kind ?? LinkErrorKind.None, _lastError?.Text,
                    retry is int s ? wallNow + TimeSpan.FromSeconds(s) : null, retry);
            }
        }
    }

    public sealed record LinkSnapshot(int ConsecutiveFailures, DateTimeOffset? LastOkAt, DateTimeOffset? LastErrorAt, LinkErrorKind LastErrorKind, string? LastError, DateTimeOffset? NextRetryAt, int? NextRetryInSec);
}
