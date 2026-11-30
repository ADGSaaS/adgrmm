using System.Globalization;
using System.Text.Json;
using System.Text.RegularExpressions;

namespace AdgRmm.Agent.Shared;

// Security baseline profiles, agent side. A profile is data: a list of checks, each naming what to READ and the value expected.
// This file holds the platform-neutral part: the check model, the read-only probe interface and the judging. It mirrors the
// backend's profile.core.ts exactly (both are tested against the same vectors in samples/baseline-vectors.json), so a result
// means the same wherever it was judged. Nothing here writes to the machine: IBaselineProbes only has reads.

public sealed class BaselineExpect
{
    public string Op { get; set; } = "";
    public JsonElement Value { get; set; }
    public double? Min { get; set; }
    public double? Max { get; set; }
}

public sealed class BaselineCheck
{
    public string Id { get; set; } = "";
    public string Type { get; set; } = "";
    public string Severity { get; set; } = "medium";
    public Dictionary<string, string> Params { get; set; } = new();
    public BaselineExpect Expect { get; set; } = new();
    /// <summary>"pass", "fail" (default) or "not_applicable": what it means when the setting is not present.</summary>
    public string? AbsentIs { get; set; }
}

/// <summary>What was found for one check: Ok with a value, Absent (not configured) or Error (could not be read).</summary>
public readonly record struct BaselineObservation(string State, string? Value, string? Detail = null)
{
    public static BaselineObservation Ok(string? value) => new("ok", value);
    public static BaselineObservation Absent() => new("absent", null);
    public static BaselineObservation Error(string detail) => new("error", null, detail);
}

/// <summary>Read-only measurements for the check types. Implementations must not change the machine.</summary>
public interface IBaselineProbes
{
    BaselineObservation ReadRegistry(string path, string name);
    BaselineObservation ReadSecurityPolicy(string setting);
    BaselineObservation ReadAuditPolicy(string subcategory);
    BaselineObservation ReadService(string name, string field);
    BaselineObservation ReadFirewall(string profile, string property);
    BaselineObservation ReadFeature(string name);
    /// <summary>One of the fixed read-only commands (never text from a profile).</summary>
    BaselineObservation ReadCommand(string id);
}

public readonly record struct BaselineOutcome(string Id, string Result, string? Actual, string Detail);

public static class BaselineEvaluation
{
    public static readonly string[] CommandIds = { "bitlocker-os-protection", "tpm-ready", "secure-boot", "local-admin-count", "defender-realtime", "firewall-service" };

    public static readonly Dictionary<string, int> SeverityWeight = new() { ["critical"] = 8, ["high"] = 5, ["medium"] = 3, ["low"] = 1 };

    static string Norm(string s) => s.Trim().ToLowerInvariant();

    static bool TryNumber(string s, out double n) =>
        double.TryParse(s.Trim(), NumberStyles.Float, CultureInfo.InvariantCulture, out n) && !double.IsNaN(n) && !double.IsInfinity(n) && s.Trim().Length > 0;

    static string Text(JsonElement v) => v.ValueKind switch
    {
        JsonValueKind.String => v.GetString() ?? "",
        JsonValueKind.True => "true",
        JsonValueKind.False => "false",
        _ => v.GetRawText(),
    };

    static bool Same(string actual, JsonElement expected)
    {
        // A boolean expectation is compared as text, never as the number 1 or 0 (as in the backend).
        if (expected.ValueKind is JsonValueKind.True or JsonValueKind.False) return Norm(actual) == Norm(Text(expected));
        if (expected.ValueKind == JsonValueKind.Number && TryNumber(actual, out var a)) return a == expected.GetDouble();
        return Norm(actual) == Norm(Text(expected));
    }

    /// <summary>Whether a value read from the device meets the expectation.</summary>
    public static bool Meets(BaselineExpect e, string actual)
    {
        switch (e.Op)
        {
            case "eq": return Same(actual, e.Value);
            case "ne": return !Same(actual, e.Value);
            case "in": return e.Value.ValueKind == JsonValueKind.Array && e.Value.EnumerateArray().Any(x => Same(actual, x));
            case "notin": return e.Value.ValueKind == JsonValueKind.Array && !e.Value.EnumerateArray().Any(x => Same(actual, x));
            case "range":
                if (!TryNumber(actual, out var n)) return false;
                return (e.Min is null || n >= e.Min) && (e.Max is null || n <= e.Max);
            case "contains": return Norm(actual).Contains(Norm(Text(e.Value)));
            case "matches":
                try
                {
                    var text = actual.Length > 4000 ? actual[..4000] : actual;
                    return Regex.IsMatch(text, Text(e.Value), RegexOptions.IgnoreCase, TimeSpan.FromSeconds(1));
                }
                catch (ArgumentException) { return false; }
                catch (RegexMatchTimeoutException) { return false; }
            default: return false;
        }
    }

    public static BaselineOutcome Evaluate(BaselineCheck c, BaselineObservation? obs)
    {
        if (obs is null) return new(c.Id, "unknown", null, "The device did not report this setting.");
        var o = obs.Value;
        if (o.State == "error") return new(c.Id, "unknown", null, "Could not be read" + (string.IsNullOrEmpty(o.Detail) ? "." : $": {o.Detail}"));
        if (o.State == "absent")
        {
            var how = c.AbsentIs ?? "fail";
            return new(c.Id, how == "pass" ? "pass" : how == "fail" ? "fail" : "not_applicable", null, "The setting is not configured on this device.");
        }
        if (o.Value is null) return new(c.Id, "unknown", null, "The value was empty.");
        var ok = Meets(c.Expect, o.Value);
        return new(c.Id, ok ? "pass" : "fail", o.Value, ok ? $"Value {o.Value}." : $"Value {o.Value}.");
    }

    /// <summary>Reads one check with the probes. A probe that throws is reported as an unreadable check, never as a failure.</summary>
    public static BaselineObservation Read(BaselineCheck c, IBaselineProbes probes)
    {
        string P(string k) => c.Params.TryGetValue(k, out var v) ? v : "";
        try
        {
            return c.Type switch
            {
                "registry" => probes.ReadRegistry(P("path"), P("name")),
                "secpol" => probes.ReadSecurityPolicy(P("setting")),
                "auditpol" => probes.ReadAuditPolicy(P("subcategory")),
                "service" => probes.ReadService(P("name"), P("field")),
                "firewall" => probes.ReadFirewall(P("profile"), P("property")),
                "feature" => probes.ReadFeature(P("name")),
                "command" when CommandIds.Contains(P("id")) => probes.ReadCommand(P("id")),
                "command" => BaselineObservation.Error("Unknown command"),
                _ => BaselineObservation.Error("Unknown check type"),
            };
        }
        catch (Exception e) { return BaselineObservation.Error(e.Message); }
    }

    /// <summary>Weighted share of passed checks among pass + fail (unknown and not-applicable are left out), or null with nothing readable.</summary>
    public static int? Score(IEnumerable<(BaselineCheck Check, BaselineOutcome Outcome)> results)
    {
        double pass = 0, fail = 0;
        foreach (var (c, o) in results)
        {
            var w = SeverityWeight.TryGetValue(c.Severity, out var x) ? x : 3;
            if (o.Result == "pass") pass += w;
            else if (o.Result == "fail") fail += w;
        }
        return pass + fail == 0 ? null : (int)Math.Round(100.0 * pass / (pass + fail), MidpointRounding.AwayFromZero);
    }

    public static string Grade(int score) => score >= 90 ? "A" : score >= 80 ? "B" : score >= 70 ? "C" : score >= 60 ? "D" : "F";

    static readonly JsonSerializerOptions Json = new() { PropertyNameCaseInsensitive = true };

    /// <summary>Reads a profile's checks from the profile JSON the backend holds (the same file format as an imported profile).</summary>
    public static List<BaselineCheck> ParseChecks(string profileJson)
    {
        using var doc = JsonDocument.Parse(profileJson);
        var list = new List<BaselineCheck>();
        foreach (var c in doc.RootElement.GetProperty("checks").EnumerateArray())
        {
            var check = new BaselineCheck
            {
                Id = c.GetProperty("id").GetString() ?? "",
                Type = c.GetProperty("type").GetString() ?? "",
                Severity = c.TryGetProperty("severity", out var sv) ? sv.GetString() ?? "medium" : "medium",
                AbsentIs = c.TryGetProperty("absentIs", out var ai) ? ai.GetString() : null,
                Expect = c.GetProperty("expect").Deserialize<BaselineExpect>(Json) ?? new(),
            };
            foreach (var p in c.GetProperty("params").EnumerateObject()) check.Params[p.Name] = p.Value.GetString() ?? "";
            list.Add(check);
        }
        return list;
    }

    /// <summary>Reads every check of a profile with the probes and judges it.</summary>
    public static (List<BaselineOutcome> Outcomes, int? Score) Run(IReadOnlyList<BaselineCheck> checks, IBaselineProbes probes)
    {
        var results = checks.Select(c => (Check: c, Outcome: Evaluate(c, Read(c, probes)))).ToList();
        return (results.Select(r => r.Outcome).ToList(), Score(results));
    }
}
