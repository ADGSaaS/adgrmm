// Escalation with levels: the settings (names and targets, per customer if wanted), moving a ticket up or down a level,
// and what happened to it. The rules themselves are in escalation.core.ts.
import { BadRequestException, Injectable, Logger, NotFoundException, Optional } from "@nestjs/common";
import { TicketGroupsService } from "./ticket-groups.service";
import { randomUUID } from "crypto";
import { isCanonicalUuid } from "../common/agent-lookup.util";
import { PrismaService } from "../storage/prisma.service";
import { ClientAccessService } from "../reports/client-access.service";
import { ServiceDeskService } from "../service-desk/service-desk.service";
import { WebhooksService } from "../webhooks/webhooks.service";
import { SmtpService } from "../smtp/smtp.service";
import { EmailTemplatesService } from "../templates/email-templates.service";
import { isDemoMode } from "../demo-mode/demo-mode.rules";
import { cleanLevels, cleanReason, defaultLevelName, escalationNote, leastLoaded, nextLevel, raisePriority, resolveLevels, type LevelRow, type TargetKind } from "./escalation.core";

const orgOf = (req: any): string => {
    const u = req?.user ?? null;
    const org = u?.organizationId ?? u?.organization_id ?? u?.orgId ?? u?.org ?? null;
    if (!org || !isCanonicalUuid(String(org))) throw new BadRequestException("No organization in the session.");
    return String(org);
};
const userIdOf = (req: any): string | null => (req?.user?.id && isCanonicalUuid(String(req.user.id)) ? String(req.user.id) : null);
const actorName = (req: any): string => {
    const u = req?.user ?? {};
    return String(u.name ?? u.fullName ?? "").trim() || String(u.email ?? u.username ?? "").trim() || "System";
};
const nameOf = (u: { first_name: string | null; last_name: string | null; email: unknown }) => `${u.first_name ?? ""} ${u.last_name ?? ""}`.trim() || String(u.email);
const dbToApi = (p: string) => (p === "normal" ? "medium" : p);
const apiToDb = (p: string) => (p === "medium" ? "normal" : p);

export type EscalationConfig = { enabled: boolean; raisePriority: boolean; requireReason: boolean; notify: boolean };
const DEFAULT_CONFIG: EscalationConfig = { enabled: false, raisePriority: false, requireReason: false, notify: true };

@Injectable()
export class EscalationService {
    private readonly log = new Logger(EscalationService.name);

    constructor(
        private readonly prisma: PrismaService,
        private readonly access: ClientAccessService,
        private readonly desk: ServiceDeskService,
        private readonly webhooks: WebhooksService,
        private readonly smtp: SmtpService,
        private readonly templates: EmailTemplatesService,
        @Optional() private readonly teams?: TicketGroupsService,
    ) { }

    /* ------------------------------ reading the settings ------------------------------ */

    async config(orgId: string): Promise<EscalationConfig> {
        const r = await this.prisma.ticket_escalation_config.findUnique({ where: { organization_id: orgId } });
        return r ? { enabled: r.enabled, raisePriority: r.raise_priority, requireReason: r.require_reason, notify: r.notify } : { ...DEFAULT_CONFIG };
    }

    private async defaultLevels(orgId: string): Promise<LevelRow[]> {
        const rows = await this.prisma.ticket_escalation_levels.findMany({ where: { organization_id: orgId, client_id: null }, orderBy: { level: "asc" } });
        return rows.map((r) => ({ level: r.level, name: r.name, targetKind: r.target_kind as TargetKind, targetId: r.target_id }));
    }

    /** The levels a customer's tickets use. */
    async levelsFor(orgId: string, clientId: string | null): Promise<LevelRow[]> {
        const defaults = await this.defaultLevels(orgId);
        if (!clientId || !defaults.length) return defaults;
        const own = await this.prisma.ticket_escalation_levels.findMany({ where: { organization_id: orgId, client_id: clientId } });
        return resolveLevels(defaults, own.map((r) => ({ level: r.level, targetKind: r.target_kind as TargetKind, targetId: r.target_id })));
    }

    /** Level names for the ticket screens, and whether escalation is on. Anyone who can read tickets may see the names. */
    async summary(req: any) {
        const orgId = orgOf(req);
        const [cfg, levels] = await Promise.all([this.config(orgId), this.defaultLevels(orgId)]);
        return { enabled: cfg.enabled && levels.length >= 2, requireReason: cfg.requireReason, raisePriority: cfg.raisePriority, notify: cfg.notify, levels: levels.map((l) => ({ level: l.level, name: l.name })) };
    }

    /** The name of each level, for decorating a list of tickets. Empty when nothing is set up. */
    async levelNames(orgId: string): Promise<Map<number, string>> {
        const rows = await this.prisma.ticket_escalation_levels.findMany({ where: { organization_id: orgId, client_id: null }, select: { level: true, name: true } });
        return new Map(rows.map((r) => [r.level, r.name]));
    }

    /** The whole setup, for the administration screen: the settings, the levels, each customer's own targets, and who can be chosen. */
    async settings(req: any) {
        const orgId = orgOf(req);
        const own = await this.prisma.ticket_escalation_levels.findMany({ where: { organization_id: orgId, client_id: { not: null } }, orderBy: [{ client_id: "asc" }, { level: "asc" }] });
        const ownClients = [...new Set(own.map((o) => o.client_id as string))];
        const [cfg, levels, users, groups, roles, clients] = await Promise.all([
            this.config(orgId),
            this.defaultLevels(orgId),
            this.prisma.users.findMany({ where: { organization_id: orgId, status: "active" }, select: { id: true, email: true, first_name: true, last_name: true }, orderBy: { email: "asc" }, take: 500 }),
            this.prisma.user_groups.findMany({ where: { organization_id: orgId }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
            this.prisma.roles.findMany({ where: { OR: [{ organization_id: orgId }, { organization_id: null }] }, select: { id: true, name: true }, orderBy: { name: "asc" } }),
            this.prisma.clients.findMany({ where: { organization_id: orgId, id: { in: ownClients } }, select: { id: true, name: true } }),
        ]);
        const clientName = new Map(clients.map((c) => [c.id, c.name]));
        const byClient = new Map<string, LevelRow[]>();
        for (const o of own) {
            const list = byClient.get(o.client_id as string) ?? [];
            list.push({ level: o.level, name: o.name, targetKind: o.target_kind as TargetKind, targetId: o.target_id });
            byClient.set(o.client_id as string, list);
        }
        return {
            ...cfg,
            levels,
            overrides: [...byClient.entries()].map(([clientId, lv]) => ({ clientId, clientName: clientName.get(clientId) ?? "Customer", levels: lv.map((l) => ({ level: l.level, targetKind: l.targetKind, targetId: l.targetId })) })),
            options: {
                users: users.map((u) => ({ id: u.id, name: nameOf(u) })),
                groups: groups.map((g) => ({ id: g.id, name: g.name })),
                roles: roles.map((r) => ({ id: r.id, name: r.name })),
            },
        };
    }

    /* ------------------------------ changing the settings ------------------------------ */

    /** Every target has to exist in this organization. */
    private async checkTargets(orgId: string, levels: Pick<LevelRow, "level" | "targetKind" | "targetId">[]) {
        for (const l of levels) {
            if (l.targetKind === "none" || !l.targetId) continue;
            let ok = false;
            if (l.targetKind === "user") ok = !!(await this.prisma.users.findFirst({ where: { id: l.targetId, organization_id: orgId, status: "active" }, select: { id: true } }));
            else if (l.targetKind === "group") ok = !!(await this.prisma.user_groups.findFirst({ where: { id: l.targetId, organization_id: orgId }, select: { id: true } }));
            else ok = !!(await this.prisma.roles.findFirst({ where: { id: l.targetId, OR: [{ organization_id: orgId }, { organization_id: null }] }, select: { id: true } }));
            if (!ok) throw new BadRequestException(`The ${l.targetKind} chosen for level ${l.level} does not exist.`);
        }
    }

    async saveSettings(req: any, body: any) {
        const orgId = orgOf(req);
        const flag = (v: unknown, name: string) => {
            if (typeof v !== "boolean") throw new BadRequestException(`${name} has to be true or false.`);
            return v;
        };
        const cleaned = cleanLevels(body?.levels ?? [], { needNames: true });
        if (!cleaned.ok) throw new BadRequestException(cleaned.error);
        const enabled = flag(body?.enabled, "enabled");
        if (enabled && cleaned.levels.length < 2) throw new BadRequestException("Name at least two levels before turning escalation on.");
        const data = { enabled, raise_priority: flag(body?.raisePriority ?? false, "raisePriority"), require_reason: flag(body?.requireReason ?? false, "requireReason"), notify: flag(body?.notify ?? true, "notify") };
        await this.checkTargets(orgId, cleaned.levels);
        await this.prisma.$transaction(async (tx) => {
            await tx.ticket_escalation_config.upsert({ where: { organization_id: orgId }, create: { organization_id: orgId, ...data }, update: { ...data, updated_at: new Date() } });
            const keep = cleaned.levels.map((l) => l.level);
            await tx.ticket_escalation_levels.deleteMany({ where: { organization_id: orgId, client_id: null, level: { notIn: keep } } });
            // A customer's own target for a level that no longer exists would never be used.
            await tx.ticket_escalation_levels.deleteMany({ where: { organization_id: orgId, client_id: { not: null }, level: { notIn: keep } } });
            for (const l of cleaned.levels) {
                const found = await tx.ticket_escalation_levels.findFirst({ where: { organization_id: orgId, client_id: null, level: l.level }, select: { id: true } });
                const row = { name: l.name, target_kind: l.targetKind, target_id: l.targetId, updated_at: new Date() };
                if (found) await tx.ticket_escalation_levels.update({ where: { id: found.id }, data: row });
                else await tx.ticket_escalation_levels.create({ data: { organization_id: orgId, client_id: null, level: l.level, ...row } });
            }
        });
        return this.settings(req);
    }

    /** Replaces one customer's own targets. An empty list takes the customer back to the defaults. */
    async saveCustomer(req: any, clientId: string, body: any) {
        const orgId = orgOf(req);
        if (!isCanonicalUuid(clientId)) throw new BadRequestException("Choose a customer.");
        const client = await this.prisma.clients.findFirst({ where: { id: clientId, organization_id: orgId }, select: { id: true } });
        if (!client) throw new NotFoundException("Customer not found");
        const cleaned = cleanLevels(body?.levels ?? [], { needNames: false });
        if (!cleaned.ok) throw new BadRequestException(cleaned.error);
        const defaults = await this.defaultLevels(orgId);
        for (const l of cleaned.levels) if (!defaults.some((d) => d.level === l.level)) throw new BadRequestException(`Level ${l.level} is not one of the levels set up for the organization.`);
        await this.checkTargets(orgId, cleaned.levels);
        await this.prisma.$transaction(async (tx) => {
            await tx.ticket_escalation_levels.deleteMany({ where: { organization_id: orgId, client_id: clientId } });
            for (const l of cleaned.levels) {
                const base = defaults.find((d) => d.level === l.level)!;
                await tx.ticket_escalation_levels.create({ data: { organization_id: orgId, client_id: clientId, level: l.level, name: base.name, target_kind: l.targetKind, target_id: l.targetId } });
            }
        });
        return this.settings(req);
    }

    /* ------------------------------ moving a ticket ------------------------------ */

    /** The people who can take a ticket handed to this target. */
    private async candidates(orgId: string, kind: TargetKind, targetId: string | null): Promise<string[]> {
        if (!targetId || kind === "none") return [];
        if (kind === "user") return (await this.prisma.users.findFirst({ where: { id: targetId, organization_id: orgId, status: "active" }, select: { id: true } })) ? [targetId] : [];
        const where = kind === "group" ? { user_group_members: { some: { group_id: targetId } } } : { user_roles_user_roles_user_idTousers: { some: { role_id: targetId } } };
        const rows = await this.prisma.users.findMany({ where: { organization_id: orgId, status: "active", ...where }, select: { id: true }, take: 500 });
        return rows.map((r) => r.id);
    }

    /** The person a ticket goes to at a level. Null leaves the ticket with whoever has it. */
    async pick(orgId: string, level: LevelRow | undefined, current: string | null): Promise<{ userId: string | null; groupId?: string; note?: string }> {
        if (!level || level.targetKind === "none") return { userId: null };
        const ids = await this.candidates(orgId, level.targetKind, level.targetId);
        // A level whose target is a group hands the ticket to that team (the same field Assign to a team uses), and a member of it takes it.
        const groupId = level.targetKind === "group" && level.targetId ? level.targetId : undefined;
        if (!ids.length) return { userId: null, ...(groupId ? { groupId } : {}), note: `Nobody is available at ${level.name}, so the ticket kept its assignee.` };
        if (ids.length === 1) return { userId: ids[0], ...(groupId ? { groupId } : {}) };
        // Whoever already has the ticket may stay when the team is the target: it is not moved from one person to the same team.
        if (current && ids.includes(current)) return { userId: current, ...(groupId ? { groupId } : {}) };
        const counts = await this.prisma.$queryRaw<{ id: string; open: number }[]>`
            SELECT u.id::text AS id, (SELECT count(*)::int FROM tickets t WHERE t.assignee_user_id = u.id AND t.status::text NOT IN ('resolved', 'closed')) AS open
              FROM users u WHERE u.id = ANY(${ids}::uuid[])`;
        return { userId: leastLoaded(counts.map((c) => ({ id: c.id, open: c.open }))), ...(groupId ? { groupId } : {}) };
    }

    private async visible(req: any, row: { client_id: string | null; assignee_user_id: string | null; assigned_group_id?: string | null }): Promise<boolean> {
        const me = userIdOf(req);
        const allowed = await this.access.allowedFor(me);
        if (!allowed) return true;
        if ((!!row.client_id && allowed.includes(row.client_id)) || (!!me && row.assignee_user_id === me)) return true;
        // A ticket handed to a team is visible to the people in that team.
        return !!me && !!row.assigned_group_id && !!(await this.prisma.user_group_members.findUnique({ where: { group_id_user_id: { group_id: row.assigned_group_id, user_id: me } }, select: { user_id: true } }));
    }

    /** Moves a ticket one level up or down. */
    async move(ticketId: string, req: any, direction: "up" | "down", body: any) {
        const orgId = orgOf(req);
        if (!isCanonicalUuid(ticketId)) throw new NotFoundException("Ticket not found");
        const cfg = await this.config(orgId);
        const t = await this.prisma.tickets.findFirst({
            where: { id: ticketId, organization_id: orgId },
            select: { id: true, ticket_number: true, subject: true, client_id: true, status: true, priority: true, assignee_user_id: true, assigned_group_id: true, escalation_level: true },
        });
        if (!t || !(await this.visible(req, t))) throw new NotFoundException("Ticket not found");
        const levels = await this.levelsFor(orgId, t.client_id);
        if (!cfg.enabled || levels.length < 2) throw new BadRequestException("Escalation is not set up. An administrator can turn it on in Administration > Service desk.");
        if (t.status === "closed" || t.status === "resolved") throw new BadRequestException("A resolved or closed ticket cannot be escalated. Reopen it first.");
        const mv = nextLevel(t.escalation_level, levels.length, direction);
        if (!mv.ok) throw new BadRequestException(mv.reason);
        const reason = cleanReason(body?.reason);
        if (cfg.requireReason && !reason) throw new BadRequestException(direction === "up" ? "Say why this ticket is being escalated." : "Say why this ticket is being moved back down.");

        const from = levels.find((l) => l.level === t.escalation_level);
        const to = levels.find((l) => l.level === mv.to)!;
        const fromName = from?.name ?? defaultLevelName(t.escalation_level);
        const toName = to.name;
        const picked = await this.pick(orgId, to, t.assignee_user_id);
        const newAssignee = picked.userId ?? t.assignee_user_id;
        const newGroup = picked.groupId ?? t.assigned_group_id;
        const oldPriority = dbToApi(String(t.priority));
        const newPriority = direction === "up" && cfg.raisePriority ? raisePriority(oldPriority) : oldPriority;
        const actor = actorName(req);
        const me = userIdOf(req);
        const now = new Date();

        await this.prisma.$transaction(async (tx) => {
            // Moves are one at a time: if somebody else moved the ticket meanwhile, this one is refused instead of skipping a level.
            const done = await tx.tickets.updateMany({
                where: { id: t.id, escalation_level: t.escalation_level },
                data: { escalation_level: mv.to, escalated_at: now, updated_at: now, ...(newAssignee !== t.assignee_user_id ? { assignee_user_id: newAssignee } : {}), ...(newGroup !== t.assigned_group_id ? { assigned_group_id: newGroup } : {}), ...(newPriority !== oldPriority ? { priority: apiToDb(newPriority) as any } : {}) },
            });
            if (done.count === 0) throw new BadRequestException("Somebody else just moved this ticket. Reload it and try again.");
            await tx.ticket_escalations.create({
                data: { ticket_id: t.id, organization_id: orgId, direction, from_level: t.escalation_level, to_level: mv.to, from_level_name: fromName, to_level_name: toName, reason: reason || null, actor_user_id: me, actor_name: actor, from_assignee_user_id: t.assignee_user_id, to_assignee_user_id: newAssignee, from_priority: oldPriority, to_priority: newPriority },
            });
            const base = now.getTime();
            const changes: { field: string; from: string | null; to: string | null }[] = [{ field: "escalation", from: fromName, to: toName }];
            if (newAssignee !== t.assignee_user_id) changes.push({ field: "assignee", from: t.assignee_user_id, to: newAssignee });
            if (newGroup !== t.assigned_group_id) {
                const gs = await tx.user_groups.findMany({ where: { id: { in: [t.assigned_group_id, newGroup].filter((x): x is string => !!x) } }, select: { id: true, name: true } });
                const gn = new Map(gs.map((g) => [g.id, g.name]));
                changes.push({ field: "team", from: t.assigned_group_id ? gn.get(t.assigned_group_id) ?? null : null, to: newGroup ? gn.get(newGroup) ?? null : null });
            }
            if (newPriority !== oldPriority) changes.push({ field: "priority", from: oldPriority, to: newPriority });
            await tx.ticket_activity.create({
                data: { id: randomUUID(), ticket_id: t.id, kind: "note", body: escalationNote(direction, fromName, toName, actor, reason), attachments: [], time_worked_seconds: 0, notify_customer: false, author: actor, is_internal: true, is_handoff: false, created_at: new Date(base) },
            });
            await tx.ticket_activity.createMany({
                data: changes.map((c, i) => ({ id: randomUUID(), ticket_id: t.id, kind: "change", body: `${c.field}: ${c.from ?? "-"} -> ${c.to ?? "-"}`, attachments: [], time_worked_seconds: 0, notify_customer: false, author: actor, is_internal: true, field: c.field, from_value: c.from, to_value: c.to, created_at: new Date(base + 1 + i) })),
            });
        });

        // The SLA clocks follow priority; the webhook tells whatever listens that the ticket changed.
        if (newPriority !== oldPriority) await this.desk.onChanged(t.id, {}).catch(() => undefined);
        void this.webhooks.emitTicket("ticket.updated", t.id, { changes: [{ field: "escalation", from: fromName, to: toName }], changedBy: actor }, orgId);

        // The team the ticket was handed to is told as Administration > Ticket emails says (the person who took it has the escalation email).
        if (newGroup && newGroup !== t.assigned_group_id && this.teams) await this.teams.notifyAssigned({ ticketId: t.id, orgId, groupId: newGroup, actorUserId: me, actor });

        const notified = cfg.notify && direction === "up" && newAssignee && newAssignee !== me ? await this.notify(orgId, t, { assigneeId: newAssignee, fromName, toName, actor, reason, priority: newPriority }) : false;
        return { ok: true, level: mv.to, levelName: toName, assigneeUserId: newAssignee, assignedGroupId: newGroup, priority: newPriority, notified, ...(picked.note ? { note: picked.note } : {}) };
    }

    private async nameMap(tx: Pick<PrismaService, "users">, ids: (string | null)[]) {
        const wanted = [...new Set(ids.filter((x): x is string => !!x))];
        if (!wanted.length) return new Map<string, string>();
        const rows = await tx.users.findMany({ where: { id: { in: wanted } }, select: { id: true, email: true, first_name: true, last_name: true } });
        return new Map(rows.map((u) => [u.id, nameOf(u)]));
    }

    /** Tells the person the ticket now belongs to, by email, with the wording of the template "ticket.escalated". Never throws. */
    private async notify(orgId: string, t: { id: string; ticket_number: bigint; subject: string; client_id: string | null }, o: { assigneeId: string; fromName: string; toName: string; actor: string; reason: string; priority: string }): Promise<boolean> {
        if (isDemoMode()) return false;
        try {
            const user = await this.prisma.users.findUnique({ where: { id: o.assigneeId }, select: { email: true, first_name: true, last_name: true } });
            if (!user?.email) return false;
            const client = t.client_id ? await this.prisma.clients.findUnique({ where: { id: t.client_id }, select: { name: true } }) : null;
            const base = (process.env.PUBLIC_CONSOLE_URL || "").replace(/\/+$/, "");
            const mail = await this.templates.render("ticket.escalated", {
                name: nameOf({ ...user, email: user.email }),
                ticket_number: String(t.ticket_number),
                ticket_subject: t.subject,
                customer: client?.name ?? "",
                from_level: o.fromName,
                to_level: o.toName,
                actor: o.actor,
                priority: o.priority,
                reason_line: o.reason ? `Reason: ${o.reason}` : "",
                link: base ? `${base}/tickets/${t.id}` : "",
            }, orgId);
            const r = await this.smtp.sendPlain("tickets", String(user.email), mail.subject, mail.body);
            return r.ok;
        } catch (e) {
            this.log.warn(`Escalation email failed: ${(e as Error)?.name}`);
            return false;
        }
    }

    /** What happened to a ticket, newest first. */
    async history(ticketId: string, req: any) {
        const orgId = orgOf(req);
        if (!isCanonicalUuid(ticketId)) throw new NotFoundException("Ticket not found");
        const t = await this.prisma.tickets.findFirst({ where: { id: ticketId, organization_id: orgId }, select: { id: true, client_id: true, assignee_user_id: true, assigned_group_id: true } });
        if (!t || !(await this.visible(req, t))) throw new NotFoundException("Ticket not found");
        const rows = await this.prisma.ticket_escalations.findMany({ where: { ticket_id: t.id }, orderBy: { created_at: "desc" }, take: 100 });
        const names = await this.nameMap(this.prisma, rows.flatMap((r) => [r.from_assignee_user_id, r.to_assignee_user_id]));
        return rows.map((r) => ({
            id: r.id,
            at: r.created_at.toISOString(),
            direction: r.direction,
            fromLevel: r.from_level,
            toLevel: r.to_level,
            fromName: r.from_level_name,
            toName: r.to_level_name,
            reason: r.reason,
            by: r.actor_name,
            fromAssignee: r.from_assignee_user_id ? names.get(r.from_assignee_user_id) ?? null : null,
            toAssignee: r.to_assignee_user_id ? names.get(r.to_assignee_user_id) ?? null : null,
            fromPriority: r.from_priority,
            toPriority: r.to_priority,
        }));
    }
}
