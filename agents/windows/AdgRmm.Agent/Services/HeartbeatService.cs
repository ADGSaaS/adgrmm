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

    // Facts are not changing every minute; refresh periodically.
    private DateTimeOffset _factsLastCollected = DateTimeOffset.MinValue;
    private DeviceFacts? _factsCache;

    // ✅ log once per service start (so we can see EXACT payload + probe results)
    private bool _loggedOnce = false;
    private DateTimeOffset _lastHeartbeatWarning = DateTimeOffset.MinValue;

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
        ILogger<HeartbeatService> log)
    {
        _cfg = cfg;
        _httpFactory = httpFactory;
        _sys = sys;
        _log = log;
    }

    private readonly AgentLiveness.BeatStats _stats = new(DateTimeOffset.UtcNow);
    private IReadOnlyList<SessionInfo>? _lastSessions;
    private SystemInfoCollector.InteractiveUserProbe? _lastProbe;

    protected override async Task ExecuteAsync(CancellationToken stoppingToken)
    {
        while (!stoppingToken.IsCancellationRequested)
        {
            try
            {
                if (string.IsNullOrEmpty(_cfg.Current.AgentId) || string.IsNullOrEmpty(_cfg.Current.AgentKey))
                {
                    await Task.Delay(TimeSpan.FromSeconds(10), stoppingToken);
                    continue;
                }

                var interval = TimeSpan.FromSeconds(_cfg.Current.PollIntervals.HeartbeatSeconds);
                var late = _stats.Late(DateTimeOffset.UtcNow, interval);
                if (late > AgentLiveness.LateWarnAfter.TotalSeconds)
                    _log.LogWarning("HEARTBEAT_LATE: this heartbeat ran {Late}s later than due. The agent process was suspended or blocked (machine asleep, a stuck call, or the clock changed).", late);

                var health = new AgentHealth { LateSec = late };

                // Refresh cached facts every hour (restart, antivirus and encryption state are in them). Time-boxed: a stuck WMI provider must
                // never stop the heartbeat, which is what keeps the device online.
                if (_factsCache is null || (DateTimeOffset.UtcNow - _factsLastCollected) > TimeSpan.FromHours(1))
                {
                    var factsTask = _sys.CollectDeviceFactsAsync(stoppingToken);
                    if (await Task.WhenAny(factsTask, Task.Delay(AgentLiveness.FactsTimeout, stoppingToken)) == factsTask && factsTask.IsCompletedSuccessfully)
                    {
                        _factsCache = factsTask.Result;
                        _factsLastCollected = DateTimeOffset.UtcNow;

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
                        _factsLastCollected = DateTimeOffset.UtcNow - TimeSpan.FromMinutes(50);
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
                health.ServiceUptimeSec = _stats.UptimeSec(DateTimeOffset.UtcNow);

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
                    facts = _factsCache,

                    // what the agent itself is doing: session state, lateness, failures
                    agentHealth = health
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

                var resp = await http.SendAsync(req, stoppingToken);
                resp.EnsureSuccessStatusCode();
                if (_stats.ConsecutiveFailures > 0)
                    _log.LogInformation("HEARTBEAT_RECOVERED: the server answered again after {Count} failed heartbeats (last error: {Err}).", _stats.ConsecutiveFailures, _stats.LastError);
                _stats.Ok(DateTimeOffset.UtcNow);
            }
            catch (OperationCanceledException) when (stoppingToken.IsCancellationRequested)
            {
                return;
            }
            catch (Exception ex)
            {
                _stats.Failed(DateTimeOffset.UtcNow, ex.Message);
                // Below warning level, a revoked token or an outage would be invisible in the log.
                if (DateTimeOffset.UtcNow - _lastHeartbeatWarning > TimeSpan.FromMinutes(5))
                {
                    _lastHeartbeatWarning = DateTimeOffset.UtcNow;
                    _log.LogWarning("Heartbeat failed ({Count} in a row): {Msg}", _stats.ConsecutiveFailures, ex.Message);
                }
            }

            await Task.Delay(TimeSpan.FromSeconds(_cfg.Current.PollIntervals.HeartbeatSeconds), stoppingToken);
        }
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
