"use client";

// The article editor: a Markdown text box with a toolbar and a live preview (beside the text on a wide screen, on its own tab on a
// phone). Pasting from BookStack, Confluence, a web page, Word or Outlook turns the formatting into Markdown, tables included.
import * as React from "react";
import { Bold, ClipboardPaste, Code, FileCode2, Image as ImageIcon, Italic, Link as LinkIcon, List, ListChecks, ListOrdered, Minus, Quote, Strikethrough, Table as TableIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/use-toast";
import { ArticleBody } from "@/components/kb/article-body";
import { kb, type KbCategory } from "@/lib/kb-api";
import { convertHtml, convertHtmlInMarkdown, looksLikeHtml } from "@/lib/kb/html-to-markdown";
import * as ops from "@/lib/kb/editor-ops";

export type Draft = { title: string; body: string; tags: string; categoryId: string; status: "draft" | "published"; customerVisible: boolean; note: string };
export const EMPTY_DRAFT: Draft = { title: "", body: "", tags: "", categoryId: "", status: "draft", customerVisible: false, note: "" };

function parseTags(s: string): string[] {
    return [...new Set(s.split(/[,\n]/).map((t) => t.trim().toLowerCase().replace(/^#/, "").replace(/\s+/g, "-")).filter(Boolean))];
}

const MAX_BODY = 100_000;

function ToolButton({ label, onClick, children, active }: { label: string; onClick: () => void; children: React.ReactNode; active?: boolean }) {
    return (
        <button type="button" title={label} aria-label={label} aria-pressed={active} onMouseDown={(e) => e.preventDefault()} onClick={onClick} className={`inline-flex h-8 w-8 items-center justify-center rounded-md text-muted-foreground hover:bg-muted hover:text-foreground ${active ? "bg-muted text-foreground" : ""}`}>
            {children}
        </button>
    );
}

type PasteNotice = { before: string; start: number; plain: string; warnings: string[] } | null;

export function ArticleEditor({ id, initial, categories, onSaved, onCancel }: { id: string | null; initial: Draft; categories: KbCategory[]; onSaved: (id: string) => void; onCancel: () => void }) {
    const [d, setD] = React.useState<Draft>(initial);
    const [tab, setTab] = React.useState<"write" | "preview">("write");
    const [saving, setSaving] = React.useState(false);
    const [tableOpen, setTableOpen] = React.useState(false);
    const [tableRows, setTableRows] = React.useState(3);
    const [tableCols, setTableCols] = React.useState(3);
    const [notice, setNotice] = React.useState<PasteNotice>(null);
    const [scroller, setScroller] = React.useState<HTMLDivElement | null>(null);
    const area = React.useRef<HTMLTextAreaElement>(null);
    const set = <K extends keyof Draft>(k: K, v: Draft[K]) => setD((x) => ({ ...x, [k]: v }));
    const tags = parseTags(d.tags);
    const previewText = React.useDeferredValue(d.body);
    const hasHtml = looksLikeHtml(d.body);

    async function save() {
        if (!d.title.trim()) { toast({ title: "The article needs a title", variant: "destructive" }); return; }
        if (d.body.length > MAX_BODY) { toast({ title: "The article is too long", description: `The limit is ${MAX_BODY.toLocaleString()} characters.`, variant: "destructive" }); return; }
        setSaving(true);
        try {
            const body = { title: d.title.trim(), body: d.body, tags, categoryId: d.categoryId || null, status: d.status, customerVisible: d.customerVisible, note: d.note.trim() || undefined };
            if (id) {
                await kb.update(id, body);
                onSaved(id);
            } else {
                const r = await kb.create(body);
                onSaved(r.id);
            }
            toast({ title: "Saved" });
        } catch (e: any) {
            toast({ title: "Could not save", description: e?.message, variant: "destructive" });
        } finally {
            setSaving(false);
        }
    }

    /** Applies a toolbar edit to the text box, keeping the selection where the edit says. */
    function apply(fn: (text: string, start: number, end: number) => ops.Edit) {
        const el = area.current;
        const text = d.body;
        const start = el?.selectionStart ?? text.length;
        const end = el?.selectionEnd ?? text.length;
        const r = fn(text, start, end);
        setD((x) => ({ ...x, body: r.text }));
        setNotice(null);
        requestAnimationFrame(() => {
            const t = area.current;
            if (!t) return;
            t.focus();
            t.setSelectionRange(r.start, r.end);
        });
    }

    /** Puts text at the cursor through the browser, so the browser's own undo still works; falls back to setting the text. */
    function insertAtCursor(insert: string) {
        const el = area.current;
        if (!el) return;
        el.focus();
        if (typeof document.execCommand === "function" && document.execCommand("insertText", false, insert)) return;
        apply((t, s, e) => ops.insertText(t, s, e, insert));
    }

    function onPaste(e: React.ClipboardEvent<HTMLTextAreaElement>) {
        const cd = e.clipboardData;
        const html = cd.getData("text/html");
        const plain = cd.getData("text/plain");
        // code copied out of an editor arrives as coloured HTML: keep it as it was typed
        if (!html || Array.from(cd.types).includes("vscode-editor-data") || ops.insideFence(d.body, e.currentTarget.selectionStart)) return;
        const conv = convertHtml(html);
        if (!conv.markdown || conv.markdown.replace(/\s+/g, " ").trim() === plain.replace(/\s+/g, " ").trim()) return;
        e.preventDefault();
        const start = e.currentTarget.selectionStart;
        const before = d.body;
        const lead = start > 0 && !before.slice(0, start).endsWith("\n") && /^(\||#|-|\d+\.|>|```)/.test(conv.markdown) && conv.markdown.includes("\n") ? "\n\n" : "";
        insertAtCursor(lead + conv.markdown);
        setNotice({ before, start, plain, warnings: conv.warnings });
    }

    function undoConversion() {
        if (!notice) return;
        const { before, start, plain } = notice;
        const r = ops.insertText(before, start, start, plain);
        setD((x) => ({ ...x, body: r.text }));
        setNotice(null);
        requestAnimationFrame(() => { area.current?.focus(); area.current?.setSelectionRange(r.end, r.end); });
    }

    async function pastePlain() {
        try {
            const text = await navigator.clipboard.readText();
            if (!text) { toast({ title: "The clipboard has no text" }); return; }
            insertAtCursor(text);
            setNotice(null);
        } catch {
            toast({ title: "The browser did not allow reading the clipboard", description: "Press Ctrl+Shift+V (Cmd+Shift+V on a Mac) in the text box to paste without formatting.", variant: "destructive" });
        }
    }

    function convertBody() {
        const el = area.current;
        const s = el?.selectionStart ?? 0;
        const e = el?.selectionEnd ?? 0;
        const onSelection = e > s;
        const source = onSelection ? d.body.slice(s, e) : d.body;
        const r = convertHtmlInMarkdown(source);
        if (!r.changed) { toast({ title: "No HTML found", description: onSelection ? "The selected text has no HTML in it." : "The article has no HTML in it." }); return; }
        setD((x) => ({ ...x, body: onSelection ? x.body.slice(0, s) + r.markdown + x.body.slice(e) : r.markdown }));
        setNotice(null);
        toast({ title: "Converted to Markdown", description: r.warnings.length ? r.warnings.join(" ") : undefined });
    }

    const writeVisible = tab === "write" ? "block" : "hidden";
    const previewVisible = tab === "preview" ? "block" : "hidden";

    return (
        <form className="space-y-4" onSubmit={(ev) => { ev.preventDefault(); void save(); }}>
            <div className="space-y-1.5">
                <Label htmlFor="kb-title">Title</Label>
                <Input id="kb-title" value={d.title} maxLength={200} onChange={(e) => set("title", e.target.value)} placeholder="What the article is about, in the words someone would search for" autoFocus={!id} />
            </div>
            <div className="grid gap-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                    <Label htmlFor="kb-category">Category</Label>
                    <select id="kb-category" value={d.categoryId} onChange={(e) => set("categoryId", e.target.value)} className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
                        <option value="">No category</option>
                        {categories.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                    </select>
                </div>
                <div className="space-y-1.5">
                    <Label htmlFor="kb-tags">Tags</Label>
                    <Input id="kb-tags" value={d.tags} onChange={(e) => set("tags", e.target.value)} placeholder="printing, windows, vpn" />
                    <p className="text-xs text-muted-foreground">Separate with commas. Up to 10. {tags.length ? `Saved as: ${tags.map((t) => `#${t}`).join(" ")}` : ""}</p>
                </div>
            </div>

            <div className="space-y-1.5">
                <div className="flex items-center justify-between gap-2">
                    <Label htmlFor="kb-body">Article</Label>
                    <div className="inline-flex rounded-md border text-xs lg:hidden" role="tablist" aria-label="Editor view">
                        <button type="button" role="tab" aria-selected={tab === "write"} className={`px-3 py-1 ${tab === "write" ? "bg-muted font-medium" : ""}`} onClick={() => setTab("write")}>Write</button>
                        <button type="button" role="tab" aria-selected={tab === "preview"} className={`px-3 py-1 ${tab === "preview" ? "bg-muted font-medium" : ""}`} onClick={() => setTab("preview")}>Preview</button>
                    </div>
                </div>

                <div className={`${writeVisible} lg:block`}>
                    <div className="flex flex-wrap items-center gap-0.5 rounded-t-md border border-b-0 bg-muted/30 px-1.5 py-1" role="toolbar" aria-label="Formatting">
                        <select aria-label="Heading level" value="" onChange={(e) => { if (e.target.value !== "") apply((t, s, en) => ops.heading(t, s, en, Number(e.target.value))); }} className="mr-1 h-8 rounded-md border border-input bg-background px-1.5 text-xs">
                            <option value="">Heading</option>
                            <option value="0">Normal text</option>
                            {[1, 2, 3, 4].map((n) => <option key={n} value={n}>Heading {n}</option>)}
                        </select>
                        <ToolButton label="Bold" onClick={() => apply((t, s, e) => ops.wrap(t, s, e, "**", "**", "bold text"))}><Bold className="h-4 w-4" aria-hidden /></ToolButton>
                        <ToolButton label="Italic" onClick={() => apply((t, s, e) => ops.wrap(t, s, e, "*", "*", "italic text"))}><Italic className="h-4 w-4" aria-hidden /></ToolButton>
                        <ToolButton label="Strikethrough" onClick={() => apply((t, s, e) => ops.wrap(t, s, e, "~~", "~~", "text"))}><Strikethrough className="h-4 w-4" aria-hidden /></ToolButton>
                        <span className="mx-1 h-5 w-px bg-border" aria-hidden />
                        <ToolButton label="Bulleted list" onClick={() => apply((t, s, e) => ops.prefixLines(t, s, e, "bullet"))}><List className="h-4 w-4" aria-hidden /></ToolButton>
                        <ToolButton label="Numbered list" onClick={() => apply((t, s, e) => ops.prefixLines(t, s, e, "number"))}><ListOrdered className="h-4 w-4" aria-hidden /></ToolButton>
                        <ToolButton label="Task list" onClick={() => apply((t, s, e) => ops.prefixLines(t, s, e, "task"))}><ListChecks className="h-4 w-4" aria-hidden /></ToolButton>
                        <ToolButton label="Quote" onClick={() => apply((t, s, e) => ops.prefixLines(t, s, e, "quote"))}><Quote className="h-4 w-4" aria-hidden /></ToolButton>
                        <span className="mx-1 h-5 w-px bg-border" aria-hidden />
                        <ToolButton label="Code (inline, or a block for several lines)" onClick={() => apply(ops.code)}><Code className="h-4 w-4" aria-hidden /></ToolButton>
                        <ToolButton label="Link" onClick={() => apply((t, s, e) => ops.link(t, s, e))}><LinkIcon className="h-4 w-4" aria-hidden /></ToolButton>
                        <ToolButton label="Image" onClick={() => apply((t, s, e) => ops.image(t, s, e))}><ImageIcon className="h-4 w-4" aria-hidden /></ToolButton>
                        <ToolButton label="Table" active={tableOpen} onClick={() => setTableOpen((o) => !o)}><TableIcon className="h-4 w-4" aria-hidden /></ToolButton>
                        <ToolButton label="Horizontal rule" onClick={() => apply((t, s, e) => ops.insertBlock(t, s, e, "---"))}><Minus className="h-4 w-4" aria-hidden /></ToolButton>
                        <span className="mx-1 hidden h-5 w-px bg-border sm:block" aria-hidden />
                        <ToolButton label="Paste as plain text" onClick={() => void pastePlain()}><ClipboardPaste className="h-4 w-4" aria-hidden /></ToolButton>
                        <Button type="button" size="sm" variant={hasHtml ? "default" : "ghost"} className="ml-auto h-8 gap-1.5 px-2 text-xs" onClick={convertBody} title="Turns HTML in the article (or in the selected text) into Markdown">
                            <FileCode2 className="h-4 w-4" aria-hidden />Convert HTML to Markdown
                        </Button>
                    </div>
                    {tableOpen ? (
                        <div className="flex flex-wrap items-end gap-3 border border-b-0 bg-muted/10 px-3 py-2 text-sm">
                            <div className="space-y-1"><Label htmlFor="kb-table-rows" className="text-xs">Rows (below the header)</Label><Input id="kb-table-rows" type="number" min={1} max={50} value={tableRows} onChange={(e) => setTableRows(Number(e.target.value))} className="h-8 w-24" /></div>
                            <div className="space-y-1"><Label htmlFor="kb-table-cols" className="text-xs">Columns</Label><Input id="kb-table-cols" type="number" min={1} max={12} value={tableCols} onChange={(e) => setTableCols(Number(e.target.value))} className="h-8 w-24" /></div>
                            <Button type="button" size="sm" onClick={() => { apply((t, s, e) => ops.insertBlock(t, s, e, ops.tableMarkdown(tableRows, tableCols))); setTableOpen(false); }}>Insert table</Button>
                            <Button type="button" size="sm" variant="ghost" onClick={() => setTableOpen(false)}>Cancel</Button>
                        </div>
                    ) : null}
                </div>

                <div className="grid gap-3 lg:grid-cols-2">
                    <div className={`${writeVisible} lg:block`}>
                        <textarea
                            id="kb-body"
                            ref={area}
                            value={d.body}
                            onChange={(e) => set("body", e.target.value)}
                            onPaste={onPaste}
                            rows={22}
                            spellCheck
                            className="block min-h-[20rem] w-full rounded-b-md border border-input bg-background px-3 py-2 font-mono text-sm leading-relaxed placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring lg:h-[32rem]"
                            placeholder={"Steps, one per line:\n\n1. Open **Services**\n2. Restart `Print Spooler`\n\nPaste from BookStack, Confluence, Word or a web page and the formatting, tables included, becomes Markdown."}
                        />
                    </div>
                    <div className={`${previewVisible} lg:block`}>
                        <div ref={setScroller} className="min-h-[20rem] overflow-auto rounded-md border bg-card p-4 lg:h-[32rem]" aria-label="Preview">
                            {previewText.trim() ? <ArticleBody text={previewText} placement="top" scroller={scroller} /> : <p className="text-sm text-muted-foreground">Nothing to preview yet.</p>}
                        </div>
                    </div>
                </div>

                {notice ? (
                    <p role="status" className="flex flex-wrap items-center gap-2 rounded-md border border-sky-500/40 bg-sky-500/10 px-3 py-2 text-xs">
                        <span>Pasted formatting was converted to Markdown.{notice.warnings.length ? ` ${notice.warnings.join(" ")}` : ""}</span>
                        <button type="button" className="underline underline-offset-2" onClick={undoConversion}>Paste as plain text instead</button>
                    </p>
                ) : null}
                <p className="text-xs text-muted-foreground">
                    Markdown: **bold**, *italic*, `code`, [links](https://example.com), lists, task lists, quotes, headings, code blocks and tables. {d.body.length.toLocaleString()} of {MAX_BODY.toLocaleString()} characters.
                </p>
            </div>

            <div className="grid gap-4 rounded-lg border p-4 sm:grid-cols-2">
                <div className="space-y-1.5">
                    <Label htmlFor="kb-status">Status</Label>
                    <select id="kb-status" value={d.status} onChange={(e) => set("status", e.target.value as Draft["status"])} className="h-10 w-full rounded-md border border-input bg-background px-3 text-sm">
                        <option value="draft">Draft: only people who can write articles see it</option>
                        <option value="published">Published: every technician can read it</option>
                    </select>
                </div>
                <div className="flex items-start gap-3">
                    <Switch id="kb-customers" checked={d.customerVisible} onCheckedChange={(v) => set("customerVisible", v)} />
                    <div>
                        <Label htmlFor="kb-customers">Visible to customers</Label>
                        <p className="text-xs text-muted-foreground">Shown in the client portal once published. Anything written here can be read by every customer with a portal account, so keep internal details out.</p>
                    </div>
                </div>
            </div>
            {id ? (
                <div className="space-y-1.5">
                    <Label htmlFor="kb-note">What changed (optional)</Label>
                    <Input id="kb-note" value={d.note} maxLength={200} onChange={(e) => set("note", e.target.value)} placeholder="Shown in the version history" />
                </div>
            ) : null}
            <div className="flex flex-wrap gap-2">
                <Button type="submit" disabled={saving}>{saving ? "Saving…" : id ? "Save article" : "Create article"}</Button>
                <Button type="button" variant="outline" onClick={onCancel} disabled={saving}>Cancel</Button>
            </div>
        </form>
    );
}
