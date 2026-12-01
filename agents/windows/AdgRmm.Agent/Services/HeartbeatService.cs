// AdgRmm.Agent/Services/HeartbeatService.cs

using System.Net.Http.Json;
using System.Net.NetworkInformation;
using System.Net.Sockets;
using System.Text.Json;
using System.Text.Json.Serialization;
using Microsoft.Extensions.Hosting;
using Microsoft.Extensions.Logging;
using AdgRmm.Agent.Shared;

namespace AdgRmm.Agent.Services;

public sealed class HeartbeatService : BackgroundService
{
    private readonly ConfigService _cfg;
    private readonly PinnedHttpClientFactory _httpFactory;
    private readonly SystemInfoCollector _sys;
    private readonly ILogger<HeartbeatService> _log;

    // Facts are not changing every minute; refresh periodically. All of these times are on the monotonic clock: a wall clock that jumps
    // (a VM resumed with an old date, a time sync) must not stop the facts or the warnings, or make a beat look due in a year.
    private readonly System.Diagnostics.Stopwatch _mono = System.Diagnostics.Stopwatch.StartNew();
    private long? _factsCollectedMs;
    private DeviceFacts? _factsCache;

    // ✅ log once per service start (so we can see EXACT payload + probe results)
    private bool _loggedOnce = false;
    private long? _lastWarnMs;
    private LinkErrorKind _lastWarnKind;
    private long _progressMs;
    private TimeSpan _lastDelay;
    private long? _outageStartMs;
    private readonly Random _rng = new();
    private readonly AgentRecon.LinkState _link;

    /// <summary>The server answered a heartbeat with something other than success.</summary>
    private sealed class ServerAnswerException : Exception
    {
        public int Status { get; }
        public string Body { get; }
        public ServerAnswerException(int status, string body) : base($"HTTP {status}") { Status = status; Body = body; }
    }

    private static readonly JsonSerializerOptions JsonOpts = new()
    {
        PropertyNamingPolicy = JsonNamingPolicy.CamelCase,
        DefaultIgnoreCondition = JsonIgnoreCondition.WhenWritingNull,
        WriteIndented = false
    };

    public HeartbeatService(
        ConfigService cfg,
        PinnedHttpClientFactory httpFactory,
        SystemInfoCollector sys,
        AgentRecon.LinkState link,
        ILogger<HeartbeatService> log)
    {
        _link = link;
        _cfg = cfg;
        _httpFactory = httpFactory;
        _sys = sys;
        _log = log;
    }

    private readonly AgentLiveness.BeatStats _stats = new(DateTimeOffset.UtcNow);
    private long NowMs => _mono.ElapsedMilliseconds;
    private IReadOnlyList<SessionInfo>? _lastSessions;
    private SystemInfoCollector.InteractiveUserProbe? _lastProbe;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        _progressMs = NowMs;
        _ = Task.Run(() => WatchdogAsync(stoppingToken), CancellationToken.None);

        while (!stoppingToken.IsCancellationRequested)
        {
            _progressMs = NowMs;
            var failedThisBeat = false;
            try
            {
                if (string.IsNullOrEmpty(_cfg.Current.AgentId) || string.IsNullOrEmpty(_cfg.Current.AgentKey))
                {
                    await Task.Delay(TimeSpan.FromSeconds(10), stoppingToken);
                    continue;
                }

                var interval = AgentRecon.ClampInterval(_cfg.Current.PollIntervals.HeartbeatSeconds);
                var late = _stats.LateMono(_lastDelay > TimeSpan.Zero ? _lastDelay : interval);
                if (late > AgentLiveness.LateWarnAfter.TotalSeconds)
                    _log.LogWarning("HEARTBEAT_LATE: this heartbeat ran {Late}s later than due. The agent process was suspended or blocked (machine asleep, a stuck call, or the clock changed).", late);

                var health = new AgentHealth { LateSec = late };

                // Refresh cached facts every hour (restart, antivirus and encryption state are in them). Time-boxed: a stuck WMI provider must
                // never stop the heartbeat, which is what keeps the device online.
                if (_factsCache is null || _factsCollectedMs is null || NowMs - _factsCollectedMs.Value > (long)TimeSpan.FromHours(1).TotalMilliseconds)
                {
                    var factsTask = _sys.CollectDeviceFactsAsync(stoppingToken);
                    if (await Task.WhenAny(factsTask, Task.Delay(AgentLiveness.FactsTimeout, stoppingToken)) == factsTask && factsTask.IsCompletedSuccessfully)
                    {
                        _factsCache = factsTask.Result;
                        _factsCollectedMs = NowMs;

                        // Safety cap: avoid sending overly large facts payloads
                        var factsJson = JsonSerializer.Serialize(_factsCache, JsonOpts);
                        if (factsJson.Length > 64 * 1024)
                        {
                            _log.LogWarning("Facts payload too large ({Len} chars). Skipping facts for this cycle.", factsJson.Length);
                            _factsCache = null;
                        }
                    }
                    else
                    {
                        health.FactsTimedOut = !factsTask.IsCompleted;
                        _log.LogWarning("Collecting device facts {Why}; sending the heartbeat without new facts and trying again in 10 minutes.",
                            factsTask.IsCompleted ? "failed: " + (factsTask.Exception?.GetBaseException().Message ?? "cancelled") : $"did not answer within {AgentLiveness.FactsTimeout.TotalSeconds:0} seconds");
                        _ = factsTask.ContinueWith(t => { _ = t.Exception; }, TaskContinuationOptions.OnlyOnFaulted);
                        _factsCollectedMs = NowMs - (long)TimeSpan.FromMinutes(50).TotalMilliseconds;
                    }
                }

                // Who is signed in, and the state of every session (active, locked, disconnected). Each lookup is time-boxed.
                var clock = System.Diagnostics.Stopwatch.StartNew();
                var sess = await AgentLiveness.BoundedAsync(SessionProbe.Read, AgentLiveness.ProbeTimeout, stoppingToken);
                var sessions = sess.Done && sess.Error is null ? sess.Value.Sessions : (_lastSessions?.ToList() ?? new List<SessionInfo>());
                if (sess.Done && sess.Error is null)
                {
                    health.ConsoleSessionId = sess.Value.ConsoleSessionId;
                    foreach (var line in AgentLiveness.DescribeChanges(_lastSessions, sessions)) _log.LogInformation("SESSION_CHANGE: {Change}", line);
                    _lastSessions = sessions;
                }
                else _log.LogWarning("Reading the session list {Why}; using the last known sessions.", sess.Done ? "failed: " + sess.Error?.Message : "did not answer in time");

                var probeRun = await AgentLiveness.BoundedAsync(SystemInfoCollector.GetInteractiveUserProbeSafe, AgentLiveness.ProbeTimeout, stoppingToken);
                SystemInfoCollector.InteractiveUserProbe probe;
                if (probeRun.Done && probeRun.Error is null && probeRun.Value is not null) { probe = probeRun.Value; _lastProbe = probe; }
                else
                {
                    health.ProbeTimedOut = !probeRun.Done;
                    _log.LogWarning("The signed-in user lookup (WTS and WMI) {Why}; using the last answer.", probeRun.Done ? "failed: " + probeRun.Error?.Message : "did not answer in time");
                    probe = _lastProbe ?? new SystemInfoCollector.InteractiveUserProbe(0xFFFFFFFF, null, null, null, null);
                }
                health.ProbeMs = (int)clock.ElapsedMilliseconds;

                health.Sessions = sessions;
                health.Unattended = AgentLiveness.IsUnattended(sessions);
                health.ConsecutiveFailures = _stats.ConsecutiveFailures;
                health.Beats = _stats.Beats;
                health.LastOkAt = _stats.LastOkAt?.ToString("o");
                health.LastErrorAt = _stats.LastErrorAt?.ToString("o");
                health.LastError = _stats.LastError;
                health.ServiceUptimeSec = _mono.ElapsedMilliseconds / 1000;
                health.LocalUtc = DateTimeOffset.UtcNow.ToString("o");
                var lastKind = _link.Snapshot(DateTimeOffset.UtcNow).LastErrorKind;
                health.LastErrorKind = lastKind != LinkErrorKind.None ? lastKind.ToString().ToLowerInvariant() : null;
                if (_outageStartMs is long outageStart) { health.OutageSec = (int)((NowMs - outageStart) / 1000); health.OutageFailures = _stats.ConsecutiveFailures; }
                // After failures the full report is the suspect: first without the device facts, then with nothing but who and where. A device
                // that is heard from, even thinly, is online, and the health block says what it had to leave out.
                var failures = _stats.ConsecutiveFailures;
                var serverRefused = failures > 0 && lastKind is LinkErrorKind.Rejected or LinkErrorKind.ServerError;
                var sendFacts = !(failures >= 2 && serverRefused);
                var sendHealth = !(failures >= 4 && serverRefused);
                health.Degraded = !sendFacts;

                // The user is still signed in while the screen is locked or the RDP session is disconnected. The console and WMI lookups can
                // say nobody then, so fall back to the session list.
                var interactiveUser = probe.ResultUser ?? "";
                if (string.IsNullOrEmpty(interactiveUser))
                    interactiveUser = sessions.Where(AgentLiveness.IsInteractive).OrderBy(x => x.State == "Active" ? 0 : 1).Select(x => x.User).FirstOrDefault(x => !string.IsNullOrWhiteSpace(x)) ?? "";

                using var http = _httpFactory.Create();
                var url = $"{_cfg.Current.ApiBaseUrl.TrimEnd('/')}/api/agent/ping";

                using var req = new HttpRequestMessage(HttpMethod.Post, url);
                req.Headers.Authorization =
                    new System.Net.Http.Headers.AuthenticationHeaderValue("Bearer", _cfg.Current.AgentKey);

                // IMPORTANT:
                // - We ALWAYS include "user" in payload (string), even if empty.
                // - Backend turns "" into null (your updateFacts does that).
                // - This prevents old wrong values like "HOSTNAME$" from sticking forever.
                var payload = new
                {
                    hostname = Environment.MachineName,
                    os = "windows",
                    arch = Environment.Is64BitOperatingSystem ? "x64" : "x86",
                    version = typeof(HeartbeatService).Assembly.GetName().Version?.ToString(3) ?? "1.0.0",
                    primaryIp = GetPrimaryIpv4(),
                    user = interactiveUser,

                    // device summary blob
                    facts = sendFacts ? _factsCache : null,

                    // what the agent itself is doing: session state, lateness, failures
                    agentHealth = sendHealth ? health : null
                };

                req.Content = JsonContent.Create(payload, options: JsonOpts);

                if (!_loggedOnce)
                {
                    _loggedOnce = true;
                    _log.LogInformation(
                        "INTERACTIVE_USER_PROBE: sessionId={SessionId} wtsUser='{WtsUser}' wtsDomain='{WtsDomain}' wmiUser='{WmiUser}' result='{Result}' sessions={Sessions}",
                        probe.ActiveSessionId, probe.WtsUser ?? "", probe.WtsDomain ?? "", probe.WmiUser ?? "", probe.ResultUser ?? "",
                        string.Join(";", sessions.Select(x => $"{x.Id}:{x.State}{(x.Locked == true ? ":locked" : "")}:{x.User}")));
                }

                using var resp = await http.SendAsync(req, stoppingToken);
                if (!resp.IsSuccessStatusCode)
                {
                    var text = "";
                    try { text = await resp.Content.ReadAsStringAsync(stoppingToken); } catch { /* the status is what matters */ }
                    throw new ServerAnswerException((int)resp.StatusCode, text);
                }
                if (_stats.ConsecutiveFailures > 0)
                {
                    var outage = _outageStartMs is long o ? (NowMs - o) / 1000 : 0;
                    _log.LogInformation("HEARTBEAT_RECOVERED: the server answered again after {Count} failed heartbeats over {Sec}s (last error: {Err}).", _stats.ConsecutiveFailures, outage, _stats.LastError);
                }
                _outageStartMs = null;
                _stats.Ok(DateTimeOffset.UtcNow);
                _link.Ok();
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                failedThisBeat = true;
                var err = ex is ServerAnswerException sa ? AgentRecon.Classify(null, sa.Status, sa.Body) : AgentRecon.Classify(ex, null);
                _outageStartMs ??= NowMs;
                _stats.Failed(DateTimeOffset.UtcNow, err.Text);
                _link.Failed(err);

                // A connection that failed may be dead, or point at a name that is no longer right: nothing from it is reused.
                if (err.ResetsConnections) _httpFactory.Reset(err.Kind.ToString());

                var delay = AgentRecon.NextDelay(_stats.ConsecutiveFailures, AgentRecon.ClampInterval(_cfg.Current.PollIntervals.HeartbeatSeconds), _rng.NextDouble);
                _link.RetryIn(delay);
                _lastDelay = delay;

                // Below warning level, a revoked token or an outage would be invisible in the log. The first failure of a kind is always logged,
                // then every five minutes, and each line says what the agent will do next.
                if (_lastWarnMs is null || err.Kind != _lastWarnKind || NowMs - _lastWarnMs.Value > (long)TimeSpan.FromMinutes(5).TotalMilliseconds)
                {
                    _lastWarnMs = NowMs;
                    _lastWarnKind = err.Kind;
                    _log.LogWarning("HEARTBEAT_RETRY: heartbeat failed ({Count} in a row, {Kind}): {Msg}. Local time is {Utc:o} UTC. Trying again in {Delay}s{Hint}.",
                        _stats.ConsecutiveFailures, err.Kind, err.Text, DateTimeOffset.UtcNow, (int)delay.TotalSeconds,
                        err.ServerAnswered ? "; from the second failure the report is sent with less in it" : "");
                }
            }

            if (!failedThisBeat) _lastDelay = AgentRecon.NextDelay(0, AgentRecon.ClampInterval(_cfg.Current.PollIntervals.HeartbeatSeconds), _rng.NextDouble);
            _progressMs = NowMs;
            await Task.Delay(_lastDelay > TimeSpan.Zero ? _lastDelay : TimeSpan.FromSeconds(30), stoppingToken);
        }
    }

    /// <summary>
    /// If the loop has not made progress for far longer than any wait or time box in it (a call stuck in native code that no timeout reaches),
    /// the process ends so that Windows restarts the service: it is registered to restart on failure. Every other fix here assumes the loop runs.
    /// </summary>
    private async Task WatchdogAsync(CancellationToken stop)
    {
        try
        {
            while (!stop.IsCancellationRequested)
            {
                await Task.Delay(TimeSpan.FromSeconds(30), stop);
                if (!AgentRecon.IsStuck(Volatile.Read(ref _progressMs), NowMs)) continue;
                _log.LogCritical("HEARTBEAT_STUCK: the heartbeat loop made no progress for {Min} minutes. Ending the process so the service manager restarts it.", (int)AgentRecon.StuckAfter.TotalMinutes);
                Serilog.Log.CloseAndFlush();
                Environment.Exit(1);
            }
        }
        catch (OperationCanceledException) { /* stopping */ }
    }

    private static string? GetPrimaryIpv4()
    {
        try
        {
            foreach (var ni in NetworkInterface.GetAllNetworkInterfaces())
            {
                if (ni.OperationalStatus != OperationalStatus.Up) continue;
                if (ni.NetworkInterfaceType == NetworkInterfaceType.Loopback) continue;

                var props = ni.GetIPProperties();
                foreach (var ua in props.UnicastAddresses)
                {
                    if (ua.Address.AddressFamily != AddressFamily.InterNetwork) continue;
                    var ip = ua.Address.ToString();
                    if (ip.StartsWith("169.254.")) continue; // APIPA
                    return ip;
                }
            }
        }
        catch
        {
            // ignore
        }

        return null;
    }
}
