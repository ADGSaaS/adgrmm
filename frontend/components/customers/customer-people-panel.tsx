"use client";

// The People of a customer: its contact list plus the requesters its tickets already have, with how many tickets each asked for.
// Add, change and remove people here; one click turns a requester that only tickets know into a person on the list.
import * as React from "react";
import Link from "next/link";
import { ChevronDown, ChevronRight, Pencil, Plus, Trash2, Users } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { jfetch } from "@/lib/api";
import { useMe } from "@/lib/use-me";
import { hasPerm } from "@/lib/permissions";
import { messageOf } from "@/lib/ticket-filters";

type Person = {
    id: string | null;
    source: "contact" | "ticket";
    name: string;
    email: string | null;
    phone: string | null;
    mobile: string | null;
    jobTitle: string | null;
    role: string;
    isPrimary: boolean;
    notes: string | null;
    ticketCount: number;
    openTicketCount: number;
    lastTicketAt: string | null;
};
type Draft = { name: string; email: string; phone: string; mobile: string; jobTitle: string; role: string; isPrimary: boolean };

const ROLES: [string, string][] = [["primary", "Main contact"], ["billing", "Billing"], ["technical", "Technical"], ["owner", "Owner"], ["other", "Other"]];
const roleLabel = (r: string) => ROLES.find(([k]) => k === r)?.[1] ?? r;
const blank: Draft = { name: "", email: "", phone: "", mobile: "", jobTitle: "", role: "other", isPrimary: false };

export function CustomerPeoplePanel({ org }: { /** The customer's name (or id). */ org: string }) {
    const canWrite = hasPerm(useMe().permissions, "customers.write");
    const [open, setOpen] = React.useState(true);
    const [people, setPeople] = React.useState<Person[] | null>(null);
    const [text, setText] = React.useState("");
    const [q, setQ] = React.useState("");
    const [error, setError] = React.useState<string | null>(null);
    const [editing, setEditing] = React.useState<{ id: string | null; draft: Draft } | null>(null);
    const [formError, setFormError] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [toRemove, setToRemove] = React.useState<Person | null>(null);
    const base = `/api/customers/${encodeURIComponent(org)}/people`;

    React.useEffect(() => {
        const id = setTimeout(() => setQ(text.trim()), 250);
        return () => clearTimeout(id);
    }, [text]);

    const load = React.useCallback(async () => {
        try {
            const r = await jfetch<{ items: Person[] }>(`${base}${q ? `?q=${encodeURIComponent(q)}` : ""}`);
            setPeople(r.items);
            setError(null);
        } catch (e) {
            setPeople((p) => p ?? []);
            setError(messageOf(e));
        }
    }, [base, q]);
    React.useEffect(() => { void load(); }, [load]);

    async function save() {
        if (!editing) return;
        setBusy(true);
        setFormError(null);
        try {
            await jfetch(editing.id ? `${base}/${encodeURIComponent(editing.id)}` : base, { method: editing.id ? "PATCH" : "POST", body: editing.draft });
            setEditing(null);
            await load();
        } catch (e) {
            setFormError(messageOf(e));
        } finally {
            setBusy(false);
        }
    }

    async function remove() {
        if (!toRemove?.id) return;
        try {
            await jfetch(`${base}/${encodeURIComponent(toRemove.id)}`, { method: "DELETE" });
            setToRemove(null);
            await load();
        } catch (e) {
            setError(messageOf(e));
            setToRemove(null);
        }
    }

    const count = people?.length ?? 0;
    const set = (patch: Partial<Draft>) => setEditing((e) => (e ? { ...e, draft: { ...e.draft, ...patch } } : e));

    return (
        <section aria-label={`People of ${org}`} className="rounded-xl border border-border/70 bg-card">
            <div className="flex items-center gap-2 px-4 py-3">
                <button type="button" className="flex min-w-0 flex-1 items-center gap-2 text-left" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
                    {open ? <ChevronDown className="h-4 w-4 shrink-0" aria-hidden /> : <ChevronRight className="h-4 w-4 shrink-0" aria-hidden />}
                    <Users className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden />
                    <span className="font-medium">People</span>
                    <span className="text-sm text-muted-foreground">{people ? `${count} ${count === 1 ? "person" : "people"}` : ""}</span>
                </button>
                {canWrite ? (
                    <Button type="button" size="sm" variant="outline" className="gap-1" onClick={() => { setFormError(null); setEditing({ id: null, draft: blank }); }}>
                        <Plus className="h-3.5 w-3.5" aria-hidden /> Add a person
                    </Button>
                ) : null}
            </div>
            {open ? (
                <div className="border-t px-4 pb-4 pt-3">
                    <p className="mb-2 text-sm text-muted-foreground">Everyone who can ask for help: the contact list, and people who have already sent a ticket by email or the portal.</p>
                    <Input type="search" aria-label={`Search the people of ${org}`} placeholder="Search by name, email or phone" value={text} onChange={(e) => setText(e.target.value)} className="mb-3 max-w-sm" />
                    {error ? <p role="alert" className="mb-2 text-sm text-destructive">{error}</p> : null}
                    {people === null ? <p className="text-sm text-muted-foreground">Loading…</p> : null}
                    {people && people.length === 0 ? <p className="rounded-md border border-dashed p-4 text-sm text-muted-foreground">{q ? "Nobody matches." : "No people yet. Add the first one, or they appear here when they send a ticket."}</p> : null}
                    {people && people.length > 0 ? (
                        <ul className="divide-y rounded-md border text-sm">
                            {people.map((p) => (
                                <li key={p.id ?? `t:${p.email}`} className="flex flex-wrap items-center gap-x-4 gap-y-1 px-3 py-2">
                                    <div className="min-w-0 flex-1 basis-56">
                                        <div className="font-medium">
                                            {p.name}
                                            {p.isPrimary ? <span className="ml-2 rounded bg-muted px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-muted-foreground">Main contact</span> : null}
                                            {p.source === "ticket" ? <span className="ml-2 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] uppercase tracking-wide text-sky-700 dark:text-sky-300" title="Seen on tickets, not on the contact list yet">From tickets</span> : null}
                                        </div>
                                        <div className="truncate text-xs text-muted-foreground">{[p.source === "contact" ? roleLabel(p.role) : null, p.jobTitle, p.email, p.phone || p.mobile].filter(Boolean).join(" · ") || "No email or phone"}</div>
                                    </div>
                                    <div className="text-xs text-muted-foreground">
                                        {p.id ? (
                                            <Link href={`/tickets?contactId=${encodeURIComponent(p.id)}&contactName=${encodeURIComponent(p.name)}`} className="text-primary hover:underline" title="Every ticket this person asked for">
                                                {p.ticketCount} {p.ticketCount === 1 ? "ticket" : "tickets"}{p.openTicketCount ? `, ${p.openTicketCount} open` : ""}
                                            </Link>
                                        ) : (
                                            <span>{p.ticketCount} {p.ticketCount === 1 ? "ticket" : "tickets"}{p.openTicketCount ? `, ${p.openTicketCount} open` : ""}</span>
                                        )}
                                    </div>
                                    {canWrite ? (
                                        <div className="flex gap-1">
                                            {p.id ? (
                                                <>
                                                    <Button type="button" size="icon" variant="ghost" aria-label={`Edit ${p.name}`} onClick={() => { setFormError(null); setEditing({ id: p.id, draft: { name: p.name, email: p.email ?? "", phone: p.phone ?? "", mobile: p.mobile ?? "", jobTitle: p.jobTitle ?? "", role: p.role, isPrimary: p.isPrimary } }); }}><Pencil className="h-4 w-4" /></Button>
                                                    <Button type="button" size="icon" variant="ghost" aria-label={`Remove ${p.name}`} onClick={() => setToRemove(p)}><Trash2 className="h-4 w-4" /></Button>
                                                </>
                                            ) : (
                                                <Button type="button" size="sm" variant="outline" onClick={() => { setFormError(null); setEditing({ id: null, draft: { ...blank, name: p.name, email: p.email ?? "" } }); }}>Add to people</Button>
                                            )}
                                        </div>
                                    ) : null}
                                </li>
                            ))}
                        </ul>
                    ) : null}
                </div>
            ) : null}

            <Dialog open={!!editing} onOpenChange={(o) => !o && setEditing(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>{editing?.id ? "Edit person" : "Add a person"}</DialogTitle>
                        <DialogDescription>Replies by email go to their address, and their tickets are counted by it.</DialogDescription>
                    </DialogHeader>
                    {editing ? (
                        <div className="grid gap-2">
                            <Input aria-label="Name" placeholder="Name" value={editing.draft.name} maxLength={120} autoFocus onChange={(e) => set({ name: e.target.value })} />
                            <Input aria-label="Email" type="email" placeholder="Email" value={editing.draft.email} onChange={(e) => set({ email: e.target.value })} />
                            <div className="grid gap-2 sm:grid-cols-2">
                                <Input aria-label="Phone" placeholder="Phone" value={editing.draft.phone} onChange={(e) => set({ phone: e.target.value })} />
                                <Input aria-label="Mobile" placeholder="Mobile" value={editing.draft.mobile} onChange={(e) => set({ mobile: e.target.value })} />
                            </div>
                            <Input aria-label="Job title" placeholder="Job title" value={editing.draft.jobTitle} onChange={(e) => set({ jobTitle: e.target.value })} />
                            <label className="grid gap-1 text-xs text-muted-foreground">Role
                                <select className="h-10 rounded-md border border-input bg-background px-3 text-sm text-foreground" value={editing.draft.role} onChange={(e) => set({ role: e.target.value })}>
                                    {ROLES.map(([k, t]) => (<option key={k} value={k}>{t}</option>))}
                                </select>
                            </label>
                            <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={editing.draft.isPrimary} onChange={(e) => set({ isPrimary: e.target.checked })} /> Main contact</label>
                            {formError ? <p role="alert" className="text-sm text-destructive">{formError}</p> : null}
                        </div>
                    ) : null}
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setEditing(null)}>Cancel</Button>
                        <Button disabled={busy || !editing?.draft.name.trim()} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={!!toRemove} onOpenChange={(o) => !o && setToRemove(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Remove {toRemove?.name}?</DialogTitle>
                        <DialogDescription>{toRemove?.ticketCount ? `Their ${toRemove.ticketCount} ${toRemove.ticketCount === 1 ? "ticket stays" : "tickets stay"}, but ${toRemove.ticketCount === 1 ? "it" : "they"} will no longer name them as the requester.` : "They are taken off the list."}</DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setToRemove(null)}>Cancel</Button>
                        <Button variant="destructive" onClick={() => void remove()}>Remove</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </section>
    );
}
