"use client";

// Email templates: every email the system sends by itself, grouped by area, with one shared frame (logo, colour, signature, footer)
// and an editor for each email's subject and body (plain text or HTML), a live preview, a test send, reset, and its history.
import * as React from "react";
import { History, Palette } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Switch } from "@/components/ui/switch";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { jfetch } from "@/lib/api";
import type { ToastFn } from "../types";

const messageOf = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try { const j = JSON.parse(raw) as { message?: string | string[] }; return Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw; } catch { return raw; }
};

type Variable = { name: string; description: string; sample: string };
type Format = "text" | "html";
type EmailTemplate = {
    key: string; label: string; description: string; purpose: string; area: string; areaLabel: string; recipient: string;
    variables: Variable[]; required: string[]; subject: string; body: string; format: Format;
    defaultSubject: string; defaultBody: string; customized: boolean; version: number; updatedAt: string | null;
};
type Preview = { subject: string; body: string; html: string | null; unknown: string[]; missing: string[]; sanitised: boolean };
type Version = { id: string; version: number; action: string; subject: string; body: string; format: Format; changedBy: string | null; at: string };

const AREAS = ["tickets", "billing", "reports", "alerts", "accounts", "system"];
const VAR = /\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}/gi;
const escapeHtml = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
/** Plain text as simple HTML paragraphs, for when someone switches a wording to HTML. */
const textToHtml = (t: string) => t.split(/\n{2,}/).filter((p) => p.trim()).map((p) => `<p>${escapeHtml(p).replace(/\n/g, "<br>")}</p>`).join("\n");

export default function EmailTemplatesPanel({ push }: { push: ToastFn }) {
    const [items, setItems] = React.useState<EmailTemplate[] | null>(null);
    const [key, setKey] = React.useState<string>("");

    const load = React.useCallback(async () => {
        try {
            const r = (await jfetch<{ items: EmailTemplate[] }>("/api/admin/email-templates")).items;
            setItems(r);
            const wanted = typeof window !== "undefined" ? new URLSearchParams(window.location.search).get("template") : null;
            setKey((k) => k || (wanted && r.some((i) => i.key === wanted) ? wanted : r[0]?.key || ""));
        } catch (e) {
            setItems([]);
            push({ title: "Could not load email templates", desc: messageOf(e), kind: "destructive" });
        }
    }, [push]);
    React.useEffect(() => { void load(); }, [load]);

    if (!items) return <div className="p-4 text-sm text-muted-foreground">Loading…</div>;
    const current = items.find((i) => i.key === key);
    const groups = AREAS.map((a) => ({ area: a, list: items.filter((i) => i.area === a) })).filter((g) => g.list.length > 0);

    return (
        <div className="grid gap-4 md:grid-cols-[16rem_1fr]">
            <nav className="grid content-start gap-3" aria-label="Emails">
                <button onClick={() => setKey("__frame")} aria-current={key === "__frame"} className={`flex items-center gap-2 rounded-md border px-3 py-2 text-left text-sm font-medium ${key === "__frame" ? "border-primary bg-primary/5" : "hover:bg-muted/50"}`}>
                    <Palette className="h-4 w-4" aria-hidden /> Shared frame (all emails)
                </button>
                {groups.map((g) => (
                    <div key={g.area}>
                        <div className="mb-1 px-1 text-xs font-semibold uppercase tracking-wide text-muted-foreground">{g.list[0].areaLabel}</div>
                        <ul className="grid gap-1">
                            {g.list.map((i) => (
                                <li key={i.key}>
                                    <button onClick={() => setKey(i.key)} aria-current={i.key === key} className={`w-full rounded-md border px-3 py-2 text-left text-sm ${i.key === key ? "border-primary bg-primary/5" : "hover:bg-muted/50"}`}>
                                        <div className="font-medium">{i.label}</div>
                                        <div className="text-xs text-muted-foreground">{i.customized ? "Edited" : "Built-in wording"}</div>
                                    </button>
                                </li>
                            ))}
                        </ul>
                    </div>
                ))}
            </nav>
            {key === "__frame" ? <FramePanel push={push} /> : current ? <EmailEditor key={current.key + current.version + current.customized} t={current} push={push} onChanged={load} /> : null}
        </div>
    );
}

/* ------------------------------ one email ------------------------------ */

function EmailEditor({ t, push, onChanged }: { t: EmailTemplate; push: ToastFn; onChanged: () => Promise<void> }) {
    const [subject, setSubject] = React.useState(t.subject);
    const [body, setBody] = React.useState(t.body);
    const [format, setFormat] = React.useState<Format>(t.format);
    const [preview, setPreview] = React.useState<Preview | null>(null);
    const [view, setView] = React.useState<"email" | "text">("email");
    const [problem, setProblem] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [to, setTo] = React.useState("");
    const [testResult, setTestResult] = React.useState<{ ok: boolean; message: string } | null>(null);
    const [history, setHistory] = React.useState<Version[] | null>(null);
    const [restoredFrom, setRestoredFrom] = React.useState<string | null>(null);
    const subjectRef = React.useRef<HTMLInputElement>(null);
    const bodyRef = React.useRef<HTMLTextAreaElement>(null);
    const lastField = React.useRef<"subject" | "body">("body");

    const changed = subject !== t.subject || body !== t.body || format !== t.format;
    const known = React.useMemo(() => new Set(t.variables.map((v) => v.name)), [t.variables]);
    const unknown = React.useMemo(() => [...new Set([...`${subject} ${body}`.matchAll(VAR)].map((m) => m[1].toLowerCase()))].filter((n) => !known.has(n)), [subject, body, known]);

    React.useEffect(() => {
        let cancelled = false;
        const timer = window.setTimeout(async () => {
            try {
                const r = await jfetch<Preview>(`/api/admin/email-templates/${t.key}/preview`, { method: "POST", body: { subject, body, format } });
                if (cancelled) return;
                setPreview(r);
                setProblem(null);
            } catch (e) {
                if (!cancelled) setProblem(messageOf(e));
            }
        }, 300);
        return () => { cancelled = true; window.clearTimeout(timer); };
    }, [t.key, subject, body, format]);

    function insert(name: string) {
        const token = `{{${name}}}`;
        const useSubject = lastField.current === "subject";
        const el = useSubject ? subjectRef.current : bodyRef.current;
        const text = useSubject ? subject : body;
        const at = el?.selectionStart ?? text.length;
        const end = el?.selectionEnd ?? at;
        const next = text.slice(0, at) + token + text.slice(end);
        if (useSubject) setSubject(next); else setBody(next);
        requestAnimationFrame(() => { el?.focus(); el?.setSelectionRange(at + token.length, at + token.length); });
    }

    function switchFormat(next: Format) {
        if (next === format) return;
        if (next === "html") setBody((b) => textToHtml(b));
        else if (!window.confirm("Switch back to plain text? The HTML markup is removed from the text box (you can still cancel by not saving).")) return;
        else setBody((b) => b.replace(/<br\s*\/?>/gi, "\n").replace(/<\/p>/gi, "\n\n").replace(/<[^>]*>/g, "").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&").trim());
        setFormat(next);
    }

    async function save() {
        setBusy(true);
        try {
            const r = await jfetch<{ sanitised?: boolean }>(`/api/admin/email-templates/${t.key}`, { method: "PUT", body: { subject, body, format, ...(restoredFrom ? { restoredFrom } : {}) } });
            push({ title: `${t.label} saved`, desc: r.sanitised ? "Some markup that is not allowed in emails was removed." : undefined, kind: "success" });
            await onChanged();
        } catch (e) {
            push({ title: "Could not save", desc: messageOf(e), kind: "destructive" });
        } finally {
            setBusy(false);
        }
    }

    async function reset() {
        if (!window.confirm("Go back to the built-in wording? Your edits to this email are lost (the history keeps them).")) return;
        setBusy(true);
        try {
            if (t.customized) await jfetch(`/api/admin/email-templates/${t.key}`, { method: "DELETE" });
            push({ title: "Built-in wording restored", kind: "success" });
            await onChanged();
        } catch (e) {
            push({ title: "Could not reset", desc: messageOf(e), kind: "destructive" });
        } finally {
            setBusy(false);
        }
    }

    async function sendTest() {
        setBusy(true);
        setTestResult(null);
        try {
            setTestResult(await jfetch<{ ok: boolean; message: string }>(`/api/admin/email-templates/${t.key}/test`, { method: "POST", body: { to, subject, body, format } }));
        } catch (e) {
            setTestResult({ ok: false, message: messageOf(e) });
        } finally {
            setBusy(false);
        }
    }

    async function openHistory() {
        try {
            setHistory((await jfetch<{ items: Version[] }>(`/api/admin/email-templates/${t.key}/history`)).items);
        } catch (e) {
            push({ title: "Could not load the history", desc: messageOf(e), kind: "destructive" });
        }
    }

    const isTicket = t.area === "tickets" && t.key.startsWith("ticket_");

    return (
        <div className="grid min-w-0 gap-4">
            <div>
                <h3 className="text-base font-semibold">{t.label}</h3>
                <p className="text-sm text-muted-foreground">{t.description}</p>
                <p className="mt-1 text-xs text-muted-foreground">
                    Goes to: <b>{t.recipient || "the people it is set up for"}</b>. Sent through the <b>{t.purpose.replace("_", " ")}</b> mailbox set up under SMTP.
                    {isTicket ? <> Choose when it is sent in <a className="underline underline-offset-2" href="/administration?tab=ticket_emails">Ticket emails</a>.</> : null}
                </p>
            </div>

            <div className="flex flex-wrap items-center gap-2 text-sm">
                <span className="text-muted-foreground">Written as</span>
                <div role="tablist" aria-label="Format" className="inline-flex rounded-lg border p-0.5">
                    {([["text", "Plain text"], ["html", "HTML"]] as [Format, string][]).map(([f, n]) => (
                        <button key={f} role="tab" aria-selected={format === f} onClick={() => switchFormat(f)} className={`rounded-md px-3 py-1 font-medium ${format === f ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>{n}</button>
                    ))}
                </div>
                <span className="text-xs text-muted-foreground">{format === "text" ? "Paragraphs and web addresses are formatted for you." : "Code view. Scripts, forms and unsafe links are removed when you save."}</span>
                <Button variant="ghost" size="sm" className="ml-auto" onClick={() => void openHistory()}><History className="mr-1.5 h-4 w-4" aria-hidden /> History{t.version ? ` (v${t.version})` : ""}</Button>
            </div>

            <div className="grid gap-1">
                <Label htmlFor="et-subject">Subject</Label>
                <Input id="et-subject" ref={subjectRef} value={subject} maxLength={200} onFocus={() => { lastField.current = "subject"; }} onChange={(e) => setSubject(e.target.value)} />
            </div>
            <div className="grid gap-1">
                <Label htmlFor="et-body">{format === "html" ? "HTML" : "Text"}</Label>
                <Textarea id="et-body" ref={bodyRef} rows={12} value={body} className="font-mono text-sm" onFocus={() => { lastField.current = "body"; }} onChange={(e) => setBody(e.target.value)} />
            </div>

            {unknown.length > 0 ? (
                <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/5 p-2 text-sm text-destructive">
                    {unknown.map((n) => `{{${n}}}`).join(", ")} {unknown.length === 1 ? "is not a variable" : "are not variables"} this email has. {unknown.length === 1 ? "It shows" : "They show"} as empty in the preview and the email cannot be saved until you remove or fix {unknown.length === 1 ? "it" : "them"}.
                </p>
            ) : null}
            {preview && preview.missing.length > 0 ? <p role="alert" className="text-sm text-destructive">The text must include {preview.missing.map((m) => `{{${m}}}`).join(", ")}.</p> : null}

            <div>
                <div className="mb-1 text-sm font-medium">Variables <span className="font-normal text-muted-foreground">(click to put one where the cursor is; values are made safe for you)</span></div>
                <div className="flex flex-wrap gap-1.5">
                    {t.variables.map((v) => (
                        <button key={v.name} type="button" onClick={() => insert(v.name)} title={`${v.description}. For example: ${v.sample}`} className="rounded-full border px-2.5 py-0.5 font-mono text-xs hover:bg-muted">
                            {`{{${v.name}}}`}
                        </button>
                    ))}
                </div>
                {t.required.length > 0 ? <p className="mt-1 text-xs text-muted-foreground">Must include {t.required.map((r) => `{{${r}}}`).join(", ")}.</p> : null}
            </div>

            <div className="rounded-lg border bg-muted/20 p-3">
                <div className="mb-2 flex flex-wrap items-center gap-2">
                    <div className="text-xs font-medium uppercase tracking-wide text-muted-foreground">Preview with sample values</div>
                    <div role="tablist" aria-label="Preview as" className="ml-auto inline-flex rounded-lg border p-0.5 text-xs">
                        {([["email", "Email"], ["text", "Plain text part"]] as ["email" | "text", string][]).map(([v, n]) => (
                            <button key={v} role="tab" aria-selected={view === v} onClick={() => setView(v)} className={`rounded-md px-2.5 py-0.5 font-medium ${view === v ? "bg-primary text-primary-foreground" : "text-muted-foreground"}`}>{n}</button>
                        ))}
                    </div>
                </div>
                {problem ? (
                    <p role="alert" className="text-sm text-destructive">{problem}</p>
                ) : preview ? (
                    <div className="grid gap-2 text-sm">
                        <div><span className="text-muted-foreground">Subject: </span><b>{preview.subject}</b></div>
                        {view === "email" && preview.html ? (
                            <iframe title="Email preview" sandbox="" srcDoc={preview.html} className="h-[28rem] w-full rounded border bg-white" />
                        ) : (
                            <pre className="whitespace-pre-wrap break-words rounded border bg-background p-3 font-sans">{preview.body}</pre>
                        )}
                        {view === "email" && !preview.html ? <p className="text-xs text-muted-foreground">The shared frame is switched off, so this email goes out as plain text.</p> : null}
                    </div>
                ) : <p className="text-sm text-muted-foreground">Loading…</p>}
            </div>

            <div className="flex flex-wrap items-end gap-2">
                <div className="grid gap-1">
                    <Label htmlFor="et-to">Send a test to</Label>
                    <Input id="et-to" type="email" value={to} onChange={(e) => setTo(e.target.value)} placeholder="you@example.com" className="w-64 max-w-full" />
                </div>
                <Button variant="outline" onClick={() => void sendTest()} disabled={busy || !to.trim() || !!problem}>Send test</Button>
                <div className="ml-auto flex gap-2">
                    {t.customized || changed ? <Button variant="outline" onClick={() => void reset()} disabled={busy}>Use built-in wording</Button> : null}
                    <Button onClick={() => void save()} disabled={busy || !changed || !!problem || unknown.length > 0}>{busy ? "Working…" : "Save"}</Button>
                </div>
            </div>
            {testResult ? <p role="status" className={`text-sm ${testResult.ok ? "text-green-600" : "text-destructive"}`}>{testResult.message}</p> : null}

            <Dialog open={!!history} onOpenChange={(o) => { if (!o) setHistory(null); }}>
                <DialogContent className="max-h-[90vh] max-w-2xl overflow-y-auto">
                    <DialogHeader>
                        <DialogTitle>History of {t.label}</DialogTitle>
                        <DialogDescription>Every save and reset: who, when, and what the wording was. Use a version to load it into the editor, then save.</DialogDescription>
                    </DialogHeader>
                    {history && history.length === 0 ? <p className="text-sm text-muted-foreground">Nobody has changed this email yet: it uses the built-in wording.</p> : null}
                    <ol className="grid gap-3">
                        {(history ?? []).map((v) => (
                            <li key={v.id} className="rounded-md border p-3 text-sm">
                                <div className="flex flex-wrap items-center gap-2">
                                    <b>Version {v.version}</b>
                                    <span className="rounded-full border px-2 text-xs">{v.action === "baseline" ? "wording from before history" : v.action === "reset" ? "reset to built-in" : v.action === "restore" ? "restored" : "saved"}</span>
                                    <span className="text-xs text-muted-foreground">{new Date(v.at).toLocaleString()}{v.changedBy ? ` by ${v.changedBy}` : ""}</span>
                                    {v.action !== "reset" ? (
                                        <Button size="sm" variant="outline" className="ml-auto" onClick={() => { setSubject(v.subject); setBody(v.body); setFormat(v.format); setRestoredFrom(v.id); setHistory(null); }}>Use this version</Button>
                                    ) : null}
                                </div>
                                <div className="mt-2 text-xs text-muted-foreground">Subject: <span className="text-foreground">{v.subject}</span></div>
                                <pre className="mt-1 max-h-40 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 font-mono text-xs">{v.action === "reset" ? "(built-in wording)" : v.body}</pre>
                            </li>
                        ))}
                    </ol>
                </DialogContent>
            </Dialog>
        </div>
    );
}

/* ------------------------------ the shared frame ------------------------------ */

type Saved = { enabled: boolean; accentColor: string | null; logoUrl: string | null; headerHtml: string | null; footerHtml: string | null; signature: string; companyDetails: string | null; footerNote: string; updatedAt: string | null };
type Effective = { accent: string; logoUrl: string | null; orgName: string; companyDetails: string };

function FramePanel({ push }: { push: ToastFn }) {
    const [saved, setSaved] = React.useState<Saved | null>(null);
    const [eff, setEff] = React.useState<Effective | null>(null);
    const [f, setF] = React.useState<Saved | null>(null);
    const [html, setHtml] = React.useState<string>("");
    const [busy, setBusy] = React.useState(false);

    const apply = React.useCallback((r: { saved: Saved; effective: Effective }) => { setSaved(r.saved); setEff(r.effective); setF(r.saved); }, []);
    React.useEffect(() => {
        jfetch<{ saved: Saved; effective: Effective }>("/api/admin/email-frame").then(apply).catch((e) => push({ title: "Could not load the frame", desc: messageOf(e), kind: "destructive" }));
    }, [apply, push]);

    const payload = (s: Saved) => ({ enabled: s.enabled, accentColor: s.accentColor ?? "", logoUrl: s.logoUrl ?? "", headerHtml: s.headerHtml ?? "", footerHtml: s.footerHtml ?? "", signature: s.signature, companyDetails: s.companyDetails ?? "", footerNote: s.footerNote });

    React.useEffect(() => {
        if (!f) return;
        let cancelled = false;
        const timer = window.setTimeout(() => {
            jfetch<{ html: string }>("/api/admin/email-frame/preview", { method: "POST", body: payload(f) }).then((r) => { if (!cancelled) setHtml(r.html); }).catch(() => undefined);
        }, 400);
        return () => { cancelled = true; window.clearTimeout(timer); };
    }, [f]);

    if (!f || !saved || !eff) return <div className="p-4 text-sm text-muted-foreground">Loading…</div>;
    const set = <K extends keyof Saved>(k: K, v: Saved[K]) => setF((cur) => (cur ? { ...cur, [k]: v } : cur));
    const changed = JSON.stringify(payload(f)) !== JSON.stringify(payload(saved));

    async function save() {
        setBusy(true);
        try {
            apply(await jfetch<{ saved: Saved; effective: Effective }>("/api/admin/email-frame", { method: "PUT", body: payload(f as Saved) }));
            push({ title: "Email frame saved", kind: "success" });
        } catch (e) {
            push({ title: "Could not save the frame", desc: messageOf(e), kind: "destructive" });
        } finally {
            setBusy(false);
        }
    }
    async function reset() {
        if (!window.confirm("Use Branding and the company profile for everything again? Your frame settings here are cleared.")) return;
        setBusy(true);
        try {
            apply(await jfetch<{ saved: Saved; effective: Effective }>("/api/admin/email-frame", { method: "DELETE" }));
        } catch (e) {
            push({ title: "Could not reset", desc: messageOf(e), kind: "destructive" });
        } finally {
            setBusy(false);
        }
    }

    return (
        <div className="grid min-w-0 gap-4">
            <div>
                <h3 className="text-base font-semibold">Shared frame</h3>
                <p className="text-sm text-muted-foreground">
                    One frame around every email the system sends, so they look like one family. Anything left empty here comes from <a className="underline underline-offset-2" href="/administration?tab=branding">Branding</a> (logo and colour) and the <a className="underline underline-offset-2" href="/administration?tab=company">company profile</a> (name and address). Each email&rsquo;s own wording is edited in the list on the left.
                </p>
            </div>
            <label className="flex items-center gap-2 text-sm"><Switch checked={f.enabled} onCheckedChange={(v) => set("enabled", v)} aria-label="Wrap emails in the frame" /> Wrap emails in the frame (off: unedited emails go out as plain text)</label>
            <div className="grid gap-3 md:grid-cols-2">
                <div className="grid gap-1">
                    <Label htmlFor="fr-accent">Accent colour</Label>
                    <div className="flex gap-2">
                        <input aria-label="Pick a colour" type="color" value={/^#[0-9a-f]{6}$/i.test(f.accentColor ?? "") ? (f.accentColor as string) : eff.accent} onChange={(e) => set("accentColor", e.target.value)} className="h-10 w-12 rounded border" />
                        <Input id="fr-accent" value={f.accentColor ?? ""} placeholder={`${eff.accent} (from Branding)`} onChange={(e) => set("accentColor", e.target.value)} />
                    </div>
                </div>
                <div className="grid gap-1">
                    <Label htmlFor="fr-logo">Logo address</Label>
                    <Input id="fr-logo" value={f.logoUrl ?? ""} placeholder={eff.logoUrl ?? "https://… (from Branding when empty)"} onChange={(e) => set("logoUrl", e.target.value)} />
                </div>
            </div>
            <div className="grid gap-1">
                <Label htmlFor="fr-sig">Signature <span className="font-normal text-muted-foreground">(after every message)</span></Label>
                <Textarea id="fr-sig" rows={3} value={f.signature} maxLength={1000} onChange={(e) => set("signature", e.target.value)} placeholder={"Kind regards,\nThe support team"} />
            </div>
            <div className="grid gap-1">
                <Label htmlFor="fr-details">Company details <span className="font-normal text-muted-foreground">(footer)</span></Label>
                <Textarea id="fr-details" rows={3} value={f.companyDetails ?? ""} maxLength={1000} onChange={(e) => set("companyDetails", e.target.value)} placeholder={eff.companyDetails || "Address, phone, website"} />
            </div>
            <div className="grid gap-1">
                <Label htmlFor="fr-note">Footer note <span className="font-normal text-muted-foreground">(why they get it, or how to stop it)</span></Label>
                <Input id="fr-note" value={f.footerNote} maxLength={1000} onChange={(e) => set("footerNote", e.target.value)} placeholder="You receive this because you asked us for help." />
            </div>
            <details className="rounded-md border p-3">
                <summary className="cursor-pointer text-sm font-medium">Custom header and footer HTML (optional)</summary>
                <p className="my-2 text-xs text-muted-foreground">Replaces the built-in header (logo and name) or footer. You can use {"{{org_name}}"}, {"{{company_details}}"} and {"{{year}}"}. Scripts and unsafe links are removed. Leave empty to use the Email header and footer set in Branding, if you wrote any, else the built-in layout.</p>
                <div className="grid gap-2">
                    <Textarea aria-label="Header HTML" rows={4} className="font-mono text-xs" value={f.headerHtml ?? ""} onChange={(e) => set("headerHtml", e.target.value)} />
                    <Textarea aria-label="Footer HTML" rows={4} className="font-mono text-xs" value={f.footerHtml ?? ""} onChange={(e) => set("footerHtml", e.target.value)} />
                </div>
            </details>
            <div className="rounded-lg border bg-muted/20 p-3">
                <div className="mb-2 text-xs font-medium uppercase tracking-wide text-muted-foreground">Preview</div>
                <iframe title="Frame preview" sandbox="" srcDoc={html} className="h-[26rem] w-full rounded border bg-white" />
            </div>
            <div className="flex justify-end gap-2">
                <Button variant="outline" onClick={() => void reset()} disabled={busy}>Use Branding defaults</Button>
                <Button onClick={() => void save()} disabled={busy || !changed}>{busy ? "Working…" : "Save"}</Button>
            </div>
        </div>
    );
}
