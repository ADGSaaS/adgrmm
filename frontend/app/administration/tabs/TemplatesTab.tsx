"use client";

// Templates: starting points for new tickets, and the wording of the emails the system sends on its own (portal
// invitation and reset, alert notifications, invoices), with variables, a live preview and a test send.
// Canned responses and snippets (reply text typed into a ticket) are not repeated here: they live in the Ticketing tab.
import * as React from "react";
import { FileSignature, Pencil, Plus, Repeat, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import { Label } from "@/components/ui/label";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { jfetch } from "@/lib/api";
import { TicketFieldInputs, useTicketFieldDefs, valuesFromSaved, valuesToBody, type FieldValues } from "@/components/tickets/ticket-custom-fields";
import type { ToastFn } from "../types";
import EmailTemplatesPanel from "./EmailTemplatesPanel";

const messageOf = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try { const j = JSON.parse(raw) as { message?: string | string[] }; return Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw; } catch { return raw; }
};

type Section = "tickets" | "emails";

export default function TemplatesTab({ push }: { push: ToastFn }) {
    const [section, setSection] = React.useState<Section>(() => (typeof window !== "undefined" && new URLSearchParams(window.location.search).get("template") ? "emails" : "tickets"));
    return (
        <div className="grid w-full min-w-0 gap-6">
            <div>
                <h2 className="flex items-center gap-2 text-xl font-semibold tracking-tight"><FileSignature className="h-5 w-5" aria-hidden /> Templates</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                    Ticket templates save typing when the same kind of ticket comes up again and again. Email templates change the wording and the look of every email the system sends by itself, in one shared frame.
                    Reply text that technicians insert into a ticket (canned responses and snippets) is managed in the{" "}
                    <a className="underline underline-offset-2" href="/administration?tab=ticketing">Ticketing tab</a>.
                </p>
            </div>
            <div role="tablist" aria-label="Kind of template" className="inline-flex w-fit rounded-lg border p-0.5 text-sm">
                {([["tickets", "Ticket templates"], ["emails", "Email templates"]] as [Section, string][]).map(([k, n]) => (
                    <button key={k} role="tab" aria-selected={section === k} onClick={() => setSection(k)} className={`rounded-md px-4 py-1.5 font-medium ${section === k ? "bg-primary text-primary-foreground" : "text-muted-foreground hover:text-foreground"}`}>{n}</button>
                ))}
            </div>
            {section === "tickets" ? <TicketTemplates push={push} /> : <EmailTemplatesPanel push={push} />}
        </div>
    );
}

/* ------------------------------ ticket templates ------------------------------ */

type TicketTemplate = { id: string; name: string; hint: string; subject: string; body: string; priority: string; customFields: Record<string, unknown> };
const PRIORITIES = ["low", "medium", "high", "urgent"];

function TicketTemplates({ push }: { push: ToastFn }) {
    const [items, setItems] = React.useState<TicketTemplate[] | null>(null);
    const [editing, setEditing] = React.useState<TicketTemplate | "new" | null>(null);
    const defs = useTicketFieldDefs();

    const load = React.useCallback(async () => {
        try {
            setItems((await jfetch<{ items: TicketTemplate[] }>("/api/ticket-templates")).items);
        } catch (e) {
            setItems([]);
            push({ title: "Could not load ticket templates", desc: messageOf(e), kind: "destructive" });
        }
    }, [push]);
    React.useEffect(() => { void load(); }, [load]);

    async function remove(t: TicketTemplate) {
        if (!window.confirm(`Delete the template "${t.name}"? Tickets already made from it are not changed.`)) return;
        try {
            await jfetch(`/api/ticket-templates/${t.id}`, { method: "DELETE" });
            await load();
        } catch (e) {
            push({ title: "Could not delete", desc: messageOf(e), kind: "destructive" });
        }
    }

    if (!items) return <div className="p-4 text-sm text-muted-foreground">Loading…</div>;
    const fieldLabel = (key: string) => defs.find((d) => d.key === key)?.label ?? key;

    return (
        <div className="grid gap-3">
            <p className="text-sm text-muted-foreground">
                On the new-ticket form, people pick a template to fill in the subject, the description and the custom fields. They can change anything before creating the ticket.
            </p>
            <div><Button size="sm" onClick={() => setEditing("new")}><Plus className="mr-1.5 h-4 w-4" aria-hidden /> New ticket template</Button></div>
            {items.length === 0 ? (
                <p className="rounded-md border border-dashed p-6 text-center text-sm text-muted-foreground">No ticket templates yet. Add one, for example &ldquo;New starter&rdquo; or &ldquo;Password reset request&rdquo;.</p>
            ) : (
                <div className="overflow-x-auto rounded-lg border">
                    <table className="w-full min-w-[640px] text-sm">
                        <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                            <tr><th className="p-2 font-medium">Template</th><th className="p-2 font-medium">Subject</th><th className="p-2 font-medium">Priority</th><th className="p-2 font-medium">Custom fields</th><th className="p-2" /></tr>
                        </thead>
                        <tbody className="divide-y">
                            {items.map((t) => (
                                <tr key={t.id}>
                                    <td className="p-2"><div className="font-medium">{t.name}</div>{t.hint ? <div className="text-xs text-muted-foreground">{t.hint}</div> : null}</td>
                                    <td className="max-w-[18rem] truncate p-2" title={t.subject}>{t.subject || <span className="text-muted-foreground">(none)</span>}</td>
                                    <td className="p-2 capitalize">{t.priority}</td>
                                    <td className="p-2 text-xs">{Object.keys(t.customFields).map(fieldLabel).join(", ") || <span className="text-muted-foreground">none</span>}</td>
                                    <td className="p-2">
                                        <div className="flex justify-end gap-1">
                                            <Button size="icon" variant="ghost" asChild aria-label={`Make ${t.name} recurring`} title="Make recurring: open a ticket from this template on a schedule"><a href={`/administration?tab=recurring_tickets&template=${t.id}`}><Repeat className="h-4 w-4" /></a></Button>
                                            <Button size="icon" variant="ghost" aria-label={`Edit ${t.name}`} onClick={() => setEditing(t)}><Pencil className="h-4 w-4" /></Button>
                                            <Button size="icon" variant="ghost" aria-label={`Delete ${t.name}`} onClick={() => void remove(t)}><Trash2 className="h-4 w-4" /></Button>
                                        </div>
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
            <TicketTemplateDialog editing={editing} defs={defs} onClose={() => setEditing(null)} onSaved={async () => { setEditing(null); await load(); }} push={push} />
        </div>
    );
}

function TicketTemplateDialog({ editing, defs, onClose, onSaved, push }: { editing: TicketTemplate | "new" | null; defs: ReturnType<typeof useTicketFieldDefs>; onClose: () => void; onSaved: () => Promise<void>; push: ToastFn }) {
    const isNew = editing === "new";
    const [name, setName] = React.useState("");
    const [hint, setHint] = React.useState("");
    const [subject, setSubject] = React.useState("");
    const [body, setBody] = React.useState("");
    const [priority, setPriority] = React.useState("medium");
    const [values, setValues] = React.useState<FieldValues>({});
    const [saving, setSaving] = React.useState(false);
    const [tried, setTried] = React.useState(false);

    React.useEffect(() => {
        if (!editing) return;
        setTried(false);
        const t = editing === "new" ? null : editing;
        setName(t?.name ?? ""); setHint(t?.hint ?? ""); setSubject(t?.subject ?? ""); setBody(t?.body ?? ""); setPriority(t?.priority ?? "medium");
        setValues(valuesFromSaved(t?.customFields ?? {}, defs));
    }, [editing, defs]);

    const nameOk = name.trim().length > 0;

    async function save() {
        setTried(true);
        if (!nameOk) return;
        setSaving(true);
        try {
            const payload = { name, hint, subject, body, priority, customFields: valuesToBody(defs, values) };
            if (isNew) await jfetch("/api/ticket-templates", { method: "POST", body: payload });
            else await jfetch(`/api/ticket-templates/${(editing as TicketTemplate).id}`, { method: "PATCH", body: payload });
            push({ title: isNew ? "Template added" : "Template saved", kind: "success" });
            await onSaved();
        } catch (e) {
            push({ title: "Could not save the template", desc: messageOf(e), kind: "destructive" });
        } finally {
            setSaving(false);
        }
    }

    return (
        <Dialog open={!!editing} onOpenChange={(o) => { if (!o) onClose(); }}>
            <DialogContent className="max-h-[90vh] max-w-xl overflow-y-auto">
                <DialogHeader>
                    <DialogTitle>{isNew ? "New ticket template" : "Edit ticket template"}</DialogTitle>
                    <DialogDescription>What a new ticket starts with when someone picks this template.</DialogDescription>
                </DialogHeader>
                <div className="grid gap-3">
                    <div className="grid gap-1">
                        <Label htmlFor="tt-name" className={tried && !nameOk ? "text-destructive" : ""}>Name</Label>
                        <Input id="tt-name" value={name} maxLength={80} onChange={(e) => setName(e.target.value)} aria-invalid={tried && !nameOk} placeholder="For example: New starter" autoFocus />
                    </div>
                    <div className="grid gap-1">
                        <Label htmlFor="tt-hint">Description <span className="font-normal text-muted-foreground">(optional, shown next to the name when picking)</span></Label>
                        <Input id="tt-hint" value={hint} maxLength={200} onChange={(e) => setHint(e.target.value)} />
                    </div>
                    <div className="grid gap-1">
                        <Label htmlFor="tt-subject">Subject</Label>
                        <Input id="tt-subject" value={subject} maxLength={300} onChange={(e) => setSubject(e.target.value)} placeholder="The ticket title" />
                    </div>
                    <div className="grid gap-1">
                        <Label htmlFor="tt-body">Description of the ticket</Label>
                        <Textarea id="tt-body" rows={6} value={body} onChange={(e) => setBody(e.target.value)} placeholder={"What the ticket should say, for example a checklist"} />
                    </div>
                    <div className="grid gap-1">
                        <Label htmlFor="tt-priority">Priority</Label>
                        <select id="tt-priority" value={priority} onChange={(e) => setPriority(e.target.value)} className="h-10 rounded-md border border-input bg-background px-3 text-sm focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring">
                            {PRIORITIES.map((p) => <option key={p} value={p}>{p}</option>)}
                        </select>
                    </div>
                    {defs.length > 0 ? (
                        <div className="grid gap-1">
                            <div className="text-sm font-medium">Custom fields <span className="font-normal text-muted-foreground">(leave empty to not fill in)</span></div>
                            <div className="rounded-md border p-3">
                                <TicketFieldInputs defs={defs.map((d) => ({ ...d, required: false }))} values={values} idPrefix="tt-cf" onChange={(k, v) => setValues((cur) => ({ ...cur, [k]: v }))} />
                            </div>
                        </div>
                    ) : null}
                </div>
                <DialogFooter>
                    <Button variant="outline" onClick={onClose} disabled={saving}>Cancel</Button>
                    <Button onClick={save} disabled={saving}>{saving ? "Saving…" : "Save"}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
