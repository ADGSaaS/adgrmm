// The filters the Tickets list and the saved views share, as SQL over `tickets t`: several statuses or priorities at once,
// the customer, tags, a date range, and escalation. A saved view stores exactly these names, so a view is the query it runs.
import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { isCanonicalUuid } from "../common/agent-lookup.util";

export type ListFilters = {
    /** Comma separated: any of open, in_progress, pending, resolved, closed. */
    statuses?: string;
    /** Comma separated: any of low, medium (or normal), high, urgent. */
    priorities?: string;
    /** The customer the ticket is for. */
    clientId?: string;
    /** Comma separated tags: a ticket with any of them. */
    tags?: string;
    /** YYYY-MM-DD or a full timestamp. */
    createdFrom?: string;
    createdTo?: string;
    /** Which date the range is about: created (default) or updated. */
    dateField?: string;
    /** "1" or "true": only tickets that were escalated above the first level. */
    escalated?: string;
    /** Only tickets at exactly this level (1 to 3). */
    level?: string;
    /** The team (user group) a ticket was handed to: "mine" (any of my groups), "none", or a group's id. With assignee=unassigned: waiting in that team. */
    group?: string;
    /** "all": a ticket with every one of the tags; anything else (default): with any of them. */
    tagMatch?: string;
};

export const STATUS_VALUES = ["open", "in_progress", "pending", "resolved", "closed"] as const;
export const PRIORITY_VALUES = ["low", "medium", "high", "urgent"] as const;

const DATE = /^\d{4}-\d{2}-\d{2}$/;
const STAMP = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(:\d{2}(\.\d{1,6})?)?(Z|[+-]\d{2}:?\d{2})?$/;

const words = (v: string | undefined, max: number): string[] => [...new Set(String(v ?? "").split(",").map((x) => x.trim()).filter(Boolean))].slice(0, max);

/** The accepted values of a comma separated filter, or an error naming what was wrong. */
function oneOf(v: string | undefined, allowed: readonly string[], name: string): string[] {
    const list = words(v, 10).map((x) => x.toLowerCase());
    for (const x of list) if (!allowed.includes(x)) throw new BadRequestException(`${name} must be one of ${allowed.join(", ")}.`);
    return list;
}

const flag = (v: string | undefined) => v === "1" || String(v).toLowerCase() === "true";

export function listFilterSql(q: ListFilters): Prisma.Sql[] {
    const sql: Prisma.Sql[] = [];

    const statuses = oneOf(q.statuses, STATUS_VALUES, "statuses");
    if (statuses.length) sql.push(Prisma.sql`t.status::text = ANY(${statuses}::text[])`);

    const priorities = oneOf(q.priorities, [...PRIORITY_VALUES, "normal"], "priorities").map((p) => (p === "medium" ? "normal" : p));
    if (priorities.length) sql.push(Prisma.sql`t.priority::text = ANY(${priorities}::text[])`);

    if (q.clientId) {
        if (!isCanonicalUuid(q.clientId)) throw new BadRequestException("clientId must be a customer id.");
        sql.push(Prisma.sql`t.client_id = ${q.clientId}::uuid`);
    }

    if (q.tagMatch !== undefined && q.tagMatch !== "" && q.tagMatch !== "all" && q.tagMatch !== "any") throw new BadRequestException("tagMatch must be any or all.");
    const tags = words(q.tags, 10).map((x) => x.slice(0, 60).toLowerCase());
    if (tags.length) {
        if (q.tagMatch === "all") sql.push(Prisma.sql`(SELECT count(DISTINCT lower(tg.tag)) FROM ticket_tags tg WHERE tg.ticket_id = t.id AND lower(tg.tag) = ANY(${tags}::text[])) = ${new Set(tags).size}`);
        else sql.push(Prisma.sql`EXISTS (SELECT 1 FROM ticket_tags tg WHERE tg.ticket_id = t.id AND lower(tg.tag) = ANY(${tags}::text[]))`);
    }

    const field = q.dateField === "updated" ? Prisma.raw("t.updated_at") : Prisma.raw("t.created_at");
    if (q.dateField && q.dateField !== "created" && q.dateField !== "updated") throw new BadRequestException("dateField must be created or updated.");
    if (q.createdFrom) {
        if (!DATE.test(q.createdFrom) && !STAMP.test(q.createdFrom)) throw new BadRequestException("The start date is not valid.");
        sql.push(Prisma.sql`${field} >= ${q.createdFrom}::timestamptz`);
    }
    if (q.createdTo) {
        if (DATE.test(q.createdTo)) sql.push(Prisma.sql`${field} < (${q.createdTo}::date + 1)::timestamptz`);
        else if (STAMP.test(q.createdTo)) sql.push(Prisma.sql`${field} <= ${q.createdTo}::timestamptz`);
        else throw new BadRequestException("The end date is not valid.");
    }

    if (q.level !== undefined && q.level !== "") {
        const n = Number(q.level);
        if (!Number.isInteger(n) || n < 1 || n > 3) throw new BadRequestException("level must be 1, 2 or 3.");
        sql.push(Prisma.sql`t.escalation_level = ${n}`);
    }
    if (flag(q.escalated)) sql.push(Prisma.sql`t.escalation_level > 1`);

    return sql;
}
