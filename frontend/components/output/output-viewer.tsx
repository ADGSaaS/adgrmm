"use client";

// components/output/output-viewer.tsx
//
// The output window: opened with window.open on its own route so a long log can be read without scrolling the page, and closed with the
// window's own X. Monospace, line numbers, wrap toggle, search with next/previous, copy, download, stdout/stderr filter, ANSI colours, and live
// refresh while the run is going. The output is untrusted: it is only ever rendered as text nodes (see lib/ansi.ts), never as HTML.
import * as React from "react";
import { useRouter } from "next/navigation";
import { ArrowLeft, ChevronDown, ChevronUp, Copy, Download, Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { parseAnsi, stripAnsi, type AnsiStyle } from "@/lib/ansi";
import { loadOutput, type OutputData, type OutputSource } from "@/lib/script-output";

type Line = { n: number; stream: "out" | "err"; segments: Array<{ text: string; style: AnsiStyle }> };
type Match = { line: number; start: number; end: number };

const POLL_MS = 2000;
const MAX_MATCHES = 5000;

function buildLines(data: OutputData): Line[] {
    const lines: Line[] = [];
    const add = (text: string, stream: "out" | "err") => {
        if (!text) return;
        const parts = text.replace(/\r\n/g, "\n").replace(/\r(?!\n)/g, "\n").split("\n");
        if (parts[parts.length - 1] === "") parts.pop();
        let style: AnsiStyle = {};
        for (const p of parts) {
            const r = parseAnsi(p, style);
            style = r.end;
            lines.push({ n: lines.length + 1, stream, segments: r.segments });
        }
    };
    add(data.stdout, "out");
    add(data.stderr, "err");
    return lines;
}

const plain = (l: Line) => l.segments.map((s) => s.text).join("");

function findMatches(lines: Line[], term: string): Match[] {
    if (!term) return [];
    const needle = term.toLowerCase();
    const out: Match[] = [];
    for (const l of lines) {
        const hay = plain(l).toLowerCase();
        let from = 0;
        for (;;) {
            const at = hay.indexOf(needle, from);
            if (at < 0) break;
            out.push({ line: l.n, start: at, end: at + needle.length });
            if (out.length >= MAX_MATCHES) return out;
            from = at + Math.max(needle.length, 1);
        }
    }
    return out;
}

const styleOf = (s: AnsiStyle): React.CSSProperties => ({
    color: s.fg,
    backgroundColor: s.bg,
    fontWeight: s.bold ? 700 : undefined,
    opacity: s.dim ? 0.7 : undefined,
    fontStyle: s.italic ? "italic" : undefined,
    textDecoration: s.underline ? "underline" : undefined,
});

/** One line, with the search matches in it marked; the match under the cursor is marked harder. */
const LineView = React.memo(function LineView({ line, matches, current, wrap }: { line: Line; matches: Match[]; current: Match | null; wrap: boolean }) {
    const pieces: React.ReactNode[] = [];
    let offset = 0;
    let key = 0;
    for (const seg of line.segments) {
        let pos = 0;
        const segEnd = offset + seg.text.length;
        const inSeg = matches.filter((m) => m.end > offset && m.start < segEnd);
        for (const m of inSeg) {
            const a = Math.max(m.start, offset) - offset;
            const b = Math.min(m.end, segEnd) - offset;
            if (a > pos) pieces.push(<span key={key++} style={styleOf(seg.style)}>{seg.text.slice(pos, a)}</span>);
            const isCurrent = current && m.start === current.start && m.line === current.line;
            pieces.push(
                <mark key={key++} data-current={isCurrent ? "true" : undefined} className={isCurrent ? "rounded-sm bg-orange-400 text-black" : "rounded-sm bg-yellow-300/80 text-black"} style={{ ...styleOf(seg.style), color: undefined, backgroundColor: undefined }}>
                    {seg.text.slice(a, b)}
                </mark>,
            );
            pos = b;
        }
        if (pos < seg.text.length) pieces.push(<span key={key++} style={styleOf(seg.style)}>{seg.text.slice(pos)}</span>);
        offset = segEnd;
    }
    return (
        <div className={`flex ${line.stream === "err" ? "bg-red-500/10" : ""}`} style={{ contentVisibility: "auto", containIntrinsicSize: "auto 1.25rem" }} data-stream={line.stream}>
            <span aria-hidden="true" className="w-10 shrink-0 select-none pr-2 text-right text-muted-foreground/70 sm:w-14 sm:pr-3">{line.n}</span>
            <span aria-hidden="true" className={`w-3 shrink-0 select-none ${line.stream === "err" ? "text-red-500" : "text-transparent"}`}>{line.stream === "err" ? "!" : "."}</span>
            <span className={`min-w-0 flex-1 ${wrap ? "whitespace-pre-wrap break-words" : "whitespace-pre"}`}>{pieces.length ? pieces : " "}</span>
        </div>
    );
});

export default function OutputViewer({ source }: { source: OutputSource }) {
    const router = useRouter();
    const [data, setData] = React.useState<OutputData | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [wrap, setWrap] = React.useState(false);
    const [filter, setFilter] = React.useState<"all" | "out" | "err">("all");
    const [term, setTerm] = React.useState("");
    const [cursor, setCursor] = React.useState(0);
    const [follow, setFollow] = React.useState(true);
    const [copied, setCopied] = React.useState(false);
    const scroller = React.useRef<HTMLDivElement | null>(null);
    const searchBox = React.useRef<HTMLInputElement | null>(null);

    // load, and keep refreshing while the run is going
    React.useEffect(() => {
        let alive = true;
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = async () => {
            try {
                const next = await loadOutput(source);
                if (!alive) return;
                setData(next);
                setError(null);
                if (next.running) timer = setTimeout(tick, POLL_MS);
            } catch (e) {
                if (!alive) return;
                setError(e instanceof Error ? e.message : "The output could not be loaded.");
                timer = setTimeout(tick, POLL_MS * 3);
            }
        };
        void tick();
        return () => { alive = false; if (timer) clearTimeout(timer); };
    }, [source]);

    // On a phone the software keyboard covers part of the screen (when the search box is used): the viewer follows the part that is visible.
    React.useEffect(() => {
        const vv = window.visualViewport;
        if (!vv) return;
        const set = () => document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
        set();
        vv.addEventListener("resize", set);
        return () => { vv.removeEventListener("resize", set); document.documentElement.style.removeProperty("--vvh"); };
    }, []);

    React.useEffect(() => { document.title = data ? `${data.title} - output` : "Script output"; }, [data]);

    const lines = React.useMemo(() => (data ? buildLines(data) : []), [data]);
    const shown = React.useMemo(() => (filter === "all" ? lines : lines.filter((l) => l.stream === filter)), [lines, filter]);
    const matches = React.useMemo(() => findMatches(shown, term), [shown, term]);
    const matchesByLine = React.useMemo(() => {
        const m = new Map<number, Match[]>();
        for (const x of matches) m.set(x.line, [...(m.get(x.line) ?? []), x]);
        return m;
    }, [matches]);
    const current = matches.length ? matches[Math.min(cursor, matches.length - 1)] : null;

    React.useEffect(() => setCursor(0), [term, filter]);

    // bring the current match into view
    React.useEffect(() => {
        if (!current) return;
        const el = scroller.current?.querySelector('mark[data-current="true"]');
        if (el) (el as HTMLElement).scrollIntoView({ block: "center", inline: "nearest" });
    }, [current, cursor, matches]);

    // follow the end of a run that is still going
    React.useEffect(() => {
        if (follow && data?.running && !term && scroller.current) scroller.current.scrollTop = scroller.current.scrollHeight;
    }, [shown.length, follow, data?.running, term]);

    const step = (delta: number) => { if (matches.length) setCursor((c) => (c + delta + matches.length) % matches.length); };

    const fullText = React.useMemo(() => {
        if (!data) return "";
        if (data.combined || !data.stderr) return stripAnsi(data.stdout);
        return `${stripAnsi(data.stdout)}${data.stdout && !data.stdout.endsWith("\n") ? "\n" : ""}--- stderr ---\n${stripAnsi(data.stderr)}`;
    }, [data]);

    const copy = async () => {
        try { await navigator.clipboard.writeText(fullText); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* the browser refused: nothing to do */ }
    };
    const download = () => {
        const url = URL.createObjectURL(new Blob([fullText], { type: "text/plain;charset=utf-8" }));
        const a = document.createElement("a");
        a.href = url;
        a.download = `${(data?.title ?? "output").replace(/[^A-Za-z0-9._-]+/g, "_").slice(0, 80) || "output"}.txt`;
        document.body.appendChild(a);
        a.click();
        a.remove();
        URL.revokeObjectURL(url);
    };

    React.useEffect(() => {
        const onKey = (e: KeyboardEvent) => {
            if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "f") { e.preventDefault(); searchBox.current?.focus(); searchBox.current?.select(); }
            else if (e.key === "F3" || ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "g")) { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    });

    // A tab opened from a phone may not be allowed to close itself: then Back goes to where it was opened from, or to the run history.
    const leave = () => {
        window.close();
        window.setTimeout(() => {
            if (window.closed) return;
            if (window.history.length > 1) window.history.back();
            else router.push("/automation?tab=history");
        }, 200);
    };

    const statusTone = !data ? "" : data.running ? "bg-amber-500/15 text-amber-700 dark:text-amber-300" : data.exitCode === 0 || data.status === "succeeded" || data.status === "done" ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-red-500/15 text-red-700 dark:text-red-300";

    return (
        <div className="flex h-[var(--vvh,100dvh)] flex-col bg-background text-foreground" data-testid="output-viewer">
            <header className="flex flex-wrap items-center gap-x-3 gap-y-2 border-b px-3 py-2">
                <Button type="button" variant="outline" size="sm" className="h-8 shrink-0 gap-1 text-xs" onClick={leave} data-testid="output-back" aria-label="Close this output and go back">
                    <ArrowLeft className="h-3.5 w-3.5" aria-hidden="true" />
                    Back
                </Button>
                <div className="min-w-0 flex-1 basis-40">
                    <h1 className="truncate text-sm font-semibold">{data?.title ?? "Script output"}</h1>
                    <p className="truncate text-xs text-muted-foreground">{data?.subtitle ?? (error ? "" : "Loading…")}</p>
                </div>
                {data ? (
                    <span className={`inline-flex items-center gap-1 rounded px-2 py-0.5 text-xs capitalize ${statusTone}`} data-testid="output-status">
                        {data.running ? <Loader2 className="h-3 w-3 animate-spin" aria-hidden="true" /> : null}
                        {data.running ? "running" : data.status}{data.exitCode !== null && !data.running ? ` · exit ${data.exitCode}` : ""}
                    </span>
                ) : null}
            </header>

            <div className="flex flex-wrap items-center gap-2 border-b bg-muted/40 px-3 py-1.5 text-xs">
                <input
                    ref={searchBox}
                    type="search"
                    aria-label="Search the output"
                    placeholder="Search (Ctrl+F)"
                    value={term}
                    onChange={(e) => setTerm(e.target.value)}
                    onKeyDown={(e) => { if (e.key === "Enter") { e.preventDefault(); step(e.shiftKey ? -1 : 1); } }}
                    className="h-8 w-44 min-w-0 rounded-md border border-input bg-background px-2 text-xs sm:w-56"
                />
                <Button type="button" variant="outline" size="icon" className="h-8 w-8" aria-label="Previous match" disabled={!matches.length} onClick={() => step(-1)}><ChevronUp className="h-4 w-4" /></Button>
                <Button type="button" variant="outline" size="icon" className="h-8 w-8" aria-label="Next match" disabled={!matches.length} onClick={() => step(1)}><ChevronDown className="h-4 w-4" /></Button>
                <span className="text-muted-foreground" aria-live="polite" data-testid="match-count">{term ? (matches.length ? `${Math.min(cursor, matches.length - 1) + 1} of ${matches.length}${matches.length >= MAX_MATCHES ? "+" : ""}` : "No matches") : ""}</span>
                <span className="ml-auto flex flex-wrap items-center gap-2">
                    {data && !data.combined ? (
                        <select aria-label="Which stream to show" className="h-8 rounded-md border border-input bg-background px-1.5 text-xs" value={filter} onChange={(e) => setFilter(e.target.value as "all" | "out" | "err")}>
                            <option value="all">stdout and stderr</option>
                            <option value="out">stdout only</option>
                            <option value="err">stderr only</option>
                        </select>
                    ) : null}
                    <label className="flex items-center gap-1"><input type="checkbox" checked={wrap} onChange={(e) => setWrap(e.target.checked)} /> Wrap lines</label>
                    {data?.running ? <label className="flex items-center gap-1"><input type="checkbox" checked={follow} onChange={(e) => setFollow(e.target.checked)} /> Follow</label> : null}
                    <Button type="button" variant="outline" size="sm" className="h-8 gap-1 text-xs" onClick={() => void copy()} disabled={!data}><Copy className="h-3.5 w-3.5" aria-hidden="true" />{copied ? "Copied" : "Copy"}</Button>
                    <Button type="button" variant="outline" size="sm" className="h-8 gap-1 text-xs" onClick={download} disabled={!data}><Download className="h-3.5 w-3.5" aria-hidden="true" />Download .txt</Button>
                </span>
            </div>

            {error ? <p role="alert" className="border-b bg-destructive/10 px-3 py-2 text-xs text-destructive">{error}</p> : null}

            <div ref={scroller} className="min-h-0 flex-1 overflow-auto overscroll-contain bg-card p-2 font-mono text-xs leading-5 [-webkit-overflow-scrolling:touch]" data-testid="output-body" onScroll={(e) => { const el = e.currentTarget; if (data?.running && el.scrollHeight - el.scrollTop - el.clientHeight > 80) setFollow(false); }}>
                {data && shown.length === 0 ? (
                    <p className="p-2 text-muted-foreground">{data.running ? "Waiting for the device to answer. The output appears here when the run ends." : filter === "all" ? "No output." : "Nothing on that stream."}</p>
                ) : null}
                {shown.map((l) => <LineView key={`${l.stream}-${l.n}`} line={l} matches={matchesByLine.get(l.n) ?? []} current={current} wrap={wrap} />)}
            </div>

            <footer className="flex flex-wrap gap-x-4 border-t bg-muted/40 px-3 py-1 text-xs text-muted-foreground">
                <span>{lines.length.toLocaleString()} {lines.length === 1 ? "line" : "lines"}</span>
                {data && !data.combined ? <span>Lines marked ! are stderr. stdout is listed first, then stderr.</span> : null}
                {data?.running ? <span>Refreshing every {POLL_MS / 1000} seconds.</span> : null}
            </footer>
        </div>
    );
}
