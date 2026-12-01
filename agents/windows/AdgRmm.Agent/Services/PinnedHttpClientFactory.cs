using System.Net.Security;
using System.Security.Cryptography.X509Certificates;
using System.Security.Cryptography;
using Microsoft.Extensions.Logging;
using AdgRmm.Agent.Models;

namespace AdgRmm.Agent.Services;

public sealed class PinnedHttpClientFactory
{
    private readonly AgentConfig _cfg;
    private readonly ILogger<PinnedHttpClientFactory> _log;

    // One handler for the agent's lifetime. Creating one per request leaks sockets.
    private SocketsHttpHandler? _handler;
    private readonly object _handlerLock = new();

    public PinnedHttpClientFactory(ConfigService config, ILogger<PinnedHttpClientFactory> log)
    {
        _cfg = config.Current;
        _log = log;
    }

    /// <summary>
    /// Throws away every pooled connection and starts over with a new handler, so nothing from before a network loss is reused: a dead socket,
    /// a resolved name that is no longer right, a failed handshake's state. Calls already in flight finish on the old handler, which is
    /// disposed a little later.
    /// </summary>
    public void Reset(string why)
    {
        SocketsHttpHandler? old;
        lock (_handlerLock) { old = _handler; _handler = null; }
        if (old is null) return;
        _log.LogInformation("HTTP_RESET: dropping all pooled connections ({Why}).", why);
        _ = Task.Delay(TimeSpan.FromMinutes(2)).ContinueWith(_ => { try { old.Dispose(); } catch { /* already gone */ } });
    }

    public HttpClient Create()
    {
        lock (_handlerLock)
        {
            if (_handler is null)
            {
                // Pooled connections are retired after a minute idle and five minutes in all. A connection that died silently (a network
                // adapter that powered down, a router that dropped the state) is then never reused, so the next request opens a fresh one
                // instead of waiting out its timeout on a dead socket.
                _handler = new SocketsHttpHandler
                {
                    PooledConnectionIdleTimeout = TimeSpan.FromMinutes(1),
                    PooledConnectionLifetime = TimeSpan.FromMinutes(5),
                    ConnectTimeout = TimeSpan.FromSeconds(15),
                };
                if (_cfg.Security.EnableCertPinning && _cfg.Security.PinnedSpkiSha256.Length > 0)
                {
                    _handler.SslOptions.RemoteCertificateValidationCallback = (_, cert, chain, errors) =>
                        ValidatePin(null!, cert as X509Certificate2 ?? (cert is null ? null : new X509Certificate2(cert)), chain, errors);
                }
            }
        }

        var http = new HttpClient(_handler, disposeHandler: false)
        {
            Timeout = TimeSpan.FromSeconds(30)
        };
        return http;
    }

    private bool ValidatePin(HttpRequestMessage _, X509Certificate2? cert, X509Chain? __, SslPolicyErrors errors)
    {
        if (cert is null) return false;
        if (errors != SslPolicyErrors.None)
        {
            _log.LogWarning("TLS policy errors: {errors}", errors);
        }

        try
        {
            byte[] spki;
            using var rsa = cert.GetRSAPublicKey();
            if (rsa is not null)
            {
                spki = rsa.ExportSubjectPublicKeyInfo();
            }
            else
            {
                using var ecdsa = cert.GetECDsaPublicKey();
                if (ecdsa is not null)
                    spki = ecdsa.ExportSubjectPublicKeyInfo();
                else
                    spki = cert.PublicKey.EncodedKeyValue.RawData;
            }

            var hash = SHA256.HashData(spki);
            var b64 = "sha256/" + Convert.ToBase64String(hash);

            var ok = _cfg.Security.PinnedSpkiSha256.Contains(b64, StringComparer.Ordinal);
            if (!ok) _log.LogError("Cert pin mismatch. Got {b64}", b64);
            return ok;
        }
        catch (Exception ex)
        {
            _log.LogError(ex, "Pin validation failed");
            return false;
        }
    }
}
