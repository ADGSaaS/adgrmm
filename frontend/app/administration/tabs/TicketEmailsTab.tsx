"use client";

// Ticket emails: which emails the service desk sends during a ticket's life (received, reply, resolved, closed, assigned, assigned to a team), to whom,
// and with which template. One row per event, one column per recipient. Defaults are what the system did before these settings
// existed: only the reply to the requester is on. A customer can have settings of their own.
import { SectionTabs } from "@/components/section-tabs";
import * as React from "react";
import { MailCheck, Pencil } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { jfetch } from "@/lib/api";
import type { ToastFn } from "../types";

const messageOf = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try { const j = JSON.parse(raw) as { message?: string | string[] }; return Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw; } catch { return raw; }
};

type Rule = { enabled: boolean; toRequester: boolean; toAssignee: boolean; extraAddresses: string[]; templateKey: string };
type EventRow = { event: string; label: string; description: string; assigneeAllowed: boolean; requesterAllowed: boolean; defaults: Rule; rule: Rule; source: "default" | "global" | "customer" };
type Matrix = { scope: string; events: EventRow[]; templates: { key: string; label: string; customized: boolean }[]; overrides: { clientId: string; name: string; events: string[] }[] };
type Options = { clients: { id: string; name: string }[] };

const SOURCE: Record<EventRow["source"], string> = { default: "Default", global: "Set for all customers", customer: "Set for this customer" };

type GroupMode = "off" | "in_app" | "email";
const GROUP_MODES: { value: GroupMode; label: string; hint: string }[] = [
    { value: "in_app", label: "In-app notice only", hint: "Each member sees a notice at the top of the Tickets list. No email is sent." },
    { value: "email", label: "Email all members", hint: "Each member gets the notice and an email (the \"Ticket assigned to a team\" template, edited with the pencil below)." },
    { value: "off", label: "Off", hint: "Nobody is told. The ticket still appears in the members' Assigned to my groups filter." },
];

/** What happens when a ticket is handed to a team (a user group): who is told, and how. */
function GroupNotifyCard({ push, onChanged }: { push: ToastFn; onChanged: () => void }) {
    const [mode, setMode] = React.useState<GroupMode | null>(null);
    const [busy, setBusy] = React.useState(false);
    React.useEffect(() => { jfetch<{ mode: GroupMode }>("/api/admin/ticket-group-settings").then((r) => setMode(r.mode)).catch(() => setMode(null)); }, []);
    if (!mode) return null;
    async function choose(next: GroupMode) {
        setBusy(true);
        try {
            const r = await jfetch<{ mode: GroupMode }>("/api/admin/ticket-group-settings", { method: "PUT", body: { mode: next } });
            setMode(r.mode);
            push({ title: "Saved", kind: "success" });
            onChanged();
        } catch (e) {
            push({ title: "Could not save", desc: messageOf(e), kind: "destructive" });
        } finally {
            setBusy(false);
        }
    }
    return (
        <fieldset className="grid gap-2 rounded-lg border p-4" disabled={busy}>
            <legend className="px-1 text-sm font-medium">When a ticket is assigned to a team (a group)</legend>
            <div className="grid gap-2 sm:grid-cols-3">
                {GROUP_MODES.map((o) => (
                    <label key={o.value} className={`flex cursor-pointer items-start gap-2 rounded-md border p-3 text-sm ${mode === o.value ? "border-primary bg-primary/5" : ""}`}>
                        <input type="radio" name="group-notify" className="mt-1" checked={mode === o.value} onChange={() => void choose(o.value)} />
                        <span><span className="block font-medium">{o.label}</span><span className="block text-xs text-muted-foreground">{o.hint}</span></span>
                    </label>
                ))}
            </div>
            <p className="text-xs text-muted-foreground">The person who assigns the ticket is never notified of their own action. Groups are managed in Groups.</p>
        </fieldset>
    );
}

export default function TicketEmailsTab({ push }: { push: ToastFn }) {
    const [scope, setScope] = React.useState("all");
    const [m, setM] = React.useState<Matrix | null>(null);
    const [clients, setClients] = React.useState<Options["clients"]>([]);
    const [drafts, setDrafts] = React.useState<Record<string, Rule & { extra: string }>>({});
    const [busy, setBusy] = React.useState<string | null>(null);

    const load = React.useCallback(async (s: string) => {
        try {
            const r = await jfetch<Matrix>(`/api/admin/ticket-emails?scope=${encodeURIComponent(s)}`);
            setM(r);
            setDrafts(Object.fromEntries(r.events.map((e) => [e.event, { ...e.rule, extra: e.rule.extraAddresses.join(", ") }])));
        } catch (e) {
            push({ title: "Could not load the ticket email settings", desc: messageOf(e), kind: "destructive" });
        }
    }, [push]);
    React.useEffect(() => { void load(scope); }, [load, scope]);
    React.useEffect(() => { jfetch<Options>("/api/admin/surveys/options").then((o) => setClients(o.clients)).catch(() => setClients([])); }, []);

    if (!m) return <div className="p-4 text-sm text-muted-foreground">Loading…</div>;

    const patch = (event: string, p: Partial<Rule & { extra: string }>) => setDrafts((d) => ({ ...d, [event]: { ...d[event], ...p } }));
    const dirty = (e: EventRow) => {
        const d = drafts[e.event];
        return !!d && JSON.stringify([d.enabled, d.toRequester, d.toAssignee, d.extra.split(/[,;\s]+/).filter(Boolean).join(","), d.templateKey]) !== JSON.stringify([e.rule.enabled, e.rule.toRequester, e.rule.toAssignee, e.rule.extraAddresses.join(","), e.rule.templateKey]);
    };

    async function save(e: EventRow) {
        const d = drafts[e.event];
        setBusy(e.event);
        try {
            await jfetch(`/api/admin/ticket-emails/${e.event}`, { method: "PUT", body: { scope, enabled: d.enabled, toRequester: d.toRequester, toAssignee: d.toAssignee, extraAddresses: d.extra.split(/[,;\s]+/).filter(Boolean), templateKey: d.templateKey } });
            push({ title: `${e.label} saved`, kind: "success" });
            await load(scope);
        } catch (err) {
            push({ title: "Could not save", desc: messageOf(err), kind: "destructive" });
        } finally {
            setBusy(null);
        }
    }
    async function reset(e: EventRow) {
        setBusy(e.event);
        try {
            await jfetch(`/api/admin/ticket-emails/${e.event}?scope=${encodeURIComponent(scope)}`, { method: "DELETE" });
            await load(scope);
        } catch (err) {
            push({ title: "Could not reset", desc: messageOf(err), kind: "destructive" });
        } finally {
            setBusy(null);
        }
    }

    return (
        <div className="grid w-full min-w-0 gap-5">
            <div>
                <h2 className="flex items-center gap-2 text-xl font-semibold tracking-tight"><MailCheck className="h-5 w-5" aria-hidden /> Ticket emails</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                    Choose which emails the service desk sends while a ticket is open, who gets each one, and which template it uses. Nothing changes until you switch something on:
                    out of the box the only ticket email is the reply a technician sends with <i>Notify the customer</i> ticked.
                    Edit the wording of a template with the pencil. Every email uses the shared frame (logo, colour, signature) from <a className="underline underline-offset-2" href="/administration?tab=templates">Templates</a>.
                </p>
            </div>

            <SectionTabs
                pageKey="admin.ticket_emails"
                sections={[
                    {
                        key: "events",
                        label: "Ticket emails",
                        description: "Which email goes out for each ticket event, who gets it and which template it uses.",
                        children: (
                            <>
                    <div className="flex flex-wrap items-center gap-2 text-sm">
                        <label htmlFor="te-scope" className="font-medium">Settings for</label>
                        <select id="te-scope" value={scope} onChange={(e) => setScope(e.target.value)} className="h-10 max-w-full rounded-md border border-input bg-background px-3 text-sm">
                            <option value="all">All customers (the default)</option>
                            {clients.map((c) => <option key={c.id} value={c.id}>{c.name}{m.overrides.some((o) => o.clientId === c.id) ? " (has its own settings)" : ""}</option>)}
                        </select>
                        {scope !== "all" ? <span className="text-xs text-muted-foreground">Saving here overrides the settings for all customers for this customer only. &ldquo;Use default&rdquo; removes the override.</span> : null}
                    </div>

                    <div className="overflow-x-auto rounded-lg border">
                        <table className="w-full min-w-[56rem] text-sm">
                            <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                                <tr>
                                    <th className="p-2 font-medium">When</th>
                                    <th className="p-2 font-medium">Send</th>
                                    <th className="p-2 font-medium">Requester</th>
                                    <th className="p-2 font-medium">Assignee</th>
                                    <th className="p-2 font-medium">Also copy to</th>
                                    <th className="p-2 font-medium">Template</th>
                                    <th className="p-2" />
                                </tr>
                            </thead>
                            <tbody className="divide-y">
                                {m.events.map((e) => {
                                    const d = drafts[e.event];
                                    if (!d) return null;
                                    return (
                                        <tr key={e.event} className="align-top">
                                            <td className="max-w-[16rem] p-2">
                                                <div className="font-medium">{e.label}</div>
                                                <div className="text-xs text-muted-foreground">{e.description}</div>
                                                <div className="mt-1 text-xs"><span className="rounded-full border px-2 py-0.5">{SOURCE[e.source]}</span></div>
                                            </td>
                                            <td className="p-2"><Switch checked={d.enabled} onCheckedChange={(v) => patch(e.event, { enabled: v })} aria-label={`Send the ${e.label} email`} /></td>
                                            <td className="p-2">
                                                <input type="checkbox" className="h-4 w-4" checked={d.toRequester} disabled={!e.requesterAllowed} onChange={(ev) => patch(e.event, { toRequester: ev.target.checked })} aria-label={`${e.label}: send to the requester`} />
                                            </td>
                                            <td className="p-2">
                                                <input type="checkbox" className="h-4 w-4" checked={d.toAssignee} disabled={!e.assigneeAllowed} onChange={(ev) => patch(e.event, { toAssignee: ev.target.checked })} aria-label={e.event === "group_assigned" ? `${e.label}: send to every member of the team` : `${e.label}: send to the assignee`} title={e.event === "group_assigned" ? "Every member of the team" : undefined} />
                                            </td>
                                            <td className="p-2"><Input value={d.extra} onChange={(ev) => patch(e.event, { extra: ev.target.value })} placeholder="a@example.com, b@example.com" className="min-w-[12rem]" aria-label={`${e.label}: extra addresses`} /></td>
                                            <td className="p-2">
                                                <div className="flex items-center gap-1">
                                                    <select value={d.templateKey} onChange={(ev) => patch(e.event, { templateKey: ev.target.value })} className="h-10 rounded-md border border-input bg-background px-2 text-sm" aria-label={`${e.label}: template`}>
                                                        {m.templates.map((t) => <option key={t.key} value={t.key}>{t.label}{t.customized ? " (edited)" : ""}</option>)}
                                                    </select>
                                                    <Button asChild size="icon" variant="ghost" aria-label={`Edit or preview the ${d.templateKey} template`} title="Edit or preview this template"><a href={`/administration?tab=templates&template=${d.templateKey}`}><Pencil className="h-4 w-4" /></a></Button>
                                                </div>
                                            </td>
                                            <td className="p-2">
                                                <div className="flex justify-end gap-1">
                                                    {e.source === (scope === "all" ? "global" : "customer") ? <Button size="sm" variant="ghost" disabled={busy === e.event} onClick={() => void reset(e)}>Use default</Button> : null}
                                                    <Button size="sm" disabled={busy === e.event || !dirty(e)} onClick={() => void save(e)}>Save</Button>
                                                </div>
                                            </td>
                                        </tr>
                                    );
                                })}
                            </tbody>
                        </table>
                    </div>

                    <ul className="list-disc pl-5 text-xs text-muted-foreground">
                        <li>When an email is held back by a setting, the ticket&rsquo;s history says so. A reply is still saved on the ticket either way.</li>
                        <li>Received is sent for tickets that arrive by email or from the client portal, not for tickets a technician opens.</li>
                        <li>Satisfaction surveys after a ticket is resolved or closed are set up in <a className="underline underline-offset-2" href="/administration?tab=surveys">Surveys</a>; SLA warnings and breaches in the <a className="underline underline-offset-2" href="/administration?tab=sla">SLA</a> policy&rsquo;s escalation rules.</li>
                        {m.overrides.length > 0 ? <li>Customers with their own settings: {m.overrides.map((o) => o.name).join(", ")}.</li> : null}
                    </ul>
                            </>
                        ),
                    },
                    {
                        key: "teams",
                        label: "Team notifications",
                        description: "Email a whole team when a ticket is assigned to it.",
                        children: (
                    <GroupNotifyCard push={push} onChanged={() => void load(scope)} />
                        ),
                    },
                ]}
            />
        </div>
    );
}
