// Saved views of the Tickets list: a name for a set of filters, for one person, optionally shared with the team.
// "My default" is applied each time the person opens the list. A view is only settings: what it shows is decided each time it runs.
import { BadRequestException, ConflictException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { isCanonicalUuid } from "../common/agent-lookup.util";
import { PrismaService } from "../storage/prisma.service";
import { PRIORITY_VALUES, STATUS_VALUES } from "./ticket-list-filters";

export type ViewFilters = {
    statuses?: string[];
    priorities?: string[];
    /** "me", "unassigned" or a person's id. */
    assignee?: string;
    clientId?: string;
    tags?: string[];
    /** A queue id, or "none". */
    queueId?: string;
    /** The team: "mine" (any of my groups), "none" or a group's id. With assignee "unassigned" it is the tickets still waiting in the team. */
    group?: string;
    /** "all": a ticket has to have every one of the tags; otherwise any of them. */
    tagMatch?: "any" | "all";
    createdFrom?: string;
    createdTo?: string;
    dateField?: "created" | "updated";
    search?: string;
    escalated?: boolean;
    level?: number;
    sla?: string;
};

const MAX_VIEWS = 50;
const SLA = ["breached", "warning", "at_risk", "paused", "ok", "none"];
const DATE = /^\d{4}-\d{2}-\d{2}$/;

const list = (raw: unknown, allowed: readonly string[] | null, what: string, max = 10): string[] => {
    if (raw === undefined || raw === null || raw === "") return [];
    if (!Array.isArray(raw)) throw new BadRequestException(`${what} has to be a list.`);
    const out = [...new Set(raw.map((x) => String(x).trim().toLowerCase()).filter(Boolean))].slice(0, max);
    if (allowed) for (const x of out) if (!allowed.includes(x)) throw new BadRequestException(`${what}: "${x}" is not a choice.`);
    return out;
};

/** Keeps only the filters a view may hold, and says plainly what is wrong with the rest. */
export function cleanViewFilters(raw: unknown): ViewFilters {
    if (raw === undefined || raw === null) return {};
    if (typeof raw !== "object" || Array.isArray(raw)) throw new BadRequestException("The filters could not be read.");
    if (JSON.stringify(raw).length > 4000) throw new BadRequestException("That view is too large.");
    const i = raw as Record<string, any>;
    const out: ViewFilters = {};

    const statuses = list(i.statuses, STATUS_VALUES, "Status");
    if (statuses.length) out.statuses = statuses;
    const priorities = list(i.priorities, [...PRIORITY_VALUES, "normal"], "Priority").map((p) => (p === "normal" ? "medium" : p));
    if (priorities.length) out.priorities = [...new Set(priorities)];

    if (i.assignee !== undefined && i.assignee !== null && i.assignee !== "") {
        const a = String(i.assignee);
        if (a !== "me" && a !== "unassigned" && !isCanonicalUuid(a)) throw new BadRequestException("The assignee is not valid.");
        out.assignee = a;
    }
    if (i.clientId) {
        if (!isCanonicalUuid(String(i.clientId))) throw new BadRequestException("The customer is not valid.");
        out.clientId = String(i.clientId);
    }
    const tags = list(i.tags, null, "Tags").map((t) => t.slice(0, 60));
    if (tags.length) out.tags = tags;
    if (i.queueId) {
        const q = String(i.queueId);
        if (q !== "none" && !isCanonicalUuid(q)) throw new BadRequestException("The queue is not valid.");
        out.queueId = q;
    }
    if (i.group !== undefined && i.group !== null && i.group !== "") {
        const g = String(i.group);
        if (g !== "mine" && g !== "none" && !isCanonicalUuid(g)) throw new BadRequestException("The team is not valid.");
        out.group = g;
    }
    if (i.tagMatch !== undefined && i.tagMatch !== null && i.tagMatch !== "") {
        if (i.tagMatch !== "any" && i.tagMatch !== "all") throw new BadRequestException("tagMatch must be any or all.");
        if (i.tagMatch === "all") out.tagMatch = "all";
    }
    for (const k of ["createdFrom", "createdTo"] as const) {
        if (!i[k]) continue;
        const d = String(i[k]);
        if (!DATE.test(d) || Number.isNaN(Date.parse(d))) throw new BadRequestException("A date in this view is not valid.");
        out[k] = d;
    }
    if (i.dateField !== undefined && i.dateField !== null && i.dateField !== "") {
        if (i.dateField !== "created" && i.dateField !== "updated") throw new BadRequestException("The date to filter by is not valid.");
        out.dateField = i.dateField;
    }
    if (i.search) {
        const s = String(i.search).trim();
        if (s) out.search = s.slice(0, 100);
    }
    if (i.escalated === true) out.escalated = true;
    if (i.level !== undefined && i.level !== null && i.level !== "") {
        const n = Number(i.level);
        if (!Number.isInteger(n) || n < 1 || n > 3) throw new BadRequestException("The level is not valid.");
        out.level = n;
    }
    if (i.sla) {
        if (!SLA.includes(String(i.sla))) throw new BadRequestException("The SLA filter is not valid.");
        out.sla = String(i.sla);
    }
    return out;
}

function cleanName(raw: unknown): string {
    const name = String(raw ?? "").trim().replace(/\s+/g, " ");
    if (!name) throw new BadRequestException("Give the view a name.");
    if (name.length > 80) throw new BadRequestException("The name is too long (80 characters at most).");
    return name;
}

const orgOf = (req: any): string => {
    const u = req?.user ?? null;
    const org = u?.organizationId ?? u?.organization_id ?? u?.orgId ?? u?.org ?? null;
    if (!org || !isCanonicalUuid(String(org))) throw new BadRequestException("No organization in the session.");
    return String(org);
};
const userOf = (req: any): string => {
    const id = req?.user?.id ? String(req.user.id) : "";
    if (!isCanonicalUuid(id)) throw new BadRequestException("Sign in to use saved views.");
    return id;
};

type Row = { id: string; user_id: string; name: string; filters: Prisma.JsonValue; shared: boolean; updated_at: Date };

@Injectable()
export class TicketViewsService {
    constructor(private readonly prisma: PrismaService) { }

    private shape(r: Row, me: string, defaultId: string | null, owner?: string) {
        return { id: r.id, name: r.name, filters: (r.filters ?? {}) as ViewFilters, shared: r.shared, mine: r.user_id === me, owner: r.user_id === me ? undefined : owner ?? null, isDefault: r.id === defaultId, updatedAt: r.updated_at.toISOString() };
    }

    /** The person's own views, then the ones others shared with the team. */
    async list(req: any) {
        const org = orgOf(req);
        const me = userOf(req);
        const [rows, def] = await Promise.all([
            this.prisma.ticket_saved_views.findMany({ where: { organization_id: org, OR: [{ user_id: me }, { shared: true }] }, orderBy: { name: "asc" }, take: 500 }),
            this.prisma.ticket_saved_view_defaults.findUnique({ where: { user_id: me } }),
        ]);
        const owners = rows.filter((r) => r.user_id !== me).map((r) => r.user_id);
        const users = owners.length ? await this.prisma.users.findMany({ where: { id: { in: [...new Set(owners)] } }, select: { id: true, email: true, first_name: true, last_name: true } }) : [];
        const names = new Map(users.map((u) => [u.id, `${u.first_name ?? ""} ${u.last_name ?? ""}`.trim() || String(u.email)]));
        // A default that points at a view that is no longer visible (made private again by its owner) counts as none.
        const defaultId = def && rows.some((r) => r.id === def.view_id) ? def.view_id : null;
        const items = rows.map((r) => this.shape(r, me, defaultId, names.get(r.user_id))).sort((a, b) => Number(b.mine) - Number(a.mine) || a.name.localeCompare(b.name));
        return { items, defaultViewId: defaultId };
    }

    private async setDefault(me: string, viewId: string | null) {
        if (!viewId) {
            await this.prisma.ticket_saved_view_defaults.deleteMany({ where: { user_id: me } });
            return;
        }
        await this.prisma.ticket_saved_view_defaults.upsert({ where: { user_id: me }, create: { user_id: me, view_id: viewId }, update: { view_id: viewId, updated_at: new Date() } });
    }

    async create(req: any, body: any) {
        const org = orgOf(req);
        const me = userOf(req);
        const name = cleanName(body?.name);
        const filters = cleanViewFilters(body?.filters);
        if ((await this.prisma.ticket_saved_views.count({ where: { user_id: me } })) >= MAX_VIEWS) throw new BadRequestException(`You can keep ${MAX_VIEWS} views at most.`);
        try {
            const row = await this.prisma.ticket_saved_views.create({ data: { organization_id: org, user_id: me, name, filters: filters as Prisma.InputJsonValue, shared: body?.shared === true } });
            if (body?.makeDefault === true) await this.setDefault(me, row.id);
            return this.shape(row, me, body?.makeDefault === true ? row.id : null);
        } catch (e: any) {
            if (e?.code === "P2002" || e?.code === "P2010") throw new ConflictException("You already have a view with that name.");
            throw e;
        }
    }

    async update(req: any, id: string, body: any) {
        const org = orgOf(req);
        const me = userOf(req);
        if (!isCanonicalUuid(id)) throw new NotFoundException("View not found");
        const row = await this.prisma.ticket_saved_views.findFirst({ where: { id, organization_id: org, OR: [{ user_id: me }, { shared: true }] } });
        if (!row) throw new NotFoundException("View not found");
        const edits = body?.name !== undefined || body?.filters !== undefined || body?.shared !== undefined;
        if (edits && row.user_id !== me) throw new ForbiddenException("Only the person who made a view can change it. Save a copy of your own instead.");
        const data: Prisma.ticket_saved_viewsUpdateInput = {};
        if (body?.name !== undefined) data.name = cleanName(body.name);
        if (body?.filters !== undefined) data.filters = cleanViewFilters(body.filters) as Prisma.InputJsonValue;
        if (body?.shared !== undefined) data.shared = body.shared === true;
        let saved = row;
        if (Object.keys(data).length) {
            try {
                saved = await this.prisma.ticket_saved_views.update({ where: { id }, data: { ...data, updated_at: new Date() } });
            } catch (e: any) {
                if (e?.code === "P2002" || e?.code === "P2010") throw new ConflictException("You already have a view with that name.");
                throw e;
            }
        }
        if (body?.makeDefault === true) await this.setDefault(me, id);
        else if (body?.makeDefault === false) await this.prisma.ticket_saved_view_defaults.deleteMany({ where: { user_id: me, view_id: id } });
        const def = await this.prisma.ticket_saved_view_defaults.findUnique({ where: { user_id: me } });
        return this.shape(saved, me, def?.view_id ?? null);
    }

    async remove(req: any, id: string) {
        const org = orgOf(req);
        const me = userOf(req);
        if (!isCanonicalUuid(id)) throw new NotFoundException("View not found");
        const row = await this.prisma.ticket_saved_views.findFirst({ where: { id, organization_id: org } });
        if (!row || (row.user_id !== me && !row.shared)) throw new NotFoundException("View not found");
        if (row.user_id !== me) throw new ForbiddenException("Only the person who made a view can delete it.");
        await this.prisma.ticket_saved_views.delete({ where: { id } });
        return { ok: true };
    }
}
