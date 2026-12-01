// User groups as assignment teams: the list of teams with what is waiting in each, how a team is told about a ticket, and a person's
// own choice about "My tickets". The group itself (members, permissions, name) stays the existing user_groups; nothing is copied.
import { BadRequestException, Injectable, Logger, Optional } from "@nestjs/common";
import { isCanonicalUuid } from "../common/agent-lookup.util";
import { PrismaService } from "../storage/prisma.service";
import { ClientAccessService } from "../reports/client-access.service";
import { ticketScopeSql } from "../service-desk/queues.service";
import { TicketMailService } from "../templates/ticket-mail.service";
import { isDemoMode } from "../demo-mode/demo-mode.rules";
import { cleanNotifyMode, groupNotifyMode, type GroupNotifyMode } from "./ticket-groups.core";

const orgOf = (req: any): string => {
    const u = req?.user ?? null;
    const org = u?.organizationId ?? u?.organization_id ?? u?.orgId ?? u?.org ?? null;
    if (!org || !isCanonicalUuid(String(org))) throw new BadRequestException("No organization in the session.");
    return String(org);
};
const userOf = (req: any): string | null => (req?.user?.id && isCanonicalUuid(String(req.user.id)) ? String(req.user.id) : null);

export type TeamView = { id: string; name: string; description: string | null; color: string | null; memberCount: number; isMember: boolean; open: number; waiting: number };

@Injectable()
export class TicketGroupsService {
    private readonly log = new Logger("TicketGroups");

    constructor(
        private readonly prisma: PrismaService,
        private readonly access: ClientAccessService,
        @Optional() private readonly ticketMail?: TicketMailService,
    ) { }

    /** A group chosen as a ticket's team has to be one of this organization. Null (or empty) is no team. */
    async check(orgId: string | null, groupId: unknown): Promise<{ id: string; name: string } | null> {
        if (groupId === null || groupId === undefined || groupId === "") return null;
        const id = String(groupId);
        const g = isCanonicalUuid(id) ? await this.prisma.user_groups.findFirst({ where: { id, ...(orgId ? { organization_id: orgId } : {}) }, select: { id: true, name: true } }) : null;
        if (!g) throw new BadRequestException("That group does not exist.");
        return g;
    }

    /** Names and colours, for the ticket screens. */
    async namesOf(ids: (string | null | undefined)[]): Promise<Map<string, { name: string; color: string | null }>> {
        const wanted = [...new Set(ids.filter((x): x is string => !!x))];
        if (!wanted.length) return new Map();
        const rows = await this.prisma.user_groups.findMany({ where: { id: { in: wanted } }, select: { id: true, name: true, color: true } });
        return new Map(rows.map((g) => [g.id, { name: g.name, color: g.color }]));
    }

    /** True when the person belongs to the team. */
    async isMember(userId: string | null, groupId: string | null): Promise<boolean> {
        if (!userId || !groupId) return false;
        return !!(await this.prisma.user_group_members.findUnique({ where: { group_id_user_id: { group_id: groupId, user_id: userId } }, select: { user_id: true } }));
    }

    /** Every group with how many open tickets it holds, within what the person may see. Anyone who reads tickets may read this: it is what the team pickers show. */
    async list(req: any): Promise<{ items: TeamView[] }> {
        const orgId = orgOf(req);
        const me = userOf(req);
        const allowed = await this.access.allowedFor(me);
        const [groups, counts] = await Promise.all([
            this.prisma.user_groups.findMany({
                where: { organization_id: orgId },
                select: { id: true, name: true, description: true, color: true, _count: { select: { user_group_members: true } }, ...(me ? { user_group_members: { where: { user_id: me }, select: { user_id: true } } } : {}) },
                orderBy: { name: "asc" },
            }),
            this.prisma.$queryRaw<{ group_id: string; open: number; waiting: number }[]>`
                SELECT t.assigned_group_id::text AS group_id, count(*)::int AS open, count(*) FILTER (WHERE t.assignee_user_id IS NULL)::int AS waiting
                  FROM tickets t
                 WHERE t.organization_id = ${orgId}::uuid AND t.assigned_group_id IS NOT NULL AND t.status::text NOT IN ('resolved', 'closed') AND ${ticketScopeSql(allowed, me)}
                 GROUP BY t.assigned_group_id`,
        ]);
        const n = new Map(counts.map((c) => [c.group_id, c]));
        return {
            items: groups.map((g: any) => ({
                id: g.id,
                name: g.name,
                description: g.description ?? null,
                color: g.color ?? null,
                memberCount: g._count.user_group_members,
                isMember: Array.isArray(g.user_group_members) && g.user_group_members.length > 0,
                open: n.get(g.id)?.open ?? 0,
                waiting: n.get(g.id)?.waiting ?? 0,
            })),
        };
    }

    /* ------------------------------ how a team is told ------------------------------ */

    async settings(orgId: string): Promise<{ mode: GroupNotifyMode; inApp: boolean; email: boolean }> {
        const [row, mail] = await Promise.all([
            this.prisma.ticket_group_settings.findUnique({ where: { organization_id: orgId } }),
            this.ticketMail?.ruleFor(orgId, "group_assigned", null),
        ]);
        const inApp = row ? row.in_app : true;
        const email = mail?.rule.enabled === true;
        return { mode: groupNotifyMode(email, inApp), inApp, email };
    }

    /** off: nobody is told. in_app: a notice in the console for each member. email: the notice and an email to each member (the wording is the template ticket_group_assigned). */
    async saveSettings(orgId: string, userId: string | null, rawMode: unknown) {
        const mode = cleanNotifyMode(rawMode);
        await this.prisma.ticket_group_settings.upsert({ where: { organization_id: orgId }, create: { organization_id: orgId, in_app: mode !== "off" }, update: { in_app: mode !== "off", updated_at: new Date() } });
        if (this.ticketMail) {
            const cur = await this.ticketMail.ruleFor(orgId, "group_assigned", null);
            // Switching the email off keeps what was chosen for it (template, extra addresses); with nothing saved there is nothing to switch off.
            if (mode === "email" || cur.source !== "default") {
                await this.ticketMail.save(orgId, "group_assigned", "all", { enabled: mode === "email", toAssignee: true, toRequester: false, extraAddresses: cur.rule.extraAddresses, templateKey: cur.rule.templateKey }, userId);
            }
        }
        return this.settings(orgId);
    }

    /**
     * Tells a team that a ticket was handed to it, as the setting says. Never throws: the ticket is already saved.
     * The person who did it is not told about their own action.
     */
    async notifyAssigned(o: { ticketId: string; orgId: string; groupId: string; actorUserId: string | null; actor: string }): Promise<{ notices: number; email: boolean }> {
        const out = { notices: 0, email: false };
        try {
            const s = await this.settings(o.orgId);
            if (s.mode === "off") return out;
            const g = await this.prisma.user_groups.findFirst({
                where: { id: o.groupId, organization_id: o.orgId },
                select: { name: true, user_group_members: { where: { users: { status: "active" } }, take: 200, select: { user_id: true } } },
            });
            if (!g) return out;
            const t = await this.prisma.tickets.findUnique({ where: { id: o.ticketId }, select: { ticket_number: true, subject: true } });
            const people = g.user_group_members.map((m) => m.user_id).filter((id) => id !== o.actorUserId);
            if (people.length) {
                await this.prisma.ticket_notices.createMany({
                    data: people.map((user_id) => ({ organization_id: o.orgId, user_id, ticket_id: o.ticketId, kind: "group_assigned", title: `A ticket is waiting for ${g.name}`, body: t ? `#${t.ticket_number} ${t.subject}`.slice(0, 300) : "" })),
                });
                out.notices = people.length;
            }
            if (s.mode === "email" && this.ticketMail && !isDemoMode()) {
                const r = await this.ticketMail.fire("group_assigned", o.ticketId, { actorUserId: o.actorUserId, actor: o.actor });
                out.email = r.sent.length > 0;
            }
        } catch (e) {
            this.log.warn(`Team notice failed: ${(e as Error)?.name}`);
        }
        return out;
    }

    /* ------------------------------ a person's own choice ------------------------------ */

    async prefs(req: any) {
        const me = userOf(req);
        const row = me ? await this.prisma.ticket_user_prefs.findUnique({ where: { user_id: me } }) : null;
        return { mineIncludesGroups: row?.mine_includes_groups === true };
    }

    async savePrefs(req: any, body: any) {
        const me = userOf(req);
        if (!me) throw new BadRequestException("Sign in to save this choice.");
        if (typeof body?.mineIncludesGroups !== "boolean") throw new BadRequestException("mineIncludesGroups has to be true or false.");
        await this.prisma.ticket_user_prefs.upsert({ where: { user_id: me }, create: { user_id: me, mine_includes_groups: body.mineIncludesGroups }, update: { mine_includes_groups: body.mineIncludesGroups, updated_at: new Date() } });
        return this.prefs(req);
    }
}
