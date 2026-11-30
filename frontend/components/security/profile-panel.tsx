"use client";

// On a Windows device's Security tab: which baseline profile the device is judged against and why, and, when that is not the default
// "MSP hygiene" baseline (which the rest of the tab shows), the profile's score, every check with its result and guidance, and the history
// of scans of this profile. A scan is a read-only script the device runs; nothing is changed on it.
import * as React from "react";
import { ChevronDown, ChevronRight, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { jfetch } from "@/lib/api";
import { useMe } from "@/lib/use-me";
import { hasPerm } from "@/lib/permissions";
import { ScoreRing } from "@/components/security/security-parts";
import type { Grade } from "@/lib/security-api";

type Check = { id: string; title: string; category: string; severity: "critical" | "high" | "medium" | "low"; description: string; remediation: string; expected: string; result: "pass" | "fail" | "unknown" | "not_applicable"; actual: string | number | boolean | null; detail: string };
type View = {
    profile: { key: string; source: "customer" | "global" | "default"; name?: string; version?: number; notice?: string | null; default?: boolean; description?: string };
    state: "default" | "unsupported" | "no_agent" | "offline" | "not_scanned" | "scanned";
    reason?: string; pending?: boolean; message?: string | null; lastAttemptFailed?: boolean; attemptedAt?: string | null;
    scan: null | { scannedAt: string; scannedVersion: number; outdated: boolean; score: number | null; grade: Grade | null; counts: { pass: number; fail: number; unknown: number; not_applicable: number }; checks: Check[] };
    history: Array<{ version: number; at: string; score: number | null; grade: string | null; passed: number; failed: number }>;
};

const SOURCE: Record<string, string> = { customer: "chosen for this customer", global: "chosen for all customers", default: "the default" };
const RESULT: Record<Check["result"], string> = { pass: "Passed", fail: "Failed", unknown: "Could not read", not_applicable: "Not applicable" };
const TONE: Record<Check["result"], string> = { pass: "text-emerald-700 dark:text-emerald-400", fail: "text-destructive", unknown: "text-amber-700 dark:text-amber-400", not_applicable: "text-muted-foreground" };
type Filter = "all" | "fail" | "unknown" | "pass";

export default function ProfilePanel({ deviceId }: { deviceId: string }) {
    const { permissions } = useMe();
    const canScan = hasPerm(permissions, ["devices.read", "devices.actions"]);
    const [v, setV] = React.useState<View | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [filter, setFilter] = React.useState<Filter>("all");
    const [open, setOpen] = React.useState<Set<string>>(new Set());
    const alive = React.useRef(true);

    const load = React.useCallback(async () => {
        try { const d = await jfetch<View>(`/api/devices/${encodeURIComponent(deviceId)}/security/profile`); if (alive.current) { setV(d); setError(null); } return d; }
        catch (e) { if (alive.current) setError(e instanceof Error ? e.message : "Could not load the baseline profile."); return null; }
    }, [deviceId]);
    React.useEffect(() => { alive.current = true; void load(); return () => { alive.current = false; }; }, [load]);

    const pending = !!v?.pending;
    React.useEffect(() => {
        if (!pending) return;
        const t = setInterval(async () => { const d = await load(); if (!d?.pending) clearInterval(t); }, 3000);
        return () => clearInterval(t);
    }, [pending, load]);

    async function scan() {
        setBusy(true); setError(null);
        try { await jfetch(`/api/devices/${encodeURIComponent(deviceId)}/security/profile/scan`, { method: "POST", body: {} }); await load(); }
        catch (e) {
            const raw = e instanceof Error ? e.message : "The scan could not be started.";
            try { setError((JSON.parse(raw) as { message?: string }).message ?? raw); } catch { setError(raw); }
        } finally { setBusy(false); }
    }

    if (error && !v) return <p role="alert" className="text-xs text-destructive">{error}</p>;
    if (!v) return null;
    const name = v.profile.name ?? "MSP hygiene (default)";
    const source = SOURCE[v.profile.source] ?? "";

    if (v.state === "default") {
        return <p className="text-xs text-muted-foreground" data-testid="profile-line">Evaluated against: <strong>{name}</strong> ({source}). The checks below are that baseline.</p>;
    }

    const checks = v.scan?.checks ?? [];
    const shown = checks.filter((c) => filter === "all" || (filter === "fail" && c.result === "fail") || (filter === "unknown" && c.result === "unknown") || (filter === "pass" && (c.result === "pass" || c.result === "not_applicable")));

    return (
        <section className="space-y-3 rounded-lg border p-4" aria-label="Baseline profile" data-testid="profile-panel">
            <div className="flex flex-wrap items-start justify-between gap-3">
                <div className="space-y-1">
                    <h3 className="text-sm font-semibold">Baseline profile: {name}</h3>
                    <p className="text-xs text-muted-foreground">This device is evaluated against this profile ({source}), version {v.profile.version}. It is shown in addition to the MSP hygiene scan below.</p>
                    {v.profile.notice ? <p className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs">{v.profile.notice}</p> : null}
                </div>
                <Button size="sm" onClick={() => void scan()} disabled={!canScan || busy || pending || v.state === "unsupported" || v.state === "no_agent" || v.state === "offline"} className="gap-2" title={!canScan ? "Needs the right to run actions on devices." : undefined}>
                    {busy || pending ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}Scan against this profile
                </Button>
            </div>
            {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
            {v.lastAttemptFailed && v.message ? <p role="alert" className="text-xs text-destructive">The last profile scan did not work: {v.message}</p> : null}
            {v.state !== "scanned" || !v.scan ? (
                <p className="text-sm text-muted-foreground" data-testid="profile-state">{v.reason ?? (v.state === "offline" ? "This device is offline." : v.state === "no_agent" ? "This device has no agent." : pending ? "Waiting for the device to answer…" : "Not scanned against this profile yet.")}</p>
            ) : (
                <>
                    <div className="flex items-center gap-4">
                        <ScoreRing score={v.scan.score} grade={v.scan.grade} size={88} />
                        <div className="text-sm">
                            <p>{v.scan.score === null ? "Nothing could be read, so there is no score." : <>Passes <strong>{v.scan.counts.pass}</strong> of {v.scan.counts.pass + v.scan.counts.fail} checks it could read.</>}</p>
                            <p className="text-xs text-muted-foreground">{v.scan.counts.unknown} could not be read, {v.scan.counts.not_applicable} not applicable. Scanned {new Date(v.scan.scannedAt).toLocaleString()}.</p>
                            {v.scan.outdated ? <p className="text-xs text-amber-700 dark:text-amber-400">The profile has changed (version {v.scan.scannedVersion} to {v.profile.version}) since this scan. Scan again to compare like with like.</p> : null}
                        </div>
                    </div>
                    <div role="group" aria-label="Show checks" className="flex flex-wrap gap-1">
                        {([["all", `All ${checks.length}`], ["fail", `Failed ${v.scan.counts.fail}`], ["unknown", `Could not read ${v.scan.counts.unknown}`], ["pass", `Passed or n/a ${v.scan.counts.pass + v.scan.counts.not_applicable}`]] as Array<[Filter, string]>).map(([k, label]) => (
                            <Button key={k} size="sm" variant={filter === k ? "default" : "outline"} aria-pressed={filter === k} onClick={() => setFilter(k)}>{label}</Button>
                        ))}
                    </div>
                    <ul className="m-0 list-none divide-y rounded-lg border p-0">
                        {shown.map((c) => {
                            const isOpen = open.has(c.id);
                            return (
                                <li key={c.id}>
                                    <button type="button" className="flex w-full items-start gap-2 px-3 py-2 text-left text-sm" aria-expanded={isOpen}
                                        onClick={() => setOpen((s) => { const n = new Set(s); if (n.has(c.id)) n.delete(c.id); else n.add(c.id); return n; })}>
                                        {isOpen ? <ChevronDown className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" /> : <ChevronRight className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />}
                                        <span className="min-w-0 flex-1"><span className="font-medium">{c.title}</span><span className="block text-xs text-muted-foreground">{c.category} · {c.severity}</span></span>
                                        <span className={`shrink-0 text-xs font-medium ${TONE[c.result]}`}>{RESULT[c.result]}</span>
                                    </button>
                                    {isOpen ? (
                                        <div className="space-y-1 bg-muted/30 px-9 pb-3 text-xs">
                                            <p>{c.description}</p>
                                            <p><b>Expected:</b> {c.expected}. <b>Found:</b> {c.actual === null ? "nothing" : String(c.actual)}. {c.detail}</p>
                                            {c.result === "fail" || c.result === "unknown" ? <p><b>How to fix:</b> {c.remediation}</p> : null}
                                        </div>
                                    ) : null}
                                </li>
                            );
                        })}
                        {shown.length === 0 ? <li className="px-3 py-4 text-center text-sm text-muted-foreground">No checks in this view.</li> : null}
                    </ul>
                    {v.history.length > 1 ? (
                        <div className="text-xs text-muted-foreground" data-testid="profile-history">
                            <span className="font-medium text-foreground">Earlier scans of this profile: </span>
                            {v.history.slice(0, 8).map((h) => `${new Date(h.at).toLocaleDateString()} ${h.score ?? "-"}${h.grade ? ` (${h.grade})` : ""} v${h.version}`).join("; ")}
                        </div>
                    ) : null}
                </>
            )}
        </section>
    );
}
