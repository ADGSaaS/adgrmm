"use client";

// The filters of the Tickets list that need more than one control: several statuses and priorities at once, the assignee,
// the customer, tags, a date range and escalation. Opens under the toolbar; works at phone width (one column).
import * as React from "react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { jfetch } from "@/lib/api";
import { EMPTY_FILTERS, PRIORITY_CHOICES, STATUS_CHOICES, type TicketFilters } from "@/lib/ticket-filters";
import { TagEditor, useTagCatalog, useTeams } from "@/components/tickets/team-bits";

type Option = { id: string; name: string };

function CheckGroup({ legend, choices, value, onChange }: { legend: string; choices: { value: string; label: string }[]; value: string[]; onChange: (v: string[]) => void }) {
    return (
        <fieldset className="min-w-0">
            <legend className="mb-1 text-xs font-medium text-muted-foreground">{legend}</legend>
            <div className="flex flex-wrap gap-x-4 gap-y-1">
                {choices.map((c) => (
                    <label key={c.value} className="inline-flex min-h-8 cursor-pointer items-center gap-1.5 text-sm">
                        <input type="checkbox" checked={value.includes(c.value)} onChange={(e) => onChange(e.target.checked ? [...value, c.value] : value.filter((x) => x !== c.value))} />
                        {c.label}
                    </label>
                ))}
            </div>
        </fieldset>
    );
}

export default function TicketFilterPanel({ filters, onChange, whose, includeGroups, onIncludeGroups }: { filters: TicketFilters; onChange: (f: TicketFilters) => void; /** The Whose tickets tab: with My tickets or Unassigned chosen, the assignee choice does not apply. */ whose: string; /** The person's own choice: My tickets also lists the tickets waiting for their groups. */ includeGroups: boolean; onIncludeGroups: (on: boolean) => void }) {
    const teams = useTeams();
    const tagCatalog = useTagCatalog();
    const [users, setUsers] = React.useState<Option[]>([]);
    const [customers, setCustomers] = React.useState<Option[]>([]);
    React.useEffect(() => {
        jfetch<any>("/api/users")
            .then((r) => {
                const arr: any[] = Array.isArray(r) ? r : Array.isArray(r?.items) ? r.items : [];
                setUsers(arr.map((u) => ({ id: String(u.id), name: String(u.name || u.fullName || u.email || u.id) })).filter((u) => u.id).sort((a, b) => a.name.localeCompare(b.name)));
            })
            .catch(() => setUsers([]));
        jfetch<any[]>("/api/customers")
            .then((rows) => setCustomers((Array.isArray(rows) ? rows : []).filter((c) => c?.key && c?.name).map((c) => ({ id: String(c.key), name: String(c.name) })).sort((a, b) => a.name.localeCompare(b.name))))
            .catch(() => setCustomers([]));
    }, []);
    const set = (patch: Partial<TicketFilters>) => onChange({ ...filters, ...patch });
    const field = "h-9 w-full rounded-md border border-input bg-background px-2 text-sm";
    return (
        <div id="ticket-filter-panel" className="grid gap-4 rounded-xl border border-border/70 bg-card p-4 sm:grid-cols-2 xl:grid-cols-3">
            <CheckGroup legend="Status" choices={STATUS_CHOICES} value={filters.statuses} onChange={(v) => set({ statuses: v })} />
            <CheckGroup legend="Priority (pick several, such as medium and high)" choices={PRIORITY_CHOICES} value={filters.priorities} onChange={(v) => set({ priorities: v })} />
            <div className="grid gap-1">
                <label htmlFor="tf-assignee" className="text-xs font-medium text-muted-foreground">Assignee</label>
                <select id="tf-assignee" className={field} value={filters.assignee} disabled={whose !== "all"} title={whose !== "all" ? "The Whose tickets tabs are choosing the assignee" : undefined} onChange={(e) => set({ assignee: e.target.value })}>
                    <option value="">Anyone</option>
                    {users.map((u) => (<option key={u.id} value={u.id}>{u.name}</option>))}
                </select>
            </div>
            <div className="grid gap-1">
                <label htmlFor="tf-team" className="text-xs font-medium text-muted-foreground">Team (group)</label>
                <select id="tf-team" className={field} value={filters.group} onChange={(e) => set({ group: e.target.value })}>
                    <option value="">Any team</option>
                    <option value="mine">Assigned to my groups</option>
                    {teams.teams.map((g) => (<option key={g.id} value={g.id}>{`Assigned to ${g.name} (${g.open})`}</option>))}
                    <option value="none">Not handed to a team</option>
                </select>
                <span className="text-xs text-muted-foreground">With the Unassigned tab this shows what is still waiting in the team.</span>
            </div>
            <div className="grid gap-1">
                <label htmlFor="tf-customer" className="text-xs font-medium text-muted-foreground">Customer</label>
                <select id="tf-customer" className={field} value={filters.clientId} onChange={(e) => set({ clientId: e.target.value })}>
                    <option value="">Any customer</option>
                    {customers.map((c) => (<option key={c.id} value={c.id}>{c.name}</option>))}
                </select>
            </div>
            <div className="grid gap-1">
                <span className="text-xs font-medium text-muted-foreground">Tags (pick several)</span>
                <TagEditor
                    idPrefix="tf-tags"
                    value={filters.tags.split(",").map((t) => t.trim()).filter(Boolean)}
                    catalog={tagCatalog}
                    placeholder="Choose tags to filter by"
                    onChange={(next) => set({ tags: next.join(", ") })}
                />
                {filters.tags.split(",").filter((t) => t.trim()).length > 1 ? (
                    <select aria-label="Match any or all of the tags" className={field} value={filters.tagMatch} onChange={(e) => set({ tagMatch: e.target.value === "all" ? "all" : "any" })}>
                        <option value="any">Tickets with any of these tags</option>
                        <option value="all">Tickets with all of these tags</option>
                    </select>
                ) : null}
            </div>
            <div className="grid gap-1">
                <span className="text-xs font-medium text-muted-foreground">Date range</span>
                <div className="grid grid-cols-[auto_1fr_1fr] items-center gap-2">
                    <select aria-label="Which date" className={field} value={filters.dateField} onChange={(e) => set({ dateField: e.target.value === "updated" ? "updated" : "created" })}>
                        <option value="created">Created</option>
                        <option value="updated">Updated</option>
                    </select>
                    <Input type="date" aria-label="From" value={filters.createdFrom} onChange={(e) => set({ createdFrom: e.target.value })} className="h-9" />
                    <Input type="date" aria-label="To" value={filters.createdTo} onChange={(e) => set({ createdTo: e.target.value })} className="h-9" />
                </div>
            </div>
            <label className="inline-flex min-h-9 cursor-pointer items-center gap-2 text-sm sm:col-span-2 xl:col-span-1">
                <input type="checkbox" checked={filters.escalated} onChange={(e) => set({ escalated: e.target.checked })} />
                Escalated tickets only (above the first level)
            </label>
            <label className="inline-flex min-h-9 cursor-pointer items-center gap-2 text-sm sm:col-span-2 xl:col-span-3">
                <input type="checkbox" checked={includeGroups} onChange={(e) => onIncludeGroups(e.target.checked)} />
                <span>My tickets also include tickets waiting for my groups (nobody has picked them up yet). Saved for you.</span>
            </label>
            <div className="flex items-end justify-end sm:col-span-2 xl:col-span-3">
                <Button type="button" variant="ghost" size="sm" onClick={() => onChange(EMPTY_FILTERS)}>Clear these filters</Button>
            </div>
        </div>
    );
}
