// AdgRmm.Agent/Services/ServiceRestarter.cs
//
// Restarts the agent service from outside it: `AdgRmm.Agent.exe --restart-service <pid>`. The service starts this as a separate process
// (the tray's "Restart Agent" asks the service to), because the process being stopped cannot also do the starting.
// A service that is stuck and does not stop within the time is killed, and then started: a wedged agent is the case this exists for.
using System.Diagnostics;
using System.ServiceProcess;

namespace AdgRmm.Agent.Services;

internal static class ServiceRestarter
{
    private const string ServiceName = "AdgRmmAgent";

    public static int Run(int servicePid)
    {
        var log = OpenLog();
        void Say(string m) { try { log?.WriteLine($"{DateTimeOffset.Now:u} {m}"); log?.Flush(); } catch { /* nowhere to write */ } }
        try
        {
            Say($"RESTART: restarting service {ServiceName} (process {servicePid}).");
            // let the answer to the tray get out before the pipe goes away
            Thread.Sleep(2000);
            using var sc = new ServiceController(ServiceName);
            sc.Refresh();
            if (sc.Status != ServiceControllerStatus.Stopped)
            {
                try { if (sc.Status != ServiceControllerStatus.StopPending) sc.Stop(); }
                catch (Exception e) { Say($"RESTART: stop request failed: {e.Message}"); }
                try { sc.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(30)); }
                catch (System.ServiceProcess.TimeoutException)
                {
                    Say("RESTART: the service did not stop in 30 seconds; ending its process.");
                    KillProcess(servicePid, Say);
                    // the service control manager notices the process is gone
                    try { sc.WaitForStatus(ServiceControllerStatus.Stopped, TimeSpan.FromSeconds(20)); } catch { /* start below tells */ }
                }
            }

            for (var attempt = 1; attempt <= 4; attempt++)
            {
                try
                {
                    sc.Refresh();
                    if (sc.Status == ServiceControllerStatus.Running) { Say("RESTART: the service is running."); return 0; }
                    if (sc.Status == ServiceControllerStatus.Stopped) sc.Start();
                    sc.WaitForStatus(ServiceControllerStatus.Running, TimeSpan.FromSeconds(30));
                    Say("RESTART: the service is running.");
                    return 0;
                }
                catch (Exception e)
                {
                    Say($"RESTART: start attempt {attempt} failed: {e.Message}");
                    Thread.Sleep(5000);
                }
            }
            Say("RESTART: the service could not be started. Start it from Services (services.msc) as an administrator.");
            return 1;
        }
        catch (Exception e)
        {
            Say($"RESTART: failed: {e}");
            return 1;
        }
        finally { log?.Dispose(); }
    }

    private static void KillProcess(int pid, Action<string> say)
    {
        try
        {
            using var p = Process.GetProcessById(pid);
            // only the agent's own process: the pid came from a request, so it is checked against the service's
            if (!string.Equals(p.ProcessName, Path.GetFileNameWithoutExtension(Environment.ProcessPath ?? ""), StringComparison.OrdinalIgnoreCase)) { say("RESTART: that process is not the agent; not ending it."); return; }
            p.Kill(entireProcessTree: false);
            p.WaitForExit(10_000);
        }
        catch (ArgumentException) { /* already gone */ }
        catch (Exception e) { say($"RESTART: could not end the process: {e.Message}"); }
    }

    private static StreamWriter? OpenLog()
    {
        try
        {
            var dir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.CommonApplicationData), "AdgRmm", "Logs");
            Directory.CreateDirectory(dir);
            return new StreamWriter(new FileStream(Path.Combine(dir, "restart.log"), FileMode.Append, FileAccess.Write, FileShare.ReadWrite));
        }
        catch { return null; }
    }
}
