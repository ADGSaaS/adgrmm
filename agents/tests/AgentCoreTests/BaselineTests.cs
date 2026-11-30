using System.Text.Json;
using AdgRmm.Agent.Shared;

/// <summary>
/// Security baseline profiles: the judging against the vectors shared with the backend, the read-only probe plumbing (a probe that throws
/// is an unreadable check, an unknown command is refused), the scoring and the profile file reader. No machine state is read or changed.
/// </summary>
static class BaselineTests
{
    sealed class FakeProbes : IBaselineProbes
    {
        public List<string> Calls = new();
        public BaselineObservation ReadRegistry(string path, string name) { Calls.Add($"reg {path}|{name}"); return name == "Boom" ? throw new InvalidOperationException("denied") : BaselineObservation.Ok("1"); }
        public BaselineObservation ReadSecurityPolicy(string setting) { Calls.Add($"sec {setting}"); return BaselineObservation.Ok("14"); }
        public BaselineObservation ReadAuditPolicy(string sub) { Calls.Add($"aud {sub}"); return BaselineObservation.Ok("Success and Failure"); }
        public BaselineObservation ReadService(string name, string field) { Calls.Add($"svc {name}|{field}"); return BaselineObservation.Absent(); }
        public BaselineObservation ReadFirewall(string profile, string prop) { Calls.Add($"fw {profile}|{prop}"); return BaselineObservation.Ok("True"); }
        public BaselineObservation ReadFeature(string name) { Calls.Add($"feat {name}"); return BaselineObservation.Ok("Disabled"); }
        public BaselineObservation ReadCommand(string id) { Calls.Add($"cmd {id}"); return BaselineObservation.Ok("On"); }
    }

    static BaselineExpect Expect(JsonElement e) => e.Deserialize<BaselineExpect>(new JsonSerializerOptions { PropertyNameCaseInsensitive = true })!;

    const string ProfileJson = """
        { "checks": [
          { "id": "r", "type": "registry", "severity": "high", "params": { "path": "HKLM\\SOFTWARE\\X", "name": "V" }, "expect": { "op": "eq", "value": 1 } },
          { "id": "s", "type": "secpol", "severity": "medium", "params": { "setting": "MinimumPasswordLength" }, "expect": { "op": "range", "min": 14 } },
          { "id": "a", "type": "auditpol", "severity": "low", "params": { "subcategory": "Logon" }, "expect": { "op": "eq", "value": "Success and Failure" } },
          { "id": "v", "type": "service", "severity": "low", "params": { "name": "Spooler", "field": "start" }, "expect": { "op": "eq", "value": "Disabled" }, "absentIs": "pass" },
          { "id": "f", "type": "firewall", "severity": "critical", "params": { "profile": "public", "property": "Enabled" }, "expect": { "op": "eq", "value": "True" } },
          { "id": "e", "type": "feature", "severity": "medium", "params": { "name": "SMB1Protocol" }, "expect": { "op": "eq", "value": "Disabled" } },
          { "id": "c", "type": "command", "severity": "medium", "params": { "id": "bitlocker-os-protection" }, "expect": { "op": "eq", "value": "On" } },
          { "id": "x", "type": "command", "severity": "medium", "params": { "id": "calc.exe" }, "expect": { "op": "eq", "value": "On" } },
          { "id": "b", "type": "registry", "severity": "low", "params": { "path": "HKLM\\SOFTWARE\\X", "name": "Boom" }, "expect": { "op": "eq", "value": 1 } }
        ] }
        """;

    public static Task Run(Action<string, bool> Check)
    {
        var vectors = JsonDocument.Parse(File.ReadAllText(Path.Combine(AppContext.BaseDirectory, "samples", "baseline-vectors.json"))).RootElement;

        var meets = vectors.GetProperty("meets").EnumerateArray().ToList();
        var bad = meets.Where(v => BaselineEvaluation.Meets(Expect(v.GetProperty("expect")), v.GetProperty("actual").GetString()!) != v.GetProperty("meets").GetBoolean()).Select(v => v.GetRawText()).ToList();
        Check($"baseline: all {meets.Count} shared judging vectors agree with the backend{(bad.Count > 0 ? " (first miss: " + bad[0] + ")" : "")}", bad.Count == 0);

        var outcomes = vectors.GetProperty("outcomes").EnumerateArray().ToList();
        var badOut = new List<string>();
        foreach (var v in outcomes)
        {
            var c = v.GetProperty("check");
            var check = new BaselineCheck { Id = "t", Expect = Expect(c.GetProperty("expect")), AbsentIs = c.TryGetProperty("absentIs", out var a) ? a.GetString() : null };
            var o = v.GetProperty("obs");
            var s = o.GetProperty("s").GetString()!;
            var obs = new BaselineObservation(s, o.TryGetProperty("v", out var val) && val.ValueKind != JsonValueKind.Null ? val.GetString() : null, o.TryGetProperty("d", out var d) ? d.GetString() : null);
            if (BaselineEvaluation.Evaluate(check, obs).Result != v.GetProperty("result").GetString()) badOut.Add(v.GetRawText());
        }
        Check($"baseline: all {outcomes.Count} shared outcome vectors agree (absent, error, empty)", badOut.Count == 0);
        Check("baseline: no observation at all is unknown, never a failure", BaselineEvaluation.Evaluate(new BaselineCheck { Id = "x" }, null).Result == "unknown");

        var probes = new FakeProbes();
        var checks = BaselineEvaluation.ParseChecks(ProfileJson);
        var (outs, score) = BaselineEvaluation.Run(checks, probes);
        string R(string id) => outs.Single(o => o.Id == id).Result;
        Check("baseline: the profile file is read into checks with their parameters", checks.Count == 9 && checks[0].Params["path"] == @"HKLM\SOFTWARE\X" && checks[3].AbsentIs == "pass");
        Check("baseline: each check type is read through its own probe", probes.Calls.Count == 8 && probes.Calls.Contains("sec MinimumPasswordLength") && probes.Calls.Contains("aud Logon") && probes.Calls.Contains("svc Spooler|start") && probes.Calls.Contains("fw public|Enabled") && probes.Calls.Contains("feat SMB1Protocol") && probes.Calls.Contains("cmd bitlocker-os-protection"));
        Check("baseline: results of the fake machine", R("r") == "pass" && R("s") == "pass" && R("a") == "pass" && R("v") == "pass" && R("f") == "pass" && R("e") == "pass" && R("c") == "pass");
        Check("baseline: a command that is not in the fixed list is refused and never reaches the probes", R("x") == "unknown" && !probes.Calls.Any(c => c.Contains("calc")));
        Check("baseline: a probe that throws makes the check unreadable, not failed", R("b") == "unknown");
        Check("baseline: the score leaves unreadable checks out (all readable ones passed)", score == 100);

        BaselineCheck K(string sev) => new() { Id = sev, Severity = sev };
        var scored = new List<(BaselineCheck, BaselineOutcome)>
        {
            (K("critical"), new("a", "pass", "1", "")), (K("low"), new("b", "fail", "0", "")), (K("high"), new("c", "unknown", null, "")), (K("medium"), new("d", "pass", "1", "")), (K("medium"), new("e", "not_applicable", null, "")),
        };
        Check("baseline: score is the weighted pass share (11 of 12 is 92)", BaselineEvaluation.Score(scored) == 92);
        Check("baseline: nothing readable means no score", BaselineEvaluation.Score(new List<(BaselineCheck, BaselineOutcome)> { (K("low"), new("a", "unknown", null, "")) }) is null);
        Check("baseline: grades match the backend", new[] { (100, "A"), (90, "A"), (89, "B"), (80, "B"), (79, "C"), (70, "C"), (69, "D"), (60, "D"), (59, "F") }.All(t => BaselineEvaluation.Grade(t.Item1) == t.Item2));
        return Task.CompletedTask;
    }
}
