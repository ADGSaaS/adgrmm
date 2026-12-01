// The filters of the Tickets list, and how they become a query for the server and a saved view.

export type TicketFilters = {
    /** Several at once; empty is every status. Applied in the page, so the tab counts keep counting everything. */
    statuses: string[];
    /** Several at once: "medium or high". Empty is every priority. */
    priorities: string[];
    /** A person's id; "me" and "unassigned" are the Whose tickets tabs. */
    assignee: string;
    clientId: string;
    /** Comma separated. */
    tags: string;
    /** "any" (default): a ticket with one of the tags; "all": with every one. */
    tagMatch: "any" | "all";
    /** The team: "" (any), "mine" (any group the person is in), "none", or a group's id. With the Unassigned tab it is "waiting in that team". */
    group: string;
    createdFrom: string;
    createdTo: string;
    dateField: "created" | "updated";
    escalated: boolean;
};

export const EMPTY_FILTERS: TicketFilters = { statuses: [], priorities: [], assignee: "", clientId: "", tags: "", tagMatch: "any", group: "", createdFrom: "", createdTo: "", dateField: "created", escalated: false };

export const STATUS_CHOICES = [
    { value: "open", label: "Open" },
    { value: "in_progress", label: "In progress" },
    { value: "pending", label: "Pending" },
    { value: "resolved", label: "Resolved" },
    { value: "closed", label: "Closed" },
];
export const PRIORITY_CHOICES = [
    { value: "urgent", label: "Urgent" },
    { value: "high", label: "High" },
    { value: "medium", label: "Medium" },
    { value: "low", label: "Low" },
];

/** What a saved view holds (the server keeps exactly these names). */
export type ViewFilters = {
    statuses?: string[];
    priorities?: string[];
    assignee?: string;
    clientId?: string;
    tags?: string[];
    tagMatch?: "any" | "all";
    /** "mine", "none" or a group's id. */
    group?: string;
    queueId?: string;
    createdFrom?: string;
    createdTo?: string;
    dateField?: "created" | "updated";
    search?: string;
    escalated?: boolean;
    sla?: string;
};

export type SavedTicketView = { id: string; name: string; filters: ViewFilters; shared: boolean; mine: boolean; owner?: string | null; isDefault: boolean; updatedAt: string };

/** The part of the filters the server applies, as a query string (no leading &). */
export function filtersToQuery(f: TicketFilters, whoseTickets: string): string {
    const p = new URLSearchParams();
    if (f.priorities.length) p.set("priorities", f.priorities.join(","));
    if (f.assignee && whoseTickets === "all") p.set("assignee", f.assignee);
    if (f.clientId) p.set("clientId", f.clientId);
    if (f.tags.trim()) p.set("tags", f.tags.split(",").map((t) => t.trim()).filter(Boolean).join(","));
    if (f.createdFrom) p.set("createdFrom", f.createdFrom);
    if (f.createdTo) p.set("createdTo", f.createdTo);
    if ((f.createdFrom || f.createdTo) && f.dateField === "updated") p.set("dateField", "updated");
    if (f.escalated) p.set("escalated", "1");
    if (f.group) p.set("group", f.group);
    if (f.tags.trim() && f.tagMatch === "all") p.set("tagMatch", "all");
    return p.toString();
}

/** How many filters are narrowing the list (not counting the Whose tickets tabs, queue and SLA, which show themselves). */
export function activeFilterCount(f: TicketFilters): number {
    return (f.statuses.length ? 1 : 0) + (f.priorities.length ? 1 : 0) + (f.assignee ? 1 : 0) + (f.clientId ? 1 : 0) + (f.tags.trim() ? 1 : 0) + (f.createdFrom || f.createdTo ? 1 : 0) + (f.escalated ? 1 : 0) + (f.group ? 1 : 0);
}

export function viewToFilters(v: ViewFilters): TicketFilters {
    return {
        statuses: v.statuses ?? [],
        priorities: v.priorities ?? [],
        assignee: v.assignee && v.assignee !== "me" && v.assignee !== "unassigned" ? v.assignee : "",
        clientId: v.clientId ?? "",
        tags: (v.tags ?? []).join(", "),
        tagMatch: v.tagMatch === "all" ? "all" : "any",
        group: v.group ?? "",
        createdFrom: v.createdFrom ?? "",
        createdTo: v.createdTo ?? "",
        dateField: v.dateField === "updated" ? "updated" : "created",
        escalated: v.escalated === true,
    };
}

export function filtersToView(f: TicketFilters, extra: { whose: string; queue: string; sla: string; search: string }): ViewFilters {
    const out: ViewFilters = {};
    if (f.statuses.length) out.statuses = f.statuses;
    if (f.priorities.length) out.priorities = f.priorities;
    const assignee = extra.whose === "mine" ? "me" : extra.whose === "unassigned" ? "unassigned" : f.assignee;
    if (assignee) out.assignee = assignee;
    if (f.clientId) out.clientId = f.clientId;
    const tags = f.tags.split(",").map((t) => t.trim()).filter(Boolean);
    if (tags.length) out.tags = tags;
    if (tags.length && f.tagMatch === "all") out.tagMatch = "all";
    if (f.group) out.group = f.group;
    if (extra.queue && extra.queue !== "all") out.queueId = extra.queue;
    if (f.createdFrom) out.createdFrom = f.createdFrom;
    if (f.createdTo) out.createdTo = f.createdTo;
    if ((f.createdFrom || f.createdTo) && f.dateField === "updated") out.dateField = "updated";
    if (extra.search.trim()) out.search = extra.search.trim();
    if (f.escalated) out.escalated = true;
    if (extra.sla && extra.sla !== "any") out.sla = extra.sla;
    return out;
}

export const messageOf = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try {
        const j = JSON.parse(raw) as { message?: string | string[] };
        return Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw;
    } catch {
        return raw;
    }
};
