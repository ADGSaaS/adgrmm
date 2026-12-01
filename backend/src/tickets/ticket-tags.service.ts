// Ticket tags: the per-organization tag list (with an optional colour), setting the tags of a ticket, and renaming, merging and
// deleting a tag everywhere. Tags are the existing ticket_tags rows; a tag nobody has coloured has no other record, so data from
// an import or the demo keeps working as it is.
import { BadRequestException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { isCanonicalUuid } from "../common/agent-lookup.util";
import { PrismaService } from "../storage/prisma.service";
import { ClientAccessService } from "../reports/client-access.service";
import { ticketScopeSql } from "../service-desk/queues.service";
import { cleanColor, diffTags, normalizeTag, resolveTags, sortTags } from "./ticket-groups.core";

const orgOf = (req: any): string => {
    const u = req?.user ?? null;
    const org = u?.organizationId ?? u?.organization_id ?? u?.orgId ?? u?.org ?? null;
    if (!org || !isCanonicalUuid(String(org))) throw new BadRequestException("No organization in the session.");
    return String(org);
};
const userOf = (req: any): string | null => (req?.user?.id && isCanonicalUuid(String(req.user.id)) ? String(req.user.id) : null);

export type TagView = { tag: string; color: string | null; count: number; open: number };

/** The tag as a lookup key: what the filter compares. */
const keyOf = (t: string) => t.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

@Injectable()
export class TicketTagsService {
    constructor(private readonly prisma: PrismaService, private readonly access: ClientAccessService) { }

    /** The tags of these tickets, in order, for the list and the ticket page. */
    async tagsOf(ticketIds: string[]): Promise<Map<string, string[]>> {
        const out = new Map<string, string[]>();
        if (!ticketIds.length) return out;
        const rows = await this.prisma.ticket_tags.findMany({ where: { ticket_id: { in: ticketIds } }, select: { ticket_id: true, tag: true }, orderBy: { tag: "asc" } });
        for (const r of rows) out.set(r.ticket_id, [...(out.get(r.ticket_id) ?? []), r.tag]);
        for (const [k, v] of out) out.set(k, sortTags(v));
        return out;
    }

    /**
     * Makes the ticket's tags the wanted ones (the ticket has been checked by the caller). Tags already on the ticket are kept as they
     * are; new ones are normalised (trimmed, lower case) and validated. Returns what it had and what it has now.
     */
    async setForTicket(ticketId: string, wanted: unknown): Promise<{ before: string[]; after: string[] }> {
        const before = (await this.tagsOf([ticketId])).get(ticketId) ?? [];
        const after = resolveTags(before, wanted);
        const { add, remove } = diffTags(before, after);
        if (add.length || remove.length) {
            await this.prisma.$transaction([
                ...(remove.length ? [this.prisma.ticket_tags.deleteMany({ where: { ticket_id: ticketId, tag: { in: remove } } })] : []),
                ...(add.length ? [this.prisma.ticket_tags.createMany({ data: add.map((tag) => ({ ticket_id: ticketId, tag })), skipDuplicates: true })] : []),
            ]);
        }
        return { before, after: sortTags(after) };
    }

    /* ------------------------------ the organization's tag list ------------------------------ */

    /**
     * Every tag in use (case-blind) and every tag that has a colour, with how many tickets have it, within what the person may see.
     * `q` narrows to tags that start with those letters (the autocomplete).
     */
    async list(req: any, q?: string, limit = 500): Promise<{ items: TagView[] }> {
        const orgId = orgOf(req);
        const me = userOf(req);
        const allowed = await this.access.allowedFor(me);
        const wanted = q ? keyOf(q) : "";
        const prefix = wanted ? wanted.replace(/[\\%_]/g, (c) => `\\${c}`) + "%" : null;
        const [used, defs] = await Promise.all([
            this.prisma.$queryRaw<{ key: string; n: number; open: number }[]>`
                SELECT lower(tg.tag) AS key, count(DISTINCT t.id)::int AS n, count(DISTINCT t.id) FILTER (WHERE t.status::text NOT IN ('resolved', 'closed'))::int AS open
                  FROM ticket_tags tg JOIN tickets t ON t.id = tg.ticket_id
                 WHERE t.organization_id = ${orgId}::uuid AND ${ticketScopeSql(allowed, me)} ${prefix ? Prisma.sql`AND lower(tg.tag) LIKE ${prefix}` : Prisma.empty}
                 GROUP BY 1`,
            this.prisma.ticket_tag_defs.findMany({ where: { organization_id: orgId, ...(wanted ? { tag_key: { startsWith: wanted } } : {}) } }),
        ]);
        const map = new Map<string, TagView>();
        for (const u of used) map.set(u.key, { tag: u.key, color: null, count: u.n, open: u.open });
        for (const d of defs) {
            const cur = map.get(d.tag_key);
            map.set(d.tag_key, { tag: d.tag_key, color: d.color, count: cur?.count ?? 0, open: cur?.open ?? 0 });
        }
        const items = [...map.values()].sort((a, b) => a.tag.localeCompare(b.tag)).slice(0, Math.min(Math.max(1, limit), 1000));
        return { items };
    }

    /** Adds a tag to the organization's list, or changes its colour. A tag on the list with no tickets stays until it is deleted. */
    async save(req: any, body: any): Promise<TagView> {
        const orgId = orgOf(req);
        const tag = normalizeTag(body?.name ?? body?.tag);
        const color = body?.color === undefined ? undefined : cleanColor(body.color);
        const existing = await this.prisma.ticket_tag_defs.findUnique({ where: { organization_id_tag_key: { organization_id: orgId, tag_key: tag } } });
        await this.prisma.ticket_tag_defs.upsert({
            where: { organization_id_tag_key: { organization_id: orgId, tag_key: tag } },
            create: { organization_id: orgId, tag_key: tag, color: color ?? null },
            update: { ...(color !== undefined ? { color } : {}) },
        });
        const n = await this.usage(orgId, [tag]);
        return { tag, color: color !== undefined ? color : existing?.color ?? null, count: n.count, open: n.open };
    }

    private async usage(orgId: string, keys: string[]) {
        const [r] = await this.prisma.$queryRaw<{ n: number; open: number }[]>`
            SELECT count(DISTINCT t.id)::int AS n, count(DISTINCT t.id) FILTER (WHERE t.status::text NOT IN ('resolved', 'closed'))::int AS open
              FROM ticket_tags tg JOIN tickets t ON t.id = tg.ticket_id
             WHERE t.organization_id = ${orgId}::uuid AND lower(tg.tag) = ANY(${keys}::text[])`;
        return { count: r?.n ?? 0, open: r?.open ?? 0 };
    }

    /** Moves every ticket of the organization from the old tags to `to` (a rename is a merge of one). The old tags disappear; the first colour found is kept. */
    async merge(req: any, body: any): Promise<{ tag: string; tickets: number }> {
        const orgId = orgOf(req);
        const to = normalizeTag(body?.to);
        const rawFrom: unknown[] = Array.isArray(body?.from) ? body.from : body?.tag !== undefined ? [body.tag] : [];
        if (!rawFrom.length) throw new BadRequestException("Choose the tag or tags to merge.");
        if (rawFrom.length > 50) throw new BadRequestException("That is too many tags at once.");
        const fromKeys = [...new Set(rawFrom.map((f) => keyOf(String(f ?? ""))).filter(Boolean))];
        if (!fromKeys.length) throw new BadRequestException("Choose the tag or tags to merge.");
        const toKey = keyOf(to);
        // Administration works on every ticket of the organization, whatever a person's own customer limits are.
        const known = new Set((await this.allKeys(orgId)));
        for (const k of fromKeys) if (!known.has(k)) throw new NotFoundException(`There is no tag "${k.slice(0, 40)}".`);
        const tickets = (await this.usage(orgId, fromKeys)).count;
        await this.prisma.$transaction(async (tx) => {
            // The target first, then the old rows go (a ticket that had two of them ends with one).
            await tx.$executeRaw`
                INSERT INTO ticket_tags (ticket_id, tag)
                SELECT DISTINCT tg.ticket_id, ${to}::text FROM ticket_tags tg JOIN tickets t ON t.id = tg.ticket_id
                 WHERE t.organization_id = ${orgId}::uuid AND lower(tg.tag) = ANY(${fromKeys}::text[])
                ON CONFLICT DO NOTHING`;
            await tx.$executeRaw`
                DELETE FROM ticket_tags tg USING tickets t
                 WHERE tg.ticket_id = t.id AND t.organization_id = ${orgId}::uuid AND lower(tg.tag) = ANY(${fromKeys}::text[]) AND tg.tag <> ${to}::text`;
            const defs = await tx.ticket_tag_defs.findMany({ where: { organization_id: orgId, tag_key: { in: [...fromKeys, toKey] } } });
            const colour = defs.find((d) => d.tag_key === toKey)?.color ?? defs.find((d) => d.color)?.color ?? null;
            await tx.ticket_tag_defs.deleteMany({ where: { organization_id: orgId, tag_key: { in: fromKeys.filter((k) => k !== toKey) } } });
            if (colour || defs.some((d) => d.tag_key === toKey)) {
                await tx.ticket_tag_defs.upsert({ where: { organization_id_tag_key: { organization_id: orgId, tag_key: toKey } }, create: { organization_id: orgId, tag_key: toKey, color: colour }, update: { color: colour } });
            }
        });
        return { tag: to, tickets };
    }

    /** Takes a tag off every ticket of the organization and off the list. */
    async remove(req: any, body: any): Promise<{ tickets: number }> {
        const orgId = orgOf(req);
        const key = keyOf(String(body?.tag ?? ""));
        if (!key) throw new BadRequestException("Choose the tag to delete.");
        if (!(await this.allKeys(orgId)).includes(key)) throw new NotFoundException("There is no such tag.");
        const tickets = (await this.usage(orgId, [key])).count;
        await this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`
                DELETE FROM ticket_tags tg USING tickets t
                 WHERE tg.ticket_id = t.id AND t.organization_id = ${orgId}::uuid AND lower(tg.tag) = ${key}`;
            await tx.ticket_tag_defs.deleteMany({ where: { organization_id: orgId, tag_key: key } });
        });
        return { tickets };
    }

    /** Every tag key of the organization, in use or on the list (no customer limits: for administration). */
    private async allKeys(orgId: string): Promise<string[]> {
        const [used, defs] = await Promise.all([
            this.prisma.$queryRaw<{ key: string }[]>`SELECT DISTINCT lower(tg.tag) AS key FROM ticket_tags tg JOIN tickets t ON t.id = tg.ticket_id WHERE t.organization_id = ${orgId}::uuid`,
            this.prisma.ticket_tag_defs.findMany({ where: { organization_id: orgId }, select: { tag_key: true } }),
        ]);
        return [...new Set([...used.map((u) => u.key), ...defs.map((d) => d.tag_key)])];
    }
}
