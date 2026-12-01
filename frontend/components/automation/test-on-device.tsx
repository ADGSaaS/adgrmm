"use client";

// components/automation/test-on-device.tsx
//
// "Test on device" in the script editor: runs the CURRENT, unsaved text on a device that someone flagged as a test device, and shows the output.
// Nothing is saved. The server enforces the test-device rule; this dialog only makes it easy (and says why when there is nothing to pick).
import * as React from "react";
import Link from "next/link";
import { FlaskConical, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import EnlargeButton from "@/components/output/enlarge-button";
import { PreviewResult, requestPreview, type Preview } from "@/components/automation/script-preview";
import { jfetch } from "@/lib/api";
import { hasPerm } from "@/lib/permissions";
import { useMe } from "@/lib/use-me";
import type { ScriptParameter, ScriptPlatform } from "@/components/automation/script-types";

type TestDevice = { id: string; name: string; hostname: string; customer: string | null; site: string | null; os: string; online: boolean; hasAgent: boolean };
type TestDevices = { items: TestDevice[]; limits: { maxTimeoutSec: number; runsPerWindow: number; windowMinutes: number } };
type RunOutput = { status: string; running: boolean; exitCode: number | null; stdout: string; stderr: string };

export type Draft = {
    name: string;
    language: "powershell" | "bash";
    platform: ScriptPlatform;
    script: string;
    linuxScript: string;
    macosScript: string;
    timeoutSec: number;
    parameters: ScriptParameter[];
};

const errorText = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try {
        const j = JSON.parse(raw) as { message?: string | string[] };
        return Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw;
    } catch {
        return raw;
    }
};

export default function TestOnDevice({ draft, disabled }: { draft: Draft; disabled?: boolean }) {
    const { permissions } = useMe();
    const canTest = hasPerm(permissions, "scripts.test");
    const canFlag = hasPerm(permissions, "scripts.test.manage");
    const [open, setOpen] = React.useState(false);
    const [devices, setDevices] = React.useState<TestDevices | null>(null);
    const [deviceId, setDeviceId] = React.useState("");
    const [values, setValues] = React.useState<Record<string, string>>({});
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [runId, setRunId] = React.useState<string | null>(null);
    const [out, setOut] = React.useState<RunOutput | null>(null);
    // the script as the chosen device would be sent it (nothing is run)
    const [preview, setPreview] = React.useState<Preview | null>(null);
    const [previewBusy, setPreviewBusy] = React.useState(false);
    const [previewError, setPreviewError] = React.useState<string | null>(null);

    // the list of test devices is read each time the dialog opens, so a flag set a moment ago shows up
    React.useEffect(() => {
        if (!open) return;
        let alive = true;
        setDevices(null);
        setError(null);
        jfetch<TestDevices>("/api/scripts/test-devices")
            .then((d) => { if (alive) { setDevices(d); setDeviceId((cur) => (d.items.some((x) => x.id === cur) ? cur : d.items.find((x) => x.online)?.id ?? d.items[0]?.id ?? "")); } })
            .catch((e) => alive && setError(errorText(e)));
        return () => { alive = false; };
    }, [open]);

    React.useEffect(() => {
        if (!open) return;
        setValues((cur) => {
            const next: Record<string, string> = {};
            for (const p of draft.parameters) if (p.name) next[p.name] = cur[p.name] ?? p.defaultValue ?? "";
            return next;
        });
    }, [open, draft.parameters]);

    // follow the run while it goes
    React.useEffect(() => {
        if (!runId) return;
        let alive = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = async () => {
            try {
                const r = await jfetch<RunOutput>(`/api/scripts/runs/${encodeURIComponent(runId)}/output`);
                if (!alive) return;
                setOut(r);
                if (r.running) timer = setTimeout(tick, 2000);
            } catch {
                if (alive) timer = setTimeout(tick, 4000);
            }
        };
        void tick();
        return () => { alive = false; if (timer) clearTimeout(timer); };
    }, [runId]);

    if (!canTest) return null;

    const target = devices?.items.find((d) => d.id === deviceId) ?? null;
    const maxTimeout = devices?.limits.maxTimeoutSec ?? 600;
    const timeoutSec = Math.min(Math.max(draft.timeoutSec || 120, 10), maxTimeout);
    const several = draft.platform === "both" || draft.platform === "all";
    const missing = draft.parameters.filter((p) => p.name && p.required && !(values[p.name] ?? "").trim());
    const empty = !draft.script.trim() || (several && !draft.linuxScript.trim()) || (draft.platform === "all" && !draft.macosScript.trim());

    const showPreview = async () => {
        if (!target) return;
        setPreviewBusy(true);
        setPreviewError(null);
        setPreview(null);
        try {
            setPreview(await requestPreview(draft, target.id));
        } catch (e) {
            setPreviewError(errorText(e));
        } finally {
            setPreviewBusy(false);
        }
    };

    const run = async () => {
        if (!target) return;
        setBusy(true);
        setError(null);
        setOut(null);
        setRunId(null);
        try {
            const r = await jfetch<{ runId: string }>("/api/scripts/test-run", {
                method: "POST",
                body: {
                    deviceId: target.id,
                    name: draft.name,
                    language: draft.language,
                    platform: draft.platform,
                    script: draft.script,
                    ...(several ? { linuxScript: draft.linuxScript } : {}),
                    ...(draft.platform === "all" ? { macosScript: draft.macosScript } : {}),
                    timeoutSec,
                    parameters: draft.parameters.filter((p) => p.name),
                    values,
                },
            });
            setRunId(r.runId);
        } catch (e) {
            setError(errorText(e));
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <Button type="button" variant="outline" className="gap-1.5" disabled={disabled} onClick={() => { setRunId(null); setOut(null); setOpen(true); }} data-testid="test-on-device">
                <FlaskConical className="h-4 w-4" aria-hidden="true" />
                Test on device
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="max-h-[90dvh] max-w-xl overflow-y-auto" data-testid="test-dialog">
                    <DialogHeader>
                        <DialogTitle>Test this script on a test device</DialogTitle>
                        <DialogDescription>
                            Runs what is in the editor right now, for real, on the device you choose. Nothing is saved. Only devices flagged as test devices are listed, so production machines are never touched by a draft.
                        </DialogDescription>
                    </DialogHeader>

                    {!devices && !error ? <p className="text-sm text-muted-foreground">Loading test devices…</p> : null}

                    {devices && devices.items.length === 0 ? (
                        <div className="rounded-md border border-dashed p-4 text-sm" data-testid="no-test-devices">
                            <p className="font-medium">No test devices yet</p>
                            <p className="mt-1 text-muted-foreground">
                                A test run needs a device that is set aside for it. Open a device (or tick several on the Devices page and use Actions, Flag as test device) and switch on &quot;Test device&quot;.
                                {canFlag ? "" : " You need the right to flag test devices, so ask an administrator to flag one."}
                            </p>
                            <p className="mt-2"><Link href="/" className="underline">Go to Devices</Link></p>
                        </div>
                    ) : null}

                    {devices && devices.items.length > 0 ? (
                        <div className="space-y-3">
                            <div className="grid gap-1">
                                <Label htmlFor="test-device" className="text-xs">Run on</Label>
                                <select id="test-device" className="h-9 rounded-md border border-input bg-background px-2 text-sm" value={deviceId} onChange={(e) => { setDeviceId(e.target.value); setPreview(null); setPreviewError(null); }}>
                                    {devices.items.map((d) => <option key={d.id} value={d.id}>{d.name}{d.customer ? ` (${d.customer})` : ""}{d.online ? "" : " - offline"}</option>)}
                                </select>
                            </div>
                            {draft.parameters.some((p) => p.name) ? (
                                <div className="grid gap-2">
                                    <Label className="text-xs">Parameter values</Label>
                                    {draft.parameters.filter((p) => p.name).map((p) => (
                                        <div key={p.name} className="grid gap-1">
                                            <Label htmlFor={`tp-${p.name}`} className="text-xs text-muted-foreground">{p.label || p.name}{p.required ? " (required)" : ""}</Label>
                                            <Input id={`tp-${p.name}`} value={values[p.name] ?? ""} onChange={(e) => setValues((v) => ({ ...v, [p.name]: e.target.value }))} className="h-8" />
                                        </div>
                                    ))}
                                </div>
                            ) : null}
                            <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 rounded-md border bg-muted/30 p-3 text-xs" data-testid="test-summary">
                                <dt className="text-muted-foreground">Target</dt><dd className="font-medium">{target ? `${target.name}${target.site ? `, ${target.site}` : ""}${target.os ? ` (${target.os})` : ""}` : "none"}</dd>
                                <dt className="text-muted-foreground">Interpreter</dt><dd>{draft.language === "powershell" ? "PowerShell" : "bash"}{several ? " (the part that fits the device)" : ""}</dd>
                                <dt className="text-muted-foreground">Time limit</dt><dd>{timeoutSec} seconds (at most {maxTimeout})</dd>
                                <dt className="text-muted-foreground">Rate limit</dt><dd>{devices.limits.runsPerWindow} test runs every {devices.limits.windowMinutes} minutes per person</dd>
                                <dt className="text-muted-foreground">Recorded</dt><dd>In history as a &quot;test run&quot;, with you as the user and a fingerprint of this exact text</dd>
                            </dl>
                            {target && !target.online ? <p className="text-xs text-amber-700 dark:text-amber-400">This device looks offline. The run waits until it checks in.</p> : null}
                        </div>
                    ) : null}

                    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}

                    {devices && devices.items.length > 0 ? (
                        <div className="grid gap-2">
                            <Button type="button" variant="outline" size="sm" className="w-fit gap-1.5" disabled={!target || previewBusy || empty} onClick={() => void showPreview()} data-testid="test-preview">
                                {previewBusy ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
                                Preview for this device
                            </Button>
                            {previewError ? <p role="alert" className="text-xs text-destructive">{previewError}</p> : null}
                            {preview ? <PreviewResult preview={preview} /> : null}
                        </div>
                    ) : null}

                    {runId ? (
                        <div className="space-y-2" data-testid="test-result">
                            <div className="flex flex-wrap items-center gap-2 text-xs">
                                <span className="font-medium">{out?.running !== false ? "Running…" : `Finished: ${out.status}${out.exitCode !== null ? `, exit ${out.exitCode}` : ""}`}</span>
                                {out?.running !== false ? <Loader2 className="h-3.5 w-3.5 animate-spin" aria-hidden="true" /> : null}
                                <span className="ml-auto"><EnlargeButton source={{ src: "run", id: runId }} /></span>
                            </div>
                            <pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words rounded border bg-muted/30 p-2 font-mono text-xs">
                                {out ? ([out.stdout, out.stderr ? `[stderr]\n${out.stderr}` : ""].filter(Boolean).join("\n").slice(-4000) || (out.running ? "Waiting for the device…" : "(no output)")) : "Waiting for the device…"}
                            </pre>
                        </div>
                    ) : null}

                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => setOpen(false)}>Close</Button>
                        {devices && devices.items.length > 0 ? (
                            <Button type="button" disabled={busy || !target || empty || missing.length > 0 || (!!runId && out?.running !== false)} onClick={() => void run()} className="gap-2" data-testid="test-run-confirm">
                                {busy ? <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> : null}
                                {runId ? "Run again" : `Run on ${target?.name ?? "device"}`}
                            </Button>
                        ) : null}
                    </DialogFooter>
                    {empty ? <p className="text-xs text-muted-foreground">The script (every part, for a script on several systems) must not be empty.</p> : null}
                    {missing.length ? <p className="text-xs text-muted-foreground">Fill in: {missing.map((m) => m.label || m.name).join(", ")}.</p> : null}
                </DialogContent>
            </Dialog>
        </>
    );
}
