"use client";

// Escalation with levels (L1 > L2 > L3): name up to three levels, say who each one is handed to (a person, a group or a role),
// what happens on an escalation, and give a customer its own people for some levels.
import * as React from "react";
import { Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { jfetch } from "@/lib/api";
import { errorText } from "@/lib/service-desk";
import type { ToastFn } from "../types";

type Kind = "user" | "group" | "role" | "none";
type Level = { level: number; name: string; targetKind: Kind; targetId: string | null };
type Settings = {
    enabled: boolean;
    raisePriority: boolean;
    requireReason: boolean;
    notify: boolean;
    levels: Level[];
    overrides: { clientId: string; clientName: string; levels: { level: number; targetKind: Kind; targetId: string | null }[] }[];
    options: { users: { id: string; name: string }[]; groups: { id: string; name: string }[]; roles: { id: string; name: string }[] };
};

const KINDS: [Kind, string][] = [["none", "Nobody (keeps the assignee)"], ["user", "A person"], ["group", "A group (the ticket is handed to the group as a team, and the member with the fewest open tickets takes it)"], ["role", "A role (the one with the fewest open tickets)"]];
const sel = "h-9 rounded-md border border-input bg-background px-2 text-sm";

function TargetPicker({ kind, id, options, onChange, label }: { kind: Kind; id: string | null; options: Settings["options"]; onChange: (kind: Kind, id: string | null) => void; label: string }) {
    const list = kind === "user" ? options.users : kind === "group" ? options.groups : kind === "role" ? options.roles : [];
    return (
        <div className="flex flex-wrap gap-2">
            <select aria-label={`${label}: goes to`} className={sel} value={kind} onChange={(e) => onChange(e.target.value as Kind, null)}>
                {KINDS.map(([k, t]) => (<option key={k} value={k}>{t}</option>))}
            </select>
            {kind !== "none" ? (
                <select aria-label={`${label}: which one`} className={`${sel} min-w-[10rem]`} value={id ?? ""} onChange={(e) => onChange(kind, e.target.value || null)}>
                    <option value="">Choose…</option>
                    {list.map((o) => (<option key={o.id} value={o.id}>{o.name}</option>))}
                </select>
            ) : null}
        </div>
    );
}

export default function EscalationTab({ push }: { push: ToastFn }) {
    const [data, setData] = React.useState<Settings | null>(null);
    const [form, setForm] = React.useState<Pick<Settings, "enabled" | "raisePriority" | "requireReason" | "notify" | "levels"> | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [customers, setCustomers] = React.useState<{ id: string; name: string }[]>([]);
    const [pick, setPick] = React.useState("");
    const [draft, setDraft] = React.useState<Record<number, { kind: Kind; id: string | null }>>({});

    const take = (d: Settings) => {
        setData(d);
        setForm({ enabled: d.enabled, raisePriority: d.raisePriority, requireReason: d.requireReason, notify: d.notify, levels: d.levels.length ? d.levels : [{ level: 1, name: "L1", targetKind: "none", targetId: null }, { level: 2, name: "L2", targetKind: "none", targetId: null }] });
    };
    React.useEffect(() => {
        jfetch<Settings>("/api/ticket-escalation/settings").then(take).catch((e) => push({ title: "Could not load the escalation settings", desc: errorText(e), kind: "destructive" }));
        jfetch<any[]>("/api/customers").then((r) => setCustomers((Array.isArray(r) ? r : []).filter((c) => c?.key && c?.name).map((c) => ({ id: String(c.key), name: String(c.name) })).sort((a, b) => a.name.localeCompare(b.name)))).catch(() => setCustomers([]));
    }, [push]);

    if (!data || !form) return <div className="p-4 text-sm text-muted-foreground">Loading…</div>;

    const setLevel = (n: number, patch: Partial<Level>) => setForm((f) => (f ? { ...f, levels: f.levels.map((l) => (l.level === n ? { ...l, ...patch } : l)) } : f));

    async function save() {
        if (!form) return;
        setBusy(true);
        try {
            take(await jfetch<Settings>("/api/ticket-escalation/settings", { method: "PUT", body: form }));
            push({ title: "Escalation settings saved", kind: "success" });
        } catch (e) {
            push({ title: "Could not save", desc: errorText(e), kind: "destructive" });
        } finally {
            setBusy(false);
        }
    }

    async function saveCustomer(clientId: string, levels: { level: number; targetKind: Kind; targetId: string | null }[]) {
        setBusy(true);
        try {
            const d = await jfetch<Settings>(`/api/ticket-escalation/customers/${encodeURIComponent(clientId)}`, { method: "PUT", body: { levels } });
            setData(d);
            setDraft({});
            setPick("");
            push({ title: levels.length ? "Customer's own levels saved" : "Customer is back on the defaults", kind: "success" });
        } catch (e) {
            push({ title: "Could not save", desc: errorText(e), kind: "destructive" });
        } finally {
            setBusy(false);
        }
    }

    const check = "inline-flex items-start gap-2 text-sm";
    const customerName = (id: string) => customers.find((c) => c.id === id)?.name ?? "Customer";
    const pickedOverride = data.overrides.find((o) => o.clientId === pick);

    return (
        <div className="grid gap-6 p-1">
            <section className="grid gap-3 rounded-xl border border-border/70 bg-card p-4">
                <h2 className="text-base font-semibold">Escalation levels</h2>
                <p className="text-sm text-muted-foreground">
                    A technician moves a ticket up one level at a time with the Escalate button (on the ticket and in the list). The ticket is handed to whoever that level is set to, a private note and a history entry are written, and the new assignee is told by email. Who may escalate, and who may move a ticket back down, is set per role in Roles (Escalate tickets, De-escalate tickets).
                </p>
                <label className={check}><input type="checkbox" className="mt-1" checked={form.enabled} onChange={(e) => setForm({ ...form, enabled: e.target.checked })} /><span><span className="font-medium">Escalation is on</span><span className="block text-xs text-muted-foreground">Needs at least two named levels.</span></span></label>
                <label className={check}><input type="checkbox" className="mt-1" checked={form.raisePriority} onChange={(e) => setForm({ ...form, raisePriority: e.target.checked })} /><span>Raise the priority one step when a ticket is escalated</span></label>
                <label className={check}><input type="checkbox" className="mt-1" checked={form.requireReason} onChange={(e) => setForm({ ...form, requireReason: e.target.checked })} /><span>A reason is required</span></label>
                <label className={check}><input type="checkbox" className="mt-1" checked={form.notify} onChange={(e) => setForm({ ...form, notify: e.target.checked })} /><span>Email the new assignee (the wording is the template &quot;Ticket escalated&quot; in Templates)</span></label>

                <div className="grid gap-3">
                    {form.levels.map((l) => (
                        <div key={l.level} className="grid gap-2 rounded-lg border p-3 sm:grid-cols-[8rem_1fr]">
                            <div className="grid gap-1">
                                <label htmlFor={`esc-name-${l.level}`} className="text-xs text-muted-foreground">Level {l.level} name</label>
                                <Input id={`esc-name-${l.level}`} value={l.name} maxLength={60} onChange={(e) => setLevel(l.level, { name: e.target.value })} />
                            </div>
                            <div className="grid gap-1">
                                <span className="text-xs text-muted-foreground">{l.level === 1 ? "A ticket moved back down to this level goes to" : "A ticket escalated to this level goes to"}</span>
                                <TargetPicker kind={l.targetKind} id={l.targetId} options={data.options} label={l.name || `Level ${l.level}`} onChange={(kind, id) => setLevel(l.level, { targetKind: kind, targetId: id })} />
                            </div>
                        </div>
                    ))}
                    <div className="flex flex-wrap gap-2">
                        {form.levels.length < 3 ? <Button type="button" variant="outline" size="sm" onClick={() => setForm({ ...form, levels: [...form.levels, { level: form.levels.length + 1, name: `L${form.levels.length + 1}`, targetKind: "none", targetId: null }] })}>Add level {form.levels.length + 1}</Button> : null}
                        {form.levels.length > 2 ? <Button type="button" variant="ghost" size="sm" onClick={() => setForm({ ...form, levels: form.levels.slice(0, -1) })}>Remove level {form.levels.length}</Button> : null}
                    </div>
                </div>
                <div><Button disabled={busy} onClick={() => void save()}>{busy ? "Saving…" : "Save"}</Button></div>
            </section>

            <section className="grid gap-3 rounded-xl border border-border/70 bg-card p-4">
                <h2 className="text-base font-semibold">Customers with their own people</h2>
                <p className="text-sm text-muted-foreground">A customer can have its own person or team for some levels (for example a dedicated engineer). Levels you leave out use the defaults above. Save the levels above first.</p>
                {data.overrides.length ? (
                    <ul className="grid gap-1 text-sm">
                        {data.overrides.map((o) => (
                            <li key={o.clientId} className="flex items-center justify-between gap-2 rounded border px-3 py-1.5">
                                <button type="button" className="text-left font-medium hover:underline" onClick={() => { setPick(o.clientId); setDraft(Object.fromEntries(o.levels.map((l) => [l.level, { kind: l.targetKind, id: l.targetId }]))); }}>{o.clientName}</button>
                                <span className="text-xs text-muted-foreground">{o.levels.map((l) => data.levels.find((x) => x.level === l.level)?.name ?? `L${l.level}`).join(", ")}</span>
                                <Button type="button" variant="ghost" size="icon" aria-label={`Back to the defaults for ${o.clientName}`} onClick={() => void saveCustomer(o.clientId, [])}><Trash2 className="h-4 w-4" /></Button>
                            </li>
                        ))}
                    </ul>
                ) : <p className="text-sm text-muted-foreground">No customer has its own people.</p>}
                <div className="grid gap-1">
                    <label htmlFor="esc-customer" className="text-xs text-muted-foreground">Set up a customer</label>
                    <select id="esc-customer" className={`${sel} max-w-sm`} value={pick} onChange={(e) => { setPick(e.target.value); const o = data.overrides.find((x) => x.clientId === e.target.value); setDraft(o ? Object.fromEntries(o.levels.map((l) => [l.level, { kind: l.targetKind, id: l.targetId }])) : {}); }}>
                        <option value="">Choose a customer…</option>
                        {customers.map((c) => (<option key={c.id} value={c.id}>{c.name}</option>))}
                    </select>
                </div>
                {pick ? (
                    <div className="grid gap-3 rounded-lg border p-3">
                        <div className="text-sm font-medium">{customerName(pick)}{pickedOverride ? "" : " (uses the defaults)"}</div>
                        {data.levels.map((l) => (
                            <div key={l.level} className="grid gap-1">
                                <span className="text-xs text-muted-foreground">{l.name}</span>
                                <TargetPicker kind={draft[l.level]?.kind ?? "none"} id={draft[l.level]?.id ?? null} options={data.options} label={`${customerName(pick)} ${l.name}`} onChange={(kind, id) => setDraft((d) => ({ ...d, [l.level]: { kind, id } }))} />
                                <span className="text-xs text-muted-foreground">{draft[l.level] && draft[l.level].kind !== "none" ? "" : "Not set: the default is used."}</span>
                            </div>
                        ))}
                        <div className="flex gap-2">
                            <Button disabled={busy} onClick={() => void saveCustomer(pick, Object.entries(draft).filter(([, v]) => v.kind !== "none").map(([lv, v]) => ({ level: Number(lv), targetKind: v.kind, targetId: v.id })))}>Save for this customer</Button>
                            <Button variant="ghost" onClick={() => { setPick(""); setDraft({}); }}>Cancel</Button>
                        </div>
                    </div>
                ) : null}
            </section>
        </div>
    );
}
