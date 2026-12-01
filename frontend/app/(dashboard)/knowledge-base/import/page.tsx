"use client";

// Import from BookStack: connect with an API token, choose shelves, books, chapters and pages, say how they map onto categories
// and tags, preview (a dry run that changes nothing), import, and undo. The token is sent once and kept sealed on the server; this
// page never sees it again.
import * as React from "react";
import Link from "next/link";
import { ArrowLeft, ChevronDown, ChevronRight, Loader2, Undo2 } from "lucide-react";
import { PageHeader, PageShell } from "@/components/page-shell";
import PermGate from "@/components/perm-gate";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { toast } from "@/components/ui/use-toast";
import { fmtDateTime } from "@/components/kb/bits";
import { kb, kbImport, type BookstackBrowse, type BookstackConnection, type BookstackContents, type ImportAction, type ImportJob, type ImportRequest, type KbCategory } from "@/lib/kb-api";

const ACTION_LABEL: Record<ImportAction, string> = { created: "Create", updated: "Update", skipped: "Unchanged", conflict: "Edited here", failed: "Failed", unimportable: "Cannot import" };
const ACTION_STYLE: Record<ImportAction, string> = {
    created: "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300",
    updated: "bg-sky-500/15 text-sky-700 dark:text-sky-300",
    skipped: "bg-muted text-muted-foreground",
    conflict: "bg-amber-500/15 text-amber-700 dark:text-amber-300",
    failed: "bg-destructive/15 text-destructive",
    unimportable: "bg-destructive/15 text-destructive",
};

const selectCls = "h-10 w-full rounded-md border border-input bg-background px-3 text-sm";

/* ------------------------------------------------------------------ connection */

function ConnectionCard({ conn, onChanged }: { conn: BookstackConnection | null; onChanged: () => void }) {
    const [baseUrl, setBaseUrl] = React.useState("");
    const [tokenId, setTokenId] = React.useState("");
    const [tokenSecret, setTokenSecret] = React.useState("");
    const [allowLan, setAllowLan] = React.useState(false);
    const [busy, setBusy] = React.useState<"" | "save" | "test" | "remove">("");
    const [result, setResult] = React.useState<{ ok: boolean; message: string } | null>(null);

    React.useEffect(() => {
        if (conn?.configured) { setBaseUrl(conn.baseUrl ?? ""); setAllowLan(conn.allowLan); }
    }, [conn?.configured, conn?.baseUrl, conn?.allowLan]);

    const typed = { baseUrl: baseUrl.trim(), tokenId: tokenId.trim() || undefined, tokenSecret: tokenSecret.trim() || undefined, allowLan };
    const needsToken = !conn?.configured || (conn.baseUrl ?? "").toLowerCase() !== typed.baseUrl.replace(/\/+$/, "").toLowerCase();

    async function save() {
        setBusy("save");
        try {
            await kbImport.save({ baseUrl: typed.baseUrl, tokenId: typed.tokenId, tokenSecret: typed.tokenSecret, allowLan });
            setTokenId(""); setTokenSecret("");
            toast({ title: "Connection saved", description: "The token is stored encrypted." });
            onChanged();
            setResult(null);
        } catch (e: any) {
            toast({ title: "Could not save", description: e?.message, variant: "destructive" });
        } finally {
            setBusy("");
        }
    }
    async function test() {
        setBusy("test");
        try {
            const typedAny = tokenId || tokenSecret || (conn?.configured ? typed.baseUrl !== conn.baseUrl || allowLan !== conn.allowLan : true);
            const r = await kbImport.test(typedAny ? typed : {});
            setResult({ ok: r.ok, message: r.ok ? `Connected${r.version ? ` to BookStack ${r.version}` : ""}: ${r.books ?? 0} books${r.pages !== undefined ? `, ${r.pages} pages` : ""}.` : r.message });
            onChanged();
        } catch (e: any) {
            setResult({ ok: false, message: e?.message ?? "The test failed." });
        } finally {
            setBusy("");
        }
    }
    async function remove() {
        if (!confirm("Disconnect from BookStack? The saved token is deleted. Articles already imported are kept.")) return;
        setBusy("remove");
        try {
            await kbImport.remove();
            setBaseUrl(""); setTokenId(""); setTokenSecret(""); setAllowLan(false); setResult(null);
            onChanged();
        } catch (e: any) {
            toast({ title: "Could not disconnect", description: e?.message, variant: "destructive" });
        } finally {
            setBusy("");
        }
    }

    return (
        <section aria-labelledby="bs-connect" className="space-y-4 rounded-xl border bg-card p-4">
            <div>
                <h2 id="bs-connect" className="text-base font-semibold">1. Connect to BookStack</h2>
                <p className="text-sm text-muted-foreground">This server reads your BookStack through its API with a token. Nothing is written to BookStack.</p>
            </div>
            <details className="rounded-md border bg-muted/20 px-3 py-2 text-sm">
                <summary className="cursor-pointer font-medium">How to create an API token in BookStack</summary>
                <ol className="mt-2 list-decimal space-y-1 pl-5 text-muted-foreground">
                    <li>In BookStack, open your user menu, then <b>Edit Profile</b>, then <b>API Tokens</b>, then <b>Create Token</b>. (If you do not see it, an administrator has to give your role <b>Access System API</b> under Settings, Roles.)</li>
                    <li>Name it (for example &quot;ADG RMM import&quot;), choose an expiry, and create it.</li>
                    <li>Copy the <b>Token ID</b> and the <b>Token Secret</b> now: the secret is shown once.</li>
                    <li>The token can read what its user can read, so use a user who can view the books you want to import.</li>
                </ol>
            </details>
            <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5 sm:col-span-2">
                    <Label htmlFor="bs-url">BookStack address</Label>
                    <Input id="bs-url" value={baseUrl} onChange={(e) => setBaseUrl(e.target.value)} placeholder="https://wiki.example.com" autoComplete="off" inputMode="url" />
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="bs-token-id">Token ID{conn?.configured && conn.tokenIdHint ? <span className="ml-2 text-xs font-normal text-muted-foreground">saved: {conn.tokenIdHint}</span> : null}</Label>
                    <Input id="bs-token-id" value={tokenId} onChange={(e) => setTokenId(e.target.value)} autoComplete="off" placeholder={conn?.configured && !needsToken ? "Leave empty to keep the saved one" : ""} />
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="bs-token-secret">Token secret</Label>
                    <Input id="bs-token-secret" type="password" value={tokenSecret} onChange={(e) => setTokenSecret(e.target.value)} autoComplete="new-password" placeholder={conn?.configured && !needsToken ? "Leave empty to keep the saved one" : ""} />
                </div>
            </div>
            <div className="flex items-start gap-2">
                <Checkbox id="bs-lan" checked={allowLan} onCheckedChange={(v) => setAllowLan(v === true)} className="mt-0.5" />
                <div>
                    <Label htmlFor="bs-lan">BookStack is on my private network</Label>
                    <p className="text-xs text-muted-foreground">Tick this when BookStack has an address like 10.x.x.x, 172.16-31.x.x or 192.168.x.x. This server refuses private addresses otherwise, so it cannot be aimed at internal services. Loopback and cloud-metadata addresses are never allowed.</p>
                </div>
            </div>
            <div className="flex flex-wrap items-center gap-2">
                <Button type="button" onClick={() => void save()} disabled={!!busy || !typed.baseUrl || (needsToken && (!tokenId.trim() || !tokenSecret.trim()))}>{busy === "save" ? "Saving…" : conn?.configured ? "Save changes" : "Save connection"}</Button>
                <Button type="button" variant="outline" onClick={() => void test()} disabled={!!busy || (!conn?.configured && (!typed.baseUrl || !tokenId.trim() || !tokenSecret.trim()))}>{busy === "test" ? "Testing…" : "Test connection"}</Button>
                {conn?.configured ? <Button type="button" variant="ghost" className="text-destructive" onClick={() => void remove()} disabled={!!busy}>Disconnect</Button> : null}
            </div>
            {result ? <p role="status" className={`rounded-md border px-3 py-2 text-sm ${result.ok ? "border-emerald-500/40 bg-emerald-500/10" : "border-destructive/40 bg-destructive/10"}`}>{result.message}</p> : null}
            {!result && conn?.configured && conn.lastTestAt ? <p className="text-xs text-muted-foreground">Last test {fmtDateTime(conn.lastTestAt)}: {conn.lastTestOk ? "worked" : conn.lastTestMessage}</p> : null}
        </section>
    );
}

/* ------------------------------------------------------------------ choosing content */

type Selection = { books: Set<number>; chapters: Set<number>; pages: Set<number> };

function Browse({ sel, setSel, onLoaded }: { sel: Selection; setSel: React.Dispatch<React.SetStateAction<Selection>>; onLoaded: (b: BookstackBrowse | null) => void }) {
    const [data, setData] = React.useState<BookstackBrowse | null>(null);
    const [loading, setLoading] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [open, setOpen] = React.useState<Set<number>>(new Set());
    const [contents, setContents] = React.useState<Record<number, BookstackContents | "loading" | string>>({});

    async function load() {
        setLoading(true);
        setError(null);
        try {
            const d = await kbImport.browse();
            setData(d);
            onLoaded(d);
        } catch (e: any) {
            setError(e?.message ?? "Could not read BookStack.");
        } finally {
            setLoading(false);
        }
    }
    async function toggleOpen(id: number) {
        const o = new Set(open);
        if (o.has(id)) { o.delete(id); setOpen(o); return; }
        o.add(id); setOpen(o);
        if (!contents[id]) {
            setContents((c) => ({ ...c, [id]: "loading" }));
            try { const c = await kbImport.contents(id); setContents((m) => ({ ...m, [id]: c })); } catch (e: any) { setContents((m) => ({ ...m, [id]: e?.message ?? "Could not read the book." })); }
        }
    }
    const flip = <K extends keyof Selection>(k: K, id: number, on: boolean) => setSel((s) => { const n = new Set(s[k]); if (on) n.add(id); else n.delete(id); return { ...s, [k]: n }; });
    const shelved = new Set((data?.shelves ?? []).flatMap((s) => s.bookIds));
    const bookById = new Map((data?.books ?? []).map((b) => [b.id, b]));

    const bookRow = (id: number) => {
        const b = bookById.get(id);
        if (!b) return null;
        const c = contents[id];
        const whole = sel.books.has(id);
        return (
            <li key={id} className="rounded-md border">
                <div className="flex items-center gap-2 px-2 py-1.5">
                    <button type="button" aria-label={open.has(id) ? `Collapse ${b.name}` : `Expand ${b.name}`} aria-expanded={open.has(id)} onClick={() => void toggleOpen(id)} className="rounded p-1 text-muted-foreground hover:text-foreground">
                        {open.has(id) ? <ChevronDown className="h-4 w-4" aria-hidden /> : <ChevronRight className="h-4 w-4" aria-hidden />}
                    </button>
                    <Checkbox id={`bk-${id}`} checked={whole} onCheckedChange={(v) => flip("books", id, v === true)} />
                    <Label htmlFor={`bk-${id}`} className="flex-1 cursor-pointer font-medium">{b.name}</Label>
                    <span className="text-xs text-muted-foreground">whole book</span>
                </div>
                {open.has(id) ? (
                    <div className="border-t px-3 py-2 text-sm">
                        {c === "loading" || c === undefined ? <p className="flex items-center gap-2 text-muted-foreground"><Loader2 className="h-4 w-4 animate-spin" aria-hidden />Loading…</p> : null}
                        {typeof c === "string" && c !== "loading" ? <p role="alert" className="text-destructive">{c}</p> : null}
                        {c && typeof c === "object" ? (
                            <ul className="space-y-1">
                                {c.items.length === 0 ? <li className="text-muted-foreground">This book is empty.</li> : null}
                                {c.items.map((it) => it.type === "chapter" ? (
                                    <li key={`c${it.id}`}>
                                        <div className="flex items-center gap-2">
                                            <Checkbox id={`ch-${it.id}`} checked={whole || sel.chapters.has(it.id)} disabled={whole} onCheckedChange={(v) => flip("chapters", it.id, v === true)} />
                                            <Label htmlFor={`ch-${it.id}`} className="cursor-pointer font-medium">Chapter: {it.name}</Label>
                                            <span className="text-xs text-muted-foreground">{it.pages.length} page{it.pages.length === 1 ? "" : "s"}</span>
                                        </div>
                                        <ul className="ml-6 mt-1 space-y-1">
                                            {it.pages.map((p) => pageRow(p, whole || sel.chapters.has(it.id)))}
                                        </ul>
                                    </li>
                                ) : <li key={`p${it.id}`}>{pageRowBody(it, whole)}</li>)}
                            </ul>
                        ) : null}
                    </div>
                ) : null}
            </li>
        );
    };
    const pageRowBody = (p: { id: number; name: string; draft: boolean; imported: boolean; changedSinceImport: boolean }, covered: boolean) => (
        <div className="flex flex-wrap items-center gap-2">
            <Checkbox id={`pg-${p.id}`} checked={covered || sel.pages.has(p.id)} disabled={covered || p.draft} onCheckedChange={(v) => flip("pages", p.id, v === true)} />
            <Label htmlFor={`pg-${p.id}`} className="cursor-pointer">{p.name}</Label>
            {p.draft ? <span className="rounded bg-muted px-1.5 text-xs text-muted-foreground">draft in BookStack</span> : null}
            {p.imported ? <span className="rounded bg-emerald-500/15 px-1.5 text-xs text-emerald-700 dark:text-emerald-300">{p.changedSinceImport ? "imported, changed since" : "imported"}</span> : null}
        </div>
    );
    const pageRow = (p: Parameters<typeof pageRowBody>[0], covered: boolean) => <li key={p.id}>{pageRowBody(p, covered)}</li>;

    const total = sel.books.size + sel.chapters.size + sel.pages.size;
    return (
        <section aria-labelledby="bs-choose" className="space-y-3 rounded-xl border bg-card p-4">
            <div className="flex flex-wrap items-start justify-between gap-2">
                <div>
                    <h2 id="bs-choose" className="text-base font-semibold">2. Choose what to import</h2>
                    <p className="text-sm text-muted-foreground">Tick whole books, or open a book to pick chapters and pages. Drafts in BookStack are not imported.</p>
                </div>
                <Button type="button" variant="outline" onClick={() => void load()} disabled={loading}>{loading ? "Reading…" : data ? "Reload" : "Load shelves and books"}</Button>
            </div>
            {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
            {data ? (
                <div className="space-y-4">
                    {data.shelves.map((s) => {
                        const all = s.bookIds.length > 0 && s.bookIds.every((id) => sel.books.has(id));
                        return (
                            <div key={s.id} className="space-y-2">
                                <div className="flex items-center gap-2">
                                    <Checkbox id={`sh-${s.id}`} checked={all} onCheckedChange={(v) => setSel((cur) => { const n = new Set(cur.books); s.bookIds.forEach((id) => (v === true ? n.add(id) : n.delete(id))); return { ...cur, books: n }; })} />
                                    <Label htmlFor={`sh-${s.id}`} className="cursor-pointer text-sm font-semibold uppercase tracking-wide text-muted-foreground">Shelf: {s.name}</Label>
                                </div>
                                <ul className="space-y-2 pl-2 sm:pl-6">{s.bookIds.map(bookRow)}</ul>
                            </div>
                        );
                    })}
                    {data.books.some((b) => !shelved.has(b.id)) ? (
                        <div className="space-y-2">
                            <p className="text-sm font-semibold uppercase tracking-wide text-muted-foreground">Books not on a shelf</p>
                            <ul className="space-y-2 pl-2 sm:pl-6">{data.books.filter((b) => !shelved.has(b.id)).map((b) => bookRow(b.id))}</ul>
                        </div>
                    ) : null}
                    {data.books.length === 0 ? <p className="text-sm text-muted-foreground">This BookStack has no books the token can see.</p> : null}
                </div>
            ) : null}
            <p className="text-sm text-muted-foreground">{total} selected ({sel.books.size} book{sel.books.size === 1 ? "" : "s"}, {sel.chapters.size} chapter{sel.chapters.size === 1 ? "" : "s"}, {sel.pages.size} page{sel.pages.size === 1 ? "" : "s"}).</p>
        </section>
    );
}

/* ------------------------------------------------------------------ results */

function JobView({ job, onUndo, onCancel }: { job: ImportJob; onUndo: (id: string) => void; onCancel: (id: string) => void }) {
    const p = job.progress;
    const pct = p.total ? Math.min(100, Math.round((p.done / p.total) * 100)) : job.status === "running" ? 5 : 100;
    const items = job.summary.items ?? [];
    const [filter, setFilter] = React.useState<"" | ImportAction>("");
    const shown = filter ? items.filter((i) => i.action === filter) : items;
    const chip = (a: ImportAction, n: number) => n ? <button type="button" key={a} onClick={() => setFilter(filter === a ? "" : a)} aria-pressed={filter === a} className={`rounded-full px-2.5 py-1 text-xs font-medium ${ACTION_STYLE[a]} ${filter === a ? "ring-2 ring-ring" : ""}`}>{n} {job.dryRun ? ({ created: "to create", updated: "to update" } as Record<string, string>)[a] ?? ACTION_LABEL[a].toLowerCase() : ACTION_LABEL[a].toLowerCase()}</button> : null;
    return (
        <div className="space-y-3 rounded-lg border bg-background p-4">
            <div className="flex flex-wrap items-center gap-2">
                <h3 className="font-medium">{job.dryRun ? "Preview (nothing is changed)" : "Import"}</h3>
                <span className="text-xs text-muted-foreground">{fmtDateTime(job.createdAt)}</span>
                <span className={`rounded-full px-2 py-0.5 text-xs ${job.status === "running" ? "bg-sky-500/15" : job.status === "completed" ? "bg-emerald-500/15" : "bg-destructive/15"}`}>{job.status}{job.undoneAt ? ", undone" : ""}</span>
                <span className="ml-auto flex gap-2">
                    {job.status === "running" ? <Button size="sm" variant="outline" onClick={() => onCancel(job.id)}>Cancel</Button> : null}
                    {!job.dryRun && job.status !== "running" && !job.undoneAt && (p.created > 0 || p.updated > 0) ? <Button size="sm" variant="outline" className="gap-1.5" onClick={() => onUndo(job.id)}><Undo2 className="h-4 w-4" aria-hidden />Undo this import</Button> : null}
                </span>
            </div>
            <div role="progressbar" aria-valuenow={pct} aria-valuemin={0} aria-valuemax={100} aria-label="Progress" className="h-2 overflow-hidden rounded-full bg-muted"><div className="h-full bg-primary transition-all" style={{ width: `${pct}%` }} /></div>
            <p className="text-sm text-muted-foreground" aria-live="polite">{job.status === "running" ? `${p.phase === "reading" ? "Reading BookStack…" : `${p.done} of ${p.total ?? "?"} pages`}` : `${p.done} of ${p.total ?? p.done} pages looked at.`}{p.images.found ? ` ${job.dryRun ? `${p.images.found} images would be copied.` : `Images: ${p.images.saved} copied${p.images.failed ? `, ${p.images.failed} kept as links` : ""}.`}` : ""}{p.categoriesCreated ? ` ${p.categoriesCreated} categor${p.categoriesCreated === 1 ? "y" : "ies"} ${job.dryRun ? "would be made" : "made"}.` : ""}</p>
            {job.message ? <p role="status" className="text-sm">{job.message}</p> : null}
            <div className="flex flex-wrap gap-2">{chip("created", p.created)}{chip("updated", p.updated)}{chip("skipped", p.skipped)}{chip("conflict", p.conflicts)}{chip("unimportable", p.unimportable)}{chip("failed", p.failed)}</div>
            {items.length ? (
                <div className="max-h-96 overflow-auto rounded-md border">
                    <table className="w-full min-w-[32rem] border-collapse text-left text-sm">
                        <thead className="sticky top-0 bg-muted/80"><tr><th className="px-3 py-2">Page</th><th className="px-3 py-2">What happens</th><th className="px-3 py-2">Notes</th></tr></thead>
                        <tbody>
                            {shown.map((i) => (
                                <tr key={i.pageId} className="border-t align-top">
                                    <td className="px-3 py-2">{i.articleId ? <Link href={`/knowledge-base/${i.articleId}`} className="text-primary underline underline-offset-2">{i.title}</Link> : i.title}{i.category ? <span className="block text-xs text-muted-foreground">{i.category}</span> : null}</td>
                                    <td className="px-3 py-2"><span className={`rounded-full px-2 py-0.5 text-xs ${ACTION_STYLE[i.action]}`}>{ACTION_LABEL[i.action]}</span></td>
                                    <td className="px-3 py-2 text-xs text-muted-foreground">{[i.reason, ...(i.warnings ?? [])].filter(Boolean).join(" ")}</td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : null}
            {job.summary.itemsTruncated ? <p className="text-xs text-muted-foreground">The list shows the first 5,000 pages.</p> : null}
            {job.log.length ? (
                <details className="text-xs">
                    <summary className="cursor-pointer text-muted-foreground">Log ({job.log.length} lines)</summary>
                    <ul className="mt-1 max-h-48 space-y-0.5 overflow-auto font-mono">
                        {job.log.map((l, n) => <li key={n} className={l.level === "error" ? "text-destructive" : l.level === "warn" ? "text-amber-700 dark:text-amber-300" : "text-muted-foreground"}>{new Date(l.at).toLocaleTimeString()} {l.message}</li>)}
                    </ul>
                </details>
            ) : null}
        </div>
    );
}

/* ------------------------------------------------------------------ the page */

function ImportPage() {
    const [conn, setConn] = React.useState<BookstackConnection | null>(null);
    const [sel, setSel] = React.useState<Selection>({ books: new Set(), chapters: new Set(), pages: new Set() });
    const [categories, setCategories] = React.useState<KbCategory[]>([]);
    const [booksMap, setBooksMap] = React.useState<"category" | "single" | "none">("category");
    const [singleCat, setSingleCat] = React.useState("");
    const [chaptersMap, setChaptersMap] = React.useState<"tag" | "subcategory" | "none">("tag");
    const [status, setStatus] = React.useState<"draft" | "published">("draft");
    const [overwrite, setOverwrite] = React.useState(false);
    const [images, setImages] = React.useState(true);
    const [job, setJob] = React.useState<ImportJob | null>(null);
    const [recent, setRecent] = React.useState<ImportJob[]>([]);
    const [starting, setStarting] = React.useState(false);
    const [loaded, setLoaded] = React.useState(false);

    const loadConn = React.useCallback(() => { kbImport.connection().then(setConn).catch(() => setConn({ configured: false, baseUrl: null, tokenIdHint: null, allowLan: false, lastTestAt: null, lastTestOk: null, lastTestMessage: null })); }, []);
    const loadRecent = React.useCallback(() => { kbImport.jobs().then((r) => setRecent(r.items)).catch(() => null); }, []);
    React.useEffect(() => { loadConn(); loadRecent(); kb.categories().then(setCategories).catch(() => null); }, [loadConn, loadRecent]);

    // follow a running job
    React.useEffect(() => {
        if (!job || job.status !== "running") return;
        const t = setInterval(() => {
            kbImport.job(job.id).then((j) => { setJob(j); if (j.status !== "running") loadRecent(); }).catch(() => null);
        }, 1500);
        return () => clearInterval(t);
    }, [job, loadRecent]);

    const count = sel.books.size + sel.chapters.size + sel.pages.size;
    const request = (dryRun: boolean): ImportRequest => ({
        selection: { books: [...sel.books], chapters: [...sel.chapters], pages: [...sel.pages] },
        mapping: { books: booksMap, ...(booksMap === "single" ? { singleCategoryId: singleCat } : {}), chapters: chaptersMap },
        status, overwriteLocalEdits: overwrite, downloadImages: images, dryRun,
    });
    async function start(dryRun: boolean) {
        if (!dryRun && !confirm("Import the chosen content into the knowledge base now? You can undo the import afterwards from this page.")) return;
        setStarting(true);
        try { setJob(await kbImport.start(request(dryRun))); } catch (e: any) { toast({ title: "Could not start", description: e?.message, variant: "destructive" }); } finally { setStarting(false); }
    }
    async function cancel(id: string) { try { setJob(await kbImport.cancel(id)); } catch (e: any) { toast({ title: "Could not cancel", description: e?.message, variant: "destructive" }); } }
    async function undo(id: string) {
        if (!confirm("Undo this import? Articles it created are deleted, and articles it updated go back to their earlier text. Anything edited here since is left alone.")) return;
        try {
            const r = await kbImport.undo(id);
            toast({ title: "Import undone", description: `${r.deleted} deleted, ${r.restored} put back, ${r.leftAlone} left alone.` });
            setJob(await kbImport.job(id));
            loadRecent();
        } catch (e: any) { toast({ title: "Could not undo", description: e?.message, variant: "destructive" }); }
    }
    async function open(id: string) { try { setJob(await kbImport.job(id)); window.scrollTo({ top: document.body.scrollHeight, behavior: "smooth" }); } catch (e: any) { toast({ title: "Could not open that run", description: e?.message, variant: "destructive" }); } }

    const ready = !!conn?.configured;
    return (
        <PageShell>
            <Link href="/knowledge-base" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground"><ArrowLeft className="h-4 w-4" aria-hidden />Knowledge base</Link>
            <PageHeader title="Import from BookStack" description="Bring books, chapters and pages into the knowledge base as articles. Running it again updates what changed and skips the rest." />
            <ConnectionCard conn={conn} onChanged={loadConn} />
            {ready ? (
                <>
                    <Browse sel={sel} setSel={setSel} onLoaded={() => setLoaded(true)} />
                    <section aria-labelledby="bs-map" className="space-y-4 rounded-xl border bg-card p-4">
                        <h2 id="bs-map" className="text-base font-semibold">3. Where it goes</h2>
                        <div className="grid gap-4 sm:grid-cols-2">
                            <div className="space-y-1.5">
                                <Label htmlFor="bs-books">Books become</Label>
                                <select id="bs-books" className={selectCls} value={booksMap} onChange={(e) => setBooksMap(e.target.value as typeof booksMap)}>
                                    <option value="category">One category per book (named after it)</option>
                                    <option value="single">All into one category I choose</option>
                                    <option value="none">No category</option>
                                </select>
                                {booksMap === "single" ? (
                                    <select aria-label="Category for everything" className={selectCls} value={singleCat} onChange={(e) => setSingleCat(e.target.value)}>
                                        <option value="">Choose a category…</option>
                                        {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                                    </select>
                                ) : null}
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="bs-chapters">Chapters become</Label>
                                <select id="bs-chapters" className={selectCls} value={chaptersMap} onChange={(e) => setChaptersMap(e.target.value as typeof chaptersMap)}>
                                    <option value="tag">A tag on each of their pages</option>
                                    <option value="subcategory">A category of their own, named &quot;Book / Chapter&quot;</option>
                                    <option value="none">Nothing (the chapter is not kept)</option>
                                </select>
                            </div>
                            <div className="space-y-1.5">
                                <Label htmlFor="bs-status">New articles are</Label>
                                <select id="bs-status" className={selectCls} value={status} onChange={(e) => setStatus(e.target.value as typeof status)}>
                                    <option value="draft">Drafts, so you can look them over first</option>
                                    <option value="published">Published for technicians</option>
                                </select>
                                <p className="text-xs text-muted-foreground">Imported articles are never shown to customers until you turn that on for each one.</p>
                            </div>
                            <div className="space-y-2">
                                <div className="flex items-start gap-2">
                                    <Checkbox id="bs-images" checked={images} onCheckedChange={(v) => setImages(v === true)} className="mt-0.5" />
                                    <div><Label htmlFor="bs-images">Copy BookStack&apos;s images into this system</Label><p className="text-xs text-muted-foreground">PNG, JPEG, GIF and WebP up to 10 MB. Other images, and images hosted elsewhere, stay linked.</p></div>
                                </div>
                                <div className="flex items-start gap-2">
                                    <Checkbox id="bs-overwrite" checked={overwrite} onCheckedChange={(v) => setOverwrite(v === true)} className="mt-0.5" />
                                    <div><Label htmlFor="bs-overwrite">Replace articles that were edited here after they were imported</Label><p className="text-xs text-muted-foreground">Off by default: such articles are left alone and listed. When on, the old text stays in the article&apos;s history.</p></div>
                                </div>
                            </div>
                        </div>
                    </section>
                    <section aria-labelledby="bs-run" className="space-y-3 rounded-xl border bg-card p-4">
                        <div>
                            <h2 id="bs-run" className="text-base font-semibold">4. Preview, then import</h2>
                            <p className="text-sm text-muted-foreground">The preview reads BookStack and lists what would happen to every page, and what cannot be imported, without changing anything.</p>
                        </div>
                        <div className="flex flex-wrap gap-2">
                            <Button type="button" variant="outline" disabled={starting || count === 0 || job?.status === "running" || (booksMap === "single" && !singleCat)} onClick={() => void start(true)}>Preview (dry run)</Button>
                            <Button type="button" disabled={starting || count === 0 || job?.status === "running" || (booksMap === "single" && !singleCat)} onClick={() => void start(false)}>Import {count ? `(${count} selected)` : ""}</Button>
                        </div>
                        {count === 0 && loaded ? <p className="text-xs text-muted-foreground">Choose at least one book, chapter or page above.</p> : null}
                        {job ? <JobView job={job} onUndo={(id) => void undo(id)} onCancel={(id) => void cancel(id)} /> : null}
                    </section>
                </>
            ) : null}
            {recent.length ? (
                <section aria-labelledby="bs-recent" className="space-y-2 rounded-xl border bg-card p-4">
                    <h2 id="bs-recent" className="text-base font-semibold">Recent runs</h2>
                    <ul className="divide-y text-sm">
                        {recent.map((j) => (
                            <li key={j.id} className="flex flex-wrap items-center gap-x-3 gap-y-1 py-2">
                                <span>{fmtDateTime(j.createdAt)}</span>
                                <span className="text-muted-foreground">{j.dryRun ? "Preview" : "Import"}</span>
                                <span className="text-muted-foreground">{j.progress.created} created, {j.progress.updated} updated, {j.progress.skipped} unchanged, {j.progress.failed + j.progress.unimportable} not imported</span>
                                <span className="rounded-full bg-muted px-2 py-0.5 text-xs">{j.status}{j.undoneAt ? ", undone" : ""}</span>
                                <Button size="sm" variant="ghost" className="ml-auto" onClick={() => void open(j.id)}>Open</Button>
                            </li>
                        ))}
                    </ul>
                </section>
            ) : null}
        </PageShell>
    );
}

export default function KnowledgeBaseImportPage() {
    return (
        <PermGate require="kb.import" title="Import into the knowledge base" message="You do not have permission to import into the knowledge base.">
            <ImportPage />
        </PermGate>
    );
}
