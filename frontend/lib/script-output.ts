// lib/script-output.ts
//
// Where the output window gets its data. The window is opened with a small description of the source in the address (never the output
// itself), and loads and refreshes it from the API with the person's own sign-in.
import { jfetch } from "@/lib/api";

export type OutputSource =
    | { src: "run"; id: string }                       // a script run (history, test run, API run)
    | { src: "job"; id: string }                       // a job from "Run script" on a device (one log, no stdout/stderr split)
    | { src: "batch"; batch: string; item: string };   // one device's result in a bulk batch

export type OutputData = {
    title: string;
    subtitle: string;
    status: string;
    running: boolean;
    exitCode: number | null;
    stdout: string;
    stderr: string;
    /** True when the source keeps one combined log, so the stdout/stderr filter does not apply. */
    combined?: boolean;
    kind?: string;
};

const FINISHED = ["succeeded", "failed", "timeout", "canceled", "done", "cancelled"];

export function outputUrl(source: OutputSource): string {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(source)) sp.set(k, String(v));
    return `/output?${sp.toString()}`;
}

export function sourceFromParams(sp: URLSearchParams): OutputSource | null {
    const src = sp.get("src");
    if (src === "run" && sp.get("id")) return { src, id: sp.get("id")! };
    if (src === "job" && sp.get("id")) return { src, id: sp.get("id")! };
    if (src === "batch" && sp.get("batch") && sp.get("item")) return { src, batch: sp.get("batch")!, item: sp.get("item")! };
    return null;
}

export async function loadOutput(source: OutputSource): Promise<OutputData> {
    if (source.src === "run") {
        const r = await jfetch<{ title: string; kind: string; device: { name: string }; status: string; running: boolean; exitCode: number | null; stdout: string; stderr: string; createdAt: string }>(`/api/scripts/runs/${encodeURIComponent(source.id)}/output`);
        const label = r.kind === "test" ? "test run" : r.kind === "api" ? "API run" : r.kind === "scheduled" ? "scheduled run" : "run";
        return { title: r.title, subtitle: `${r.device.name} · ${label} · ${new Date(r.createdAt).toLocaleString()}`, status: r.status, running: r.running, exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr, kind: r.kind };
    }
    if (source.src === "job") {
        const r = await jfetch<{ status: string; log: string; exitCode?: number | null }>(`/api/automation/runs/${encodeURIComponent(source.id)}`);
        return { title: "Script output", subtitle: "Run on a device", status: r.status, running: !FINISHED.includes(r.status), exitCode: r.exitCode ?? null, stdout: r.log ?? "", stderr: "", combined: true };
    }
    const r = await jfetch<{ status: string; exitCode: number | null; stdout: string; stderr: string }>(`/api/bulk/batches/${encodeURIComponent(source.batch)}/items/${encodeURIComponent(source.item)}/output`);
    return { title: "Bulk action output", subtitle: "One device in a bulk batch", status: r.status, running: !FINISHED.includes(r.status), exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr };
}

/** Opens the output in its own browser window. Returns false when the browser blocked the window. */
export function openOutputWindow(source: OutputSource): boolean {
    const name = `adg-output-${Object.values(source).join("-")}`.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 100);
    // A phone has no windows to size: it opens the output in a new tab.
    const phone = window.matchMedia("(max-width: 767px)").matches;
    const w = phone ? window.open(outputUrl(source), name) : window.open(outputUrl(source), name, "popup=yes,width=1000,height=720,resizable=yes,scrollbars=yes");
    if (!w) return false;
    w.focus();
    return true;
}
