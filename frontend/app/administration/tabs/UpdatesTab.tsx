"use client";

// Administration > Updates: which version is installed, whether a newer stable release exists, its notes, "Check now" and "Upgrade now".
// The server looks for new releases on its own (GitHub Releases, or the release server the install came from; see the note below).
// "Upgrade now" does not run anything in this page: it asks a small helper on the server, which takes a database backup, installs the
// new version through the installer and goes back by itself if it does not start. This page then follows the progress, and keeps
// following when the server restarts.
import * as React from "react";
import { ArrowUpCircle, CheckCircle2, Copy, Loader2, RefreshCw, RotateCw, XCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { SafeNotes } from "@/components/safe-notes";
import { jfetch } from "@/lib/api";
import { hasPerm } from "@/lib/permissions";
import { refreshUpdateBanner } from "@/lib/updates";
import { useMe } from "@/lib/use-me";
import { Pill, messageOf } from "../platform-common";
import { ADMIN_SELECT, AdminNote, AdminSection, AdminTab, AdminTabHeader, AdminToggle } from "../tab-layout";
import type { ToastFn } from "../types";

type Run = { id: string; kind: "manual" | "auto"; requestedAt: string; requestedBy: string | null; fromVersion: string; toVersion: string; outcome: string; finishedAt: string | null; rolledBack: boolean | null; message: string | null };
type Status = {
    now: string;
    demo: boolean;
    current: { version: string; official: boolean };
    check: { enabled: boolean; settingOn: boolean; envOff: boolean; checkedAt: string | null; ok: boolean; error: string | null; source: string; nextCheckAt: string | null };
    latest: { version: string; name: string; publishedAt: string | null; notes: string; url: string | null } | null;
    updateAvailable: boolean;
    helper: { installed: boolean; reason: string; helperVersion: number | null; installCommand: string };
    commands: { installHelper: string; manualUpgrade: string };
    canUpgrade: boolean;
    settings: { autoUpgrade: boolean; autoScope: "patch" | "minor" | "all"; windowStartHour: number; windowEndHour: number; windowDays: number[]; updatedAt: string | null; updatedBy: string | null };
    server: { timeZone: string; offsetMinutes: number };
    upgrade: { state: "idle" | "requested" | "running" | "succeeded" | "failed"; phase: string | null; targetVersion: string | null; fromVersion: string | null; startedAt: string | null; finishedAt: string | null; message: string | null; rolledBack: boolean | null; logTail: string[] };
    history: Run[];
};

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const STEPS: Array<{ key: string; label: string; phases: string[] }> = [
    { key: "requested", label: "Request sent to the server's helper", phases: [] },
    { key: "checking", label: "Checking that the release is real and stable", phases: ["validating", "checking-release", "starting"] },
    { key: "downloading", label: "Downloading and checking the new version", phases: ["downloading"] },
    { key: "backing-up", label: "Backing up the database", phases: ["backing-up"] },
    { key: "installing", label: "Installing and restarting", phases: ["installing", "rolling-back"] },
    { key: "done", label: "Finished", phases: ["done"] },
];
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");
const hourLabel = (h: number) => `${String(h).padStart(2, "0")}:00`;

function stepIndex(u: Status["upgrade"]): number {
    if (u.state === "requested") return 0;
    if (u.state === "succeeded") return STEPS.length - 1;
    const i = STEPS.findIndex((s) => s.phases.includes(u.phase ?? ""));
    return i < 0 ? 1 : i;
}

function CopyLine({ text, push }: { text: string; push: ToastFn }) {
    return (
        <div className="flex items-center gap-2">
            <code className="min-w-0 flex-1 overflow-x-auto whitespace-nowrap rounded-md border bg-muted/50 px-3 py-2 text-sm" data-testid="update-command">{text}</code>
            <Button type="button" size="sm" variant="outline" onClick={() => { void navigator.clipboard?.writeText(text).then(() => push({ title: "Copied", kind: "success" })).catch(() => push({ title: "Could not copy; select the command and copy it", kind: "warning" })); }}>
                <Copy className="mr-1.5 h-3.5 w-3.5" aria-hidden /> Copy
            </Button>
        </div>
    );
}

export default function UpdatesTab({ push }: { push: ToastFn }) {
    const { user } = useMe();
    const canChange = hasPerm(user?.permissions, "settings.write");
    const canUpgradePerm = hasPerm(user?.permissions, "system.upgrade");

    const [data, setData] = React.useState<Status | null>(null);
    // Managed mode: the provider upgrades this console, so the page only explains that (the server answers {managed: true, version}).
    const [managed, setManaged] = React.useState<{ version: string } | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState<"check" | "upgrade" | "settings" | null>(null);
    const [confirmOpen, setConfirmOpen] = React.useState(false);
    const [watching, setWatching] = React.useState(false);
    const [offline, setOffline] = React.useState<{ since: number; tries: number } | null>(null);
    const startVersion = React.useRef<string | null>(null);
    const lastState = React.useRef<string | null>(null);
    const [form, setForm] = React.useState<Status["settings"] | null>(null);
    const [dirty, setDirty] = React.useState(false);

    const dirtyRef = React.useRef(false);
    const apply = React.useCallback((s: Status) => {
        setData(s);
        if (startVersion.current === null) startVersion.current = s.current.version;
        setForm((cur) => (cur && dirtyRef.current ? cur : s.settings));
    }, []);
    React.useEffect(() => { dirtyRef.current = dirty; }, [dirty]);

    const load = React.useCallback(async (): Promise<Status | null> => {
        try {
            const s = await jfetch<Status | { managed: true; version: string }>("/api/admin/updates");
            if ((s as { managed?: boolean }).managed === true) { setManaged({ version: String((s as { version?: string }).version ?? "") }); setError(null); setOffline(null); return null; }
            apply(s as Status);
            setError(null);
            setOffline(null);
            return s as Status;
        } catch (e) {
            // While an upgrade runs the server restarts: not being able to reach it is expected, so keep asking.
            setOffline((o) => ({ since: o?.since ?? Date.now(), tries: (o?.tries ?? 0) + 1 }));
            setError(messageOf(e));
            return null;
        }
    }, [apply]);
    React.useEffect(() => { void load(); }, [load]);

    const active = data?.upgrade.state === "requested" || data?.upgrade.state === "running" || watching;
    React.useEffect(() => {
        if (!active) return;
        const t = window.setInterval(() => { void load(); }, 2500);
        return () => window.clearInterval(t);
    }, [active, load]);

    // The end of an upgrade: say so once, and refresh the banner.
    React.useEffect(() => {
        const st = data?.upgrade.state ?? null;
        const before = lastState.current;
        lastState.current = st;
        if (!st || !before || before === st) return;
        if ((before === "requested" || before === "running") && (st === "succeeded" || st === "failed")) {
            setWatching(false);
            void refreshUpdateBanner();
            if (st === "succeeded") push({ title: `ADG RMM is now ${data?.current.version}`, desc: "The upgrade finished.", kind: "success" });
            else push({ title: "The upgrade did not finish", desc: data?.upgrade.message ?? "See the log below.", kind: "destructive" });
        }
    }, [data, push]);
    // Stop watching a request that never shows up (the server did not come back for a long time).
    React.useEffect(() => {
        if (watching && offline && Date.now() - offline.since > 20 * 60_000) setWatching(false);
    }, [watching, offline]);

    const checkNow = async () => {
        setBusy("check");
        try {
            const r = await jfetch<{ checked: boolean; reason?: string; status: Status }>("/api/admin/updates/check", { method: "POST", body: {} });
            apply(r.status);
            void refreshUpdateBanner();
            if (!r.checked && r.reason) push({ title: r.reason, kind: "default" });
            else if (r.status.check.ok) push({ title: r.status.updateAvailable ? `ADG RMM ${r.status.latest?.version} is available` : "You are up to date", kind: "success" });
            else push({ title: "Could not check", desc: r.status.check.error ?? undefined, kind: "warning" });
        } catch (e) { push({ title: "Could not check for updates", desc: messageOf(e), kind: "destructive" }); }
        finally { setBusy(null); }
    };

    const upgrade = async () => {
        if (!data?.latest) return;
        setBusy("upgrade");
        try {
            const r = await jfetch<{ status: Status }>("/api/admin/updates/upgrade", { method: "POST", body: { version: data.latest.version } });
            apply(r.status);
            setConfirmOpen(false);
            setWatching(true);
        } catch (e) { push({ title: "Could not start the upgrade", desc: messageOf(e), kind: "destructive" }); setConfirmOpen(false); void load(); }
        finally { setBusy(null); }
    };

    const saveSettings = async (patch: Partial<Status["settings"]> & { checkEnabled?: boolean }) => {
        setBusy("settings");
        try {
            const s = await jfetch<Status>("/api/admin/updates/settings", { method: "PUT", body: patch });
            setDirty(false); dirtyRef.current = false;
            apply(s); setForm(s.settings);
            push({ title: "Saved", kind: "success" });
        } catch (e) { push({ title: "Could not save", desc: messageOf(e), kind: "destructive" }); }
        finally { setBusy(null); }
    };
    const edit = (patch: Partial<Status["settings"]>) => { setForm((f) => (f ? { ...f, ...patch } : f)); setDirty(true); dirtyRef.current = true; };

    if (managed) {
        return (
            <AdminTab>
                <AdminTabHeader icon={ArrowUpCircle} title="Updates" description="Which version of ADG RMM is installed." />
                <AdminSection title="Version">
                    <div data-testid="updates-managed">
                        <p className="text-sm">Updates are managed for you. Your provider keeps this console up to date automatically in a maintenance window.</p>
                        <p className="mt-2 text-sm text-muted-foreground">Current version <span className="font-medium text-foreground" data-testid="updates-managed-version">{managed.version}</span></p>
                    </div>
                </AdminSection>
            </AdminTab>
        );
    }

    if (!data) {
        return (
            <AdminTab>
                <AdminTabHeader icon={ArrowUpCircle} title="Updates" description="Which version of ADG RMM is installed, and whether a newer one is available." />
                {error ? <AdminNote tone="bad">{error}</AdminNote> : <div className="p-4 text-sm text-muted-foreground">Loading…</div>}
            </AdminTab>
        );
    }

    const u = data.upgrade;
    const running = u.state === "requested" || u.state === "running";
    const showProgress = running || watching || u.state === "succeeded" || u.state === "failed";
    const idx = stepIndex(u);
    const versionChanged = startVersion.current !== null && data.current.version !== startVersion.current;
    const status = data.updateAvailable
        ? <Pill tone="warn">Update available</Pill>
        : !data.current.official ? <Pill tone="neutral">Development build</Pill>
            : data.check.ok && data.check.checkedAt ? <Pill tone="good">Up to date</Pill>
                : <Pill tone="neutral">Not checked</Pill>;

    return (
        <AdminTab>
            <AdminTabHeader
                icon={ArrowUpCircle}
                title="Updates"
                description="The server looks for new stable releases by itself and sends nothing about your install. An upgrade backs up the database first and goes back to the old version by itself if the new one does not start."
                actions={<Button size="sm" variant="outline" onClick={() => void checkNow()} disabled={busy !== null || !canChange}><RefreshCw className={`mr-1.5 h-3.5 w-3.5 ${busy === "check" ? "animate-spin" : ""}`} aria-hidden /> Check now</Button>}
            />
            {data.demo ? <AdminNote tone="info">This is the demo: the figures below are a sample, and nothing can be checked or upgraded.</AdminNote> : null}

            <AdminSection title="Version" actions={status}>
                <dl className="grid grid-cols-[max-content_1fr] gap-x-6 gap-y-2 text-sm">
                    <dt className="text-muted-foreground">Installed</dt>
                    <dd data-testid="update-current">{data.current.version}</dd>
                    <dt className="text-muted-foreground">Latest stable release</dt>
                    <dd data-testid="update-latest">
                        {data.latest ? <>{data.latest.version}{data.latest.name && !data.latest.name.includes(data.latest.version) ? ` (${data.latest.name})` : ""}{data.latest.publishedAt ? <span className="text-muted-foreground"> · published {new Date(data.latest.publishedAt).toLocaleDateString()}</span> : null}</> : <span className="text-muted-foreground">not known yet</span>}
                    </dd>
                    <dt className="text-muted-foreground">Last checked</dt>
                    <dd data-testid="update-checked">
                        {data.check.checkedAt ? when(data.check.checkedAt) : "never"}
                        {data.check.checkedAt && !data.check.ok ? <span className="text-muted-foreground"> · {data.check.error ?? "the check did not work"}</span> : null}
                        {data.check.checkedAt && data.check.ok ? <span className="text-muted-foreground"> · from {data.check.source}</span> : null}
                    </dd>
                    {data.check.enabled && data.check.nextCheckAt ? (<><dt className="text-muted-foreground">Next check</dt><dd>{when(data.check.nextCheckAt)}</dd></>) : null}
                </dl>
                {!data.check.enabled ? (
                    <AdminNote tone="info">
                        {data.check.envOff ? "The update check is switched off in the server's settings (ADG_UPDATE_CHECK=off), so this server never contacts anyone. Upgrade from the command line when you choose to." : "The update check is switched off. Switch it on below to be told when a new version is out."}
                    </AdminNote>
                ) : null}
                {!data.current.official ? <AdminNote tone="warn">This server was not installed by the ADG RMM installer, so it cannot upgrade itself from here.</AdminNote> : null}
                {data.check.checkedAt && !data.check.ok && data.latest ? <AdminNote tone="info">The last check did not work, so the newest version this server knew of is shown. It tries again by itself.</AdminNote> : null}
            </AdminSection>

            {data.updateAvailable && data.latest ? (
                <AdminSection
                    title={`What is new in ${data.latest.version}`}
                    description={data.latest.url ? undefined : "This release server does not publish release notes."}
                    actions={data.latest.url ? <a href={data.latest.url} target="_blank" rel="noopener noreferrer" className="text-sm underline underline-offset-2">Open the release page</a> : null}
                    footer={
                        <>
                            <Button onClick={() => setConfirmOpen(true)} disabled={!data.canUpgrade || busy !== null || data.demo} data-testid="upgrade-now">
                                <ArrowUpCircle className="mr-1.5 h-4 w-4" aria-hidden /> Upgrade now
                            </Button>
                            {!canUpgradePerm ? <span className="text-sm text-muted-foreground">Upgrading needs the &quot;Upgrade the server&quot; right (the Owner has it).</span> : null}
                            {canUpgradePerm && running ? <span className="text-sm text-muted-foreground">An upgrade is already in progress.</span> : null}
                        </>
                    }
                >
                    <SafeNotes text={data.latest.notes} />
                    {!data.helper.installed && !data.demo ? (
                        <AdminNote tone="warn" data-testid="helper-missing">
                            <p className="mb-2 font-medium">One step on the server first</p>
                            <p className="mb-2">The helper that carries out upgrades from this page is not installed on the server yet (it comes with the installer, and an existing install gets it the first time). Run this once on the server, as an administrator. It does not upgrade anything; it adds the helper and restarts the API for a moment:</p>
                            <CopyLine text={data.helper.installCommand} push={push} />
                            <p className="mt-2 text-muted-foreground">After that, the Upgrade now button works. Servers without systemd cannot use the button; upgrade from the command line instead:</p>
                            <div className="mt-1"><CopyLine text={data.commands.manualUpgrade} push={push} /></div>
                        </AdminNote>
                    ) : null}
                </AdminSection>
            ) : null}

            {showProgress ? (
                <AdminSection title={running ? `Upgrading to ${u.targetVersion ?? data.latest?.version ?? ""}` : u.state === "succeeded" ? "Upgrade finished" : "Upgrade did not finish"} data-testid="upgrade-progress">
                    {offline && (running || watching) ? (
                        <AdminNote tone="info" data-testid="restarting"><Loader2 className="mr-1.5 inline h-3.5 w-3.5 animate-spin" aria-hidden />The server is restarting. This takes about a minute; this page keeps trying ({Math.round((Date.now() - offline.since) / 1000)} s).</AdminNote>
                    ) : null}
                    <ol className="grid gap-1.5 text-sm">
                        {STEPS.map((s, i) => {
                            const failedHere = u.state === "failed" && i === idx;
                            const done = u.state === "succeeded" || i < idx;
                            const current = running && i === idx;
                            return (
                                <li key={s.key} className="flex items-center gap-2">
                                    {failedHere ? <XCircle className="h-4 w-4 text-destructive" aria-hidden /> : done ? <CheckCircle2 className="h-4 w-4 text-emerald-600" aria-hidden /> : current ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden /> : <span className="h-4 w-4 rounded-full border" aria-hidden />}
                                    <span className={current ? "font-medium" : done ? "" : "text-muted-foreground"}>{s.label}</span>
                                </li>
                            );
                        })}
                    </ol>
                    {u.state === "succeeded" ? <AdminNote tone="ok">{u.message ?? `ADG RMM is now ${data.current.version}.`}</AdminNote> : null}
                    {u.state === "failed" ? (
                        <AdminNote tone="bad" data-testid="upgrade-failed">
                            <p className="font-medium">{u.rolledBack ? "The new version did not start, so the server went back to the old one." : "The upgrade did not finish."}</p>
                            <p>{u.message}</p>
                            {u.rolledBack === false ? <p className="mt-1">If something looks wrong, run on the server: <code>sudo bash {"<install folder>"}/install.sh status</code></p> : null}
                        </AdminNote>
                    ) : null}
                    {versionChanged && !running ? (
                        <AdminNote tone="info">The server is on a new version. Reload the console to load the new pages. <Button size="sm" variant="outline" className="ml-2" onClick={() => window.location.reload()}><RotateCw className="mr-1.5 h-3.5 w-3.5" aria-hidden />Reload</Button></AdminNote>
                    ) : null}
                    {u.logTail.length ? (
                        <details open={u.state === "failed"}>
                            <summary className="cursor-pointer text-sm text-muted-foreground">Log</summary>
                            <pre className="mt-2 max-h-72 overflow-auto rounded-md border bg-muted/40 p-3 text-xs leading-relaxed" data-testid="upgrade-log">{u.logTail.join("\n")}</pre>
                        </details>
                    ) : null}
                </AdminSection>
            ) : null}

            <AdminSection
                title="Checking for updates"
                description="The server asks the place it was installed from (GitHub Releases, or your own release server) for the newest stable release: at startup, then every 12 to 24 hours. It is a plain request that sends nothing about this install, and it can be switched off for servers that must not call out."
            >
                <AdminToggle id="upd-check" label="Check for new versions" checked={data.check.settingOn} disabled={busy !== null || !canChange || data.demo || data.check.envOff} onCheckedChange={(v) => void saveSettings({ checkEnabled: v })}>
                    {data.check.envOff ? "Switched off by the server's settings file (ADG_UPDATE_CHECK=off); this switch has no effect until that is removed." : "Switch off for an air-gapped server. Nothing is then sent, and no banner appears."}
                </AdminToggle>
            </AdminSection>

            <AdminSection
                title="Automatic upgrades"
                description={`Install new stable releases by itself during a maintenance window. Off by default. Server time zone: ${data.server.timeZone} (UTC${data.server.offsetMinutes >= 0 ? "+" : "-"}${Math.floor(Math.abs(data.server.offsetMinutes) / 60)}${Math.abs(data.server.offsetMinutes) % 60 ? ":" + String(Math.abs(data.server.offsetMinutes) % 60).padStart(2, "0") : ""}).`}
                footer={<Button size="sm" onClick={() => form && void saveSettings({ autoUpgrade: form.autoUpgrade, autoScope: form.autoScope, windowStartHour: form.windowStartHour, windowEndHour: form.windowEndHour, windowDays: form.windowDays })} disabled={!dirty || busy !== null || !canUpgradePerm || data.demo}>Save</Button>}
            >
                {form ? (
                    <>
                        <AdminToggle id="upd-auto" label="Automatically install new stable releases" checked={form.autoUpgrade} disabled={!canUpgradePerm || data.demo || !data.helper.installed} onCheckedChange={(v) => edit({ autoUpgrade: v })}>
                            {data.helper.installed ? "A database backup is taken first, and the server goes back by itself if the new version does not start. Never while another upgrade is running. The administrators are emailed the result." : "Needs the upgrade helper on the server (see above)."}
                        </AdminToggle>
                        <div className="grid gap-4 sm:grid-cols-3">
                            <label className="grid gap-1 text-sm">
                                <span className="font-medium">Which releases</span>
                                <select className={ADMIN_SELECT} value={form.autoScope} disabled={!canUpgradePerm || data.demo} onChange={(e) => edit({ autoScope: e.target.value as Status["settings"]["autoScope"] })}>
                                    <option value="patch">Patch releases only (0.3.x)</option>
                                    <option value="minor">Minor and patch (0.x.y)</option>
                                    <option value="all">All, including major</option>
                                </select>
                            </label>
                            <label className="grid gap-1 text-sm">
                                <span className="font-medium">Window starts</span>
                                <select className={ADMIN_SELECT} value={form.windowStartHour} disabled={!canUpgradePerm || data.demo} onChange={(e) => edit({ windowStartHour: Number(e.target.value) })}>
                                    {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                                </select>
                            </label>
                            <label className="grid gap-1 text-sm">
                                <span className="font-medium">Window ends</span>
                                <select className={ADMIN_SELECT} value={form.windowEndHour} disabled={!canUpgradePerm || data.demo} onChange={(e) => edit({ windowEndHour: Number(e.target.value) })}>
                                    {Array.from({ length: 24 }, (_, h) => <option key={h} value={h}>{hourLabel(h)}</option>)}
                                </select>
                            </label>
                        </div>
                        <div className="grid gap-1 text-sm">
                            <span className="font-medium">Days</span>
                            <div className="flex flex-wrap gap-2">
                                {DAYS.map((d, i) => {
                                    const on = form.windowDays.includes(i);
                                    return (
                                        <button key={d} type="button" disabled={!canUpgradePerm || data.demo} aria-pressed={on}
                                            onClick={() => edit({ windowDays: on ? form.windowDays.filter((x) => x !== i) : [...form.windowDays, i].sort() })}
                                            className={`h-9 min-w-12 rounded-md border px-3 text-sm ${on ? "border-primary bg-primary/10 font-semibold text-primary" : "text-muted-foreground"} disabled:opacity-50`}>{d}</button>
                                    );
                                })}
                            </div>
                            <p className="text-muted-foreground">An end hour earlier than the start runs past midnight. The same hour for both means the whole day.</p>
                        </div>
                    </>
                ) : null}
                {!canUpgradePerm ? <p className="text-sm text-muted-foreground">Changing this needs the &quot;Upgrade the server&quot; right.</p> : null}
            </AdminSection>

            {data.history.length ? (
                <AdminSection title="Recent upgrades">
                    <ul className="grid gap-1.5 text-sm" data-testid="upgrade-history">
                        {data.history.map((r) => (
                            <li key={r.id} className="flex flex-wrap items-baseline gap-2">
                                <Pill tone={r.outcome === "succeeded" ? "good" : r.outcome === "requested" || r.outcome === "running" ? "neutral" : "bad"}>{r.outcome === "succeeded" ? "Done" : r.outcome === "requested" ? "Requested" : r.outcome === "running" ? "Running" : r.rolledBack ? "Rolled back" : "Failed"}</Pill>
                                <span className="font-medium">{r.fromVersion} to {r.toVersion}</span>
                                <span className="text-muted-foreground">{when(r.requestedAt)} · {r.kind === "auto" ? "automatic" : r.requestedBy ?? "someone"}</span>
                                {r.message && r.outcome !== "succeeded" ? <span className="w-full text-muted-foreground">{r.message}</span> : null}
                            </li>
                        ))}
                    </ul>
                </AdminSection>
            ) : null}

            <Dialog open={confirmOpen} onOpenChange={(o) => { if (busy === null) setConfirmOpen(o); }}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Upgrade ADG RMM to {data.latest?.version}?</DialogTitle>
                        <DialogDescription>You are on {data.current.version}. This is what happens:</DialogDescription>
                    </DialogHeader>
                    <ul className="ml-5 list-disc space-y-1.5 text-sm" data-testid="upgrade-confirm-text">
                        <li>A database backup is taken first. If it fails, nothing is changed.</li>
                        <li>The service restarts, so the console and the API are unavailable for about a minute. This page keeps following the upgrade.</li>
                        <li>Agents reconnect on their own; nothing has to be done on the devices.</li>
                        <li>If the new version does not start, the server goes back to {data.current.version} automatically, and you are told.</li>
                    </ul>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setConfirmOpen(false)} disabled={busy !== null}>Cancel</Button>
                        <Button onClick={() => void upgrade()} disabled={busy !== null} data-testid="upgrade-confirm">
                            {busy === "upgrade" ? <Loader2 className="mr-1.5 h-4 w-4 animate-spin" aria-hidden /> : <ArrowUpCircle className="mr-1.5 h-4 w-4" aria-hidden />}
                            Upgrade to {data.latest?.version}
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </AdminTab>
    );
}
