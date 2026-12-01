"use client";

// components/automation/script-preview.tsx
//
// "Preview for a device": the script exactly as that device would be sent it, with {{agent.*}} and {{customer.*}} filled in by the same
// function a real run uses (or the clear message a real run would stop with, for an unknown, empty or unsafe value). Read-only: nothing is
// run, nothing is saved, no job is made.
import * as React from "react";
import { Eye, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import DeviceSearchPicker, { type PickedDevice } from "@/components/tickets/device-search-picker";
import { jfetch } from "@/lib/api";
import type { ScriptParameter, ScriptPlatform } from "@/components/automation/script-types";

export type PreviewDraft = {
    language: "powershell" | "bash";
    platform: ScriptPlatform;
    script: string;
    linuxScript: string;
    macosScript: string;
    parameters?: ScriptParameter[];
};

export type Preview = {
    device: string;
    applies: boolean;
    reason: string | null;
    language: string;
    used: boolean;
    ok: boolean;
    scriptText: string;
    problems: string[];
    envNames: string[];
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

export async function requestPreview(draft: PreviewDraft, deviceId: string): Promise<Preview> {
    const several = draft.platform === "both" || draft.platform === "all";
    return jfetch<Preview>("/api/scripts/preview", {
        method: "POST",
        body: {
            deviceId,
            language: draft.language,
            platform: draft.platform,
            script: draft.script,
            ...(several ? { linuxScript: draft.linuxScript } : {}),
            ...(draft.platform === "all" ? { macosScript: draft.macosScript } : {}),
        },
    });
}

/** The result of a preview, as text on the page. */
export function PreviewResult({ preview }: { preview: Preview }) {
    return (
        <div className="grid gap-2 text-sm" data-testid="preview-result">
            <p className="text-xs text-muted-foreground">
                For <strong className="text-foreground">{preview.device}</strong>{preview.applies ? <>, as {preview.language === "powershell" ? "PowerShell" : "bash"}</> : null}.
            </p>
            {!preview.applies ? (
                <p role="alert" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs" data-testid="preview-not-applicable">{preview.reason}</p>
            ) : (
                <>
                    {!preview.used ? <p className="text-xs text-muted-foreground">This script has no variables, so it is sent exactly as written.</p> : null}
                    {!preview.ok ? (
                        <div role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-xs text-destructive" data-testid="preview-problems">
                            <p className="font-medium">A run on this device would stop, and run nothing you wrote:</p>
                            <ul className="mt-1 list-disc space-y-0.5 pl-4">{preview.problems.map((p, i) => <li key={i} className="break-words">{p}</li>)}</ul>
                            <p className="mt-1 text-muted-foreground">What the device would be sent instead is shown below.</p>
                        </div>
                    ) : null}
                    <pre className="max-h-[40dvh] overflow-auto whitespace-pre-wrap break-words rounded border bg-muted/30 p-2 font-mono text-xs sm:max-h-72" data-testid="preview-text">{preview.scriptText}</pre>
                    {preview.used && preview.envNames.length ? (
                        <p className="text-xs text-muted-foreground">Also available as environment variables: <span className="break-words font-mono">{preview.envNames.join(", ")}</span></p>
                    ) : null}
                </>
            )}
        </div>
    );
}

export default function ScriptPreviewButton({ draft, className }: { draft: PreviewDraft; className?: string }) {
    const [open, setOpen] = React.useState(false);
    const [device, setDevice] = React.useState<PickedDevice | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [preview, setPreview] = React.useState<Preview | null>(null);

    const run = async (d: PickedDevice) => {
        setDevice(d);
        setBusy(true);
        setError(null);
        setPreview(null);
        try {
            setPreview(await requestPreview(draft, d.id));
        } catch (e) {
            setError(errorText(e));
        } finally {
            setBusy(false);
        }
    };

    return (
        <>
            <Button type="button" variant="outline" className={className ?? "gap-1.5"} onClick={() => { setOpen(true); setPreview(null); setError(null); }} data-testid="preview-for-device">
                <Eye className="h-4 w-4" aria-hidden="true" />
                Preview for a device
            </Button>
            <Dialog open={open} onOpenChange={setOpen}>
                <DialogContent className="max-h-[90dvh] max-w-2xl overflow-y-auto" data-testid="preview-dialog">
                    <DialogHeader>
                        <DialogTitle>Preview for a device</DialogTitle>
                        <DialogDescription>
                            Shows the script as the device would be sent it, with variables filled in. Nothing is run and nothing is saved.
                        </DialogDescription>
                    </DialogHeader>
                    <DeviceSearchPicker onPick={(d) => void run(d)} idPrefix="preview-device" placeholder="Choose a device: search by name, customer or site" />
                    {busy ? <p className="flex items-center gap-2 text-sm text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" /> Preparing the preview{device ? ` for ${device.hostname}` : ""}…</p> : null}
                    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                    {preview ? <PreviewResult preview={preview} /> : null}
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => setOpen(false)}>Close</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}
