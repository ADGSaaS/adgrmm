import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { PrismaService } from "../storage/prisma.service";
import { SmtpService } from "../smtp/smtp.service";
import { EmailTemplatesService, type RenderedEmail } from "./email-templates.service";
import { TICKET_EMAIL_KEYS, templateDef } from "./email-template-registry";
import {
    TICKET_EVENT_INFO,
    checkRuleInput,
    eventInfo,
    resolveRule,
    suppressedNote,
    withTicketTag,
    type StoredRule,
    type TicketEvent,
} from "./ticket-mail-core";

type Person = { email: string; name: string };

type TicketContext = {
    id: string;
    orgId: string;
    number: number;
    subject: string;
    status: string;
    priority: string;
    clientId: string | null;
    customer: string;
    requester: Person | null;
    assignee: Person | null;
    portalAccountId: string | null;
    /** The team (user group) the ticket was handed to, with its active members who have an email address. */
    team: { id: string; name: string; members: Array<Person & { userId: string }> } | null;
};

const AUTHOR = "Email";

/**
 * The ticket lifecycle emails (received, reply, resolved, closed, assigned): whether each is sent, to whom, and with which template,
 * from the settings in Administration > Ticket emails. Nothing here throws into the ticket code that calls it: the ticket is already saved.
 */
@Injectable()
export class TicketMailService {
    private readonly log = new Logger("TicketMail");

    constructor(
        private readonly prisma: PrismaService,
        private readonly smtp: SmtpService,
        private readonly templates: EmailTemplatesService,
    ) { }

    /* ------------------------------ the settings ------------------------------ */

    private async rows(orgId: string, event: string): Promise<StoredRule[]> {
        const rows = await this.prisma.ticket_email_rules.findMany({ where: { organization_id: orgId, event } });
        return rows.map((r) => ({ scope: r.scope, enabled: r.enabled, toRequester: r.to_requester, toAssignee: r.to_assignee, extraAddresses: r.extra_addresses, templateKey: r.template_key ?? eventInfo(event).defaults.templateKey }));
    }

    async ruleFor(orgId: string, event: TicketEvent, clientId: string | null) {
        return resolveRule(event, await this.rows(orgId, event), clientId);
    }

    /** The grid for the settings page: every event with the rule that applies in this scope ("all" or one customer). */
    async matrix(orgId: string, scope = "all") {
        const clientId = scope === "all" ? null : await this.checkClient(orgId, scope);
        const events: Array<Record<string, unknown>> = [];
        for (const info of TICKET_EVENT_INFO) {
            const rows = await this.rows(orgId, info.event);
            const { rule, source } = resolveRule(info.event, rows, clientId);
            events.push({ event: info.event, label: info.label, description: info.description, assigneeAllowed: info.assigneeAllowed, requesterAllowed: info.requesterAllowed, defaults: info.defaults, rule, source });
        }
        const saved = new Map((await this.prisma.email_templates.findMany({ where: { organization_id: orgId, key: { in: TICKET_EMAIL_KEYS } }, select: { key: true } })).map((r) => [r.key, true]));
        const overrides = await this.prisma.$queryRaw<{ scope: string; name: string | null; events: string[] }[]>`
            SELECT r.scope, c.name, array_agg(r.event ORDER BY r.event) AS events
              FROM ticket_email_rules r LEFT JOIN clients c ON c.id::text = r.scope
             WHERE r.organization_id = ${orgId}::uuid AND r.scope <> 'all'
             GROUP BY r.scope, c.name ORDER BY c.name`;
        return {
            scope,
            events,
            templates: TICKET_EMAIL_KEYS.map((k) => ({ key: k, label: templateDef(k).label, customized: saved.has(k) })),
            overrides: overrides.map((o) => ({ clientId: o.scope, name: o.name ?? "(removed customer)", events: o.events })),
        };
    }

    private async checkClient(orgId: string, clientId: string): Promise<string> {
        if (!/^[0-9a-f-]{36}$/i.test(clientId)) throw new BadRequestException("Choose a customer.");
        const c = await this.prisma.clients.findFirst({ where: { id: clientId, organization_id: orgId }, select: { id: true } });
        if (!c) throw new BadRequestException("There is no such customer.");
        return c.id;
    }

    async save(orgId: string, event: string, scopeIn: unknown, input: Record<string, unknown>, userId: string | null) {
        const rule = checkRuleInput(event, input ?? {});
        const scope = !scopeIn || scopeIn === "all" ? "all" : await this.checkClient(orgId, String(scopeIn));
        await this.prisma.ticket_email_rules.upsert({
            where: { organization_id_scope_event: { organization_id: orgId, scope, event } },
            create: { organization_id: orgId, scope, event, enabled: rule.enabled, to_requester: rule.toRequester, to_assignee: rule.toAssignee, extra_addresses: rule.extraAddresses, template_key: rule.templateKey, updated_by: userId },
            update: { enabled: rule.enabled, to_requester: rule.toRequester, to_assignee: rule.toAssignee, extra_addresses: rule.extraAddresses, template_key: rule.templateKey, updated_by: userId, updated_at: new Date() },
        });
        return this.matrix(orgId, scope);
    }

    /** Back to the default: for "all", the behaviour from before the settings existed; for a customer, whatever applies to everyone. */
    async reset(orgId: string, event: string, scopeIn: unknown) {
        eventInfo(event);
        const scope = !scopeIn || scopeIn === "all" ? "all" : await this.checkClient(orgId, String(scopeIn));
        await this.prisma.ticket_email_rules.deleteMany({ where: { organization_id: orgId, scope, event } });
        return this.matrix(orgId, scope);
    }

    /* ------------------------------ the ticket ------------------------------ */

    private async context(ticketId: string): Promise<TicketContext | null> {
        const t = await this.prisma.tickets.findUnique({
            where: { id: ticketId },
            select: {
                id: true, organization_id: true, ticket_number: true, subject: true, status: true, priority: true, client_id: true, assignee_user_id: true, assigned_group_id: true, portal_account_id: true, requester_customer_contact_id: true,
                contacts: { select: { email: true, name: true } },
            },
        });
        if (!t) return null;
        let requester: Person | null = t.contacts?.email?.trim() ? { email: t.contacts.email.trim().toLowerCase(), name: t.contacts.name ?? "" } : null;
        // The same order the reply email uses: a contact from the customer's list, then the portal person, then the address typed in the tray window.
        if (t.requester_customer_contact_id) {
            const cc = await this.prisma.customer_contacts.findUnique({ where: { id: t.requester_customer_contact_id }, select: { email: true, name: true } });
            if (cc?.email?.trim()) requester = { email: cc.email.trim().toLowerCase(), name: cc.name ?? "" };
        }
        if (t.portal_account_id) {
            const a = await this.prisma.portal_accounts.findUnique({ where: { id: t.portal_account_id }, select: { email: true, name: true, status: true } });
            if (a && a.status !== "disabled") requester = { email: String(a.email).trim().toLowerCase(), name: a.name ?? "" };
        }
        const tray = await this.prisma.$queryRaw<Array<{ requester_email: string | null; requester_name: string | null }>>`SELECT requester_email, requester_name FROM public.tray_help_requests WHERE ticket_id = ${ticketId}::uuid AND requester_email IS NOT NULL LIMIT 1`.catch(() => []);
        if (tray[0]?.requester_email) requester = { email: tray[0].requester_email.trim().toLowerCase(), name: tray[0].requester_name ?? requester?.name ?? "" };
        const assignee = t.assignee_user_id ? await this.prisma.users.findUnique({ where: { id: t.assignee_user_id }, select: { email: true, first_name: true, last_name: true, status: true } }) : null;
        let team: TicketContext["team"] = null;
        if (t.assigned_group_id) {
            const g = await this.prisma.user_groups.findUnique({
                where: { id: t.assigned_group_id },
                select: { id: true, name: true, user_group_members: { where: { users: { status: "active" } }, take: 200, select: { users: { select: { id: true, email: true, first_name: true, last_name: true } } } } },
            });
            if (g) team = { id: g.id, name: g.name, members: g.user_group_members.filter((m) => m.users.email).map((m) => ({ userId: m.users.id, email: String(m.users.email).toLowerCase(), name: [m.users.first_name, m.users.last_name].filter(Boolean).join(" ") || String(m.users.email) })) };
        }
        const customer = t.client_id ? (await this.prisma.clients.findUnique({ where: { id: t.client_id }, select: { name: true } }))?.name ?? "" : "";
        return {
            id: t.id,
            orgId: t.organization_id,
            number: Number(t.ticket_number),
            subject: t.subject,
            status: String(t.status),
            priority: String(t.priority) === "normal" ? "medium" : String(t.priority),
            clientId: t.client_id,
            customer,
            requester,
            assignee: assignee && assignee.status === "active" && assignee.email ? { email: String(assignee.email).toLowerCase(), name: [assignee.first_name, assignee.last_name].filter(Boolean).join(" ") || String(assignee.email) } : null,
            portalAccountId: t.portal_account_id,
            team,
        };
    }

    private async company(orgId: string): Promise<string> {
        return String((await this.prisma.organizations.findUnique({ where: { id: orgId }, select: { name: true } }).catch(() => null))?.name ?? "").trim();
    }

    private async values(ctx: TicketContext, who: Person | null, extra: { message?: string; actor?: string }): Promise<Record<string, string>> {
        const company = await this.company(ctx.orgId);
        const base = (process.env.PUBLIC_CONSOLE_URL || "").replace(/\/+$/, "");
        const portal = ctx.portalAccountId ? await this.prisma.portal_settings.findFirst({ where: { organization_id: ctx.orgId, enabled: true, domain: { not: null } }, select: { domain: true } }).catch(() => null) : null;
        return {
            name: who?.name?.trim() || "there",
            company: company || "Your IT provider",
            company_prefix: company ? `${company}: ` : "",
            ticket_number: String(ctx.number),
            ticket_subject: ctx.subject,
            ticket_status: ctx.status,
            ticket_priority: ctx.priority,
            requester: ctx.requester?.name ?? "",
            customer: ctx.customer,
            technician: ctx.assignee?.name ?? "",
            team: ctx.team?.name ?? "",
            message: extra.message ?? "",
            actor: extra.actor ?? "",
            ticket_link_line: base ? `Open the ticket: ${base}/tickets/${ctx.id}` : "",
            portal_link_line: portal?.domain ? `You can follow it here: https://${portal.domain}/tickets/${ctx.id}` : "",
        };
    }

    private async note(ticketId: string, body: string): Promise<void> {
        await this.prisma.ticket_activity
            .create({ data: { id: randomUUID(), ticket_id: ticketId, kind: "change", body, attachments: [], time_worked_seconds: 0, notify_customer: false, author: AUTHOR, is_internal: true } })
            .catch(() => undefined);
    }

    private async deliver(to: string, mail: RenderedEmail): Promise<{ ok: boolean; result: string }> {
        let r = await this.smtp.sendPlain("tickets", to, mail.subject, mail.body, mail.html ?? undefined);
        if (!r.ok && /not set up/i.test(r.result)) r = await this.smtp.sendPlain("alerts", to, mail.subject, mail.body, mail.html ?? undefined);
        return r;
    }

    /* ------------------------------ events ------------------------------ */

    /**
     * Sends what the settings say for one event: received, resolved, closed or assigned. The reply has its own path (replyPlan) because
     * the support mailbox sends it. Never throws.
     */
    async fire(event: Exclude<TicketEvent, "reply">, ticketId: string, opts: { actorUserId?: string | null; actor?: string } = {}): Promise<{ sent: string[]; suppressed?: string }> {
        try {
            const ctx = await this.context(ticketId);
            if (!ctx) return { sent: [] };
            const { rule, source } = await this.ruleFor(ctx.orgId, event, ctx.clientId);
            if (!rule.enabled) {
                // An event nobody has configured stays quiet in the timeline, as it always was; one an administrator switched off says so.
                if (source === "default") return { sent: [] };
                const why = suppressedNote(event, "off", source);
                await this.note(ticketId, why);
                return { sent: [], suppressed: why };
            }
            const people = new Map<string, Person>();
            if (rule.toRequester && ctx.requester) people.set(ctx.requester.email, ctx.requester);
            if (event !== "group_assigned" && rule.toAssignee && ctx.assignee && !(opts.actorUserId && (await this.sameUser(opts.actorUserId, ctx.assignee.email)))) people.set(ctx.assignee.email, ctx.assignee);
            // "The assignee" of a team assignment is every member of the team, except the person who did it.
            if (event === "group_assigned" && rule.toAssignee && ctx.team) {
                for (const m of ctx.team.members) if (!(opts.actorUserId && m.userId === opts.actorUserId)) people.set(m.email, { email: m.email, name: m.name });
            }
            for (const a of rule.extraAddresses) if (!people.has(a)) people.set(a, { email: a, name: "" });
            await this.dropMailboxItself(ctx.orgId, people);
            if (people.size === 0) {
                const why = suppressedNote(event, "nobody", source);
                await this.note(ticketId, why);
                return { sent: [], suppressed: why };
            }
            const sent: string[] = [];
            for (const p of people.values()) {
                const mail = await this.templates.render(rule.templateKey, await this.values(ctx, p, { actor: opts.actor }), ctx.orgId);
                const r = await this.deliver(p.email, { ...mail, subject: withTicketTag(mail.subject, ctx.number) });
                if (r.ok) sent.push(p.email);
                else this.log.warn(`Ticket email ${event} to ${p.email} not sent: ${r.result}`);
                // A team can have many members: one line for all of them instead of one each.
                if (event !== "group_assigned") await this.note(ticketId, r.ok ? `${eventInfo(event).label} email sent to ${p.email}.` : `${eventInfo(event).label} email to ${p.email} could not be sent: ${r.result}`.slice(0, 400));
            }
            if (event === "group_assigned") await this.note(ticketId, `${eventInfo(event).label} email sent to ${sent.length} of ${people.size} people.`);
            return { sent };
        } catch (e) {
            this.log.warn(`Ticket email ${event} failed: ${(e as Error).message}`);
            return { sent: [] };
        }
    }

    private async sameUser(userId: string, email: string): Promise<boolean> {
        const u = await this.prisma.users.findUnique({ where: { id: userId }, select: { email: true } }).catch(() => null);
        return !!u && String(u.email).toLowerCase() === email.toLowerCase();
    }

    /** An acknowledgement to the support mailbox itself would be a mail loop. */
    private async dropMailboxItself(orgId: string, people: Map<string, Person>): Promise<void> {
        const box = await this.prisma.support_mailbox.findUnique({ where: { organization_id: orgId }, select: { mailbox_address: true } }).catch(() => null);
        if (box?.mailbox_address) people.delete(box.mailbox_address.trim().toLowerCase());
    }

    /**
     * What the settings say about the reply to the requester. The support mailbox asks before it sends, and sends itself (it knows the
     * transport). `sendToRequester` false means a setting kept the email back; `extra` are the other addresses to copy.
     */
    async replyPlan(orgId: string, ticketId: string): Promise<{ sendToRequester: boolean; enabled: boolean; extra: string[]; templateKey: string; source: string }> {
        const ctx = await this.context(ticketId);
        const { rule, source } = await this.ruleFor(orgId, "reply", ctx?.clientId ?? null);
        return { sendToRequester: rule.enabled && rule.toRequester, enabled: rule.enabled, extra: rule.enabled ? rule.extraAddresses : [], templateKey: rule.templateKey, source };
    }

    /** The reply email as the chosen template makes it. The ticket tag is put back in the subject if the template lost it. */
    async composeReply(orgId: string, ticketId: string, templateKey: string, opts: { message: string; actor: string; subject: string }): Promise<RenderedEmail> {
        const ctx = await this.context(ticketId);
        if (!ctx) throw new BadRequestException("There is no such ticket.");
        const values = await this.values(ctx, ctx.requester, { message: opts.message, actor: opts.actor });
        values.ticket_subject = opts.subject;
        const mail = await this.templates.render(templateKey, values, orgId);
        return { ...mail, subject: withTicketTag(mail.subject, ctx.number) };
    }

    /** Copies of a reply to the extra addresses of the rule. */
    async sendReplyCopies(orgId: string, ticketId: string, plan: { extra: string[]; templateKey: string }, opts: { message: string; actor: string; subject: string }): Promise<void> {
        for (const to of plan.extra) {
            try {
                const mail = await this.composeReply(orgId, ticketId, plan.templateKey, opts);
                const r = await this.deliver(to, mail);
                if (!r.ok) this.log.warn(`Reply copy to ${to} not sent: ${r.result}`);
            } catch (e) {
                this.log.warn(`Reply copy to ${to} failed: ${(e as Error).message}`);
            }
        }
    }

    /** Records on the ticket that a setting kept the reply back, and sends the copies the rule still asks for. Returns the sentence for the person who replied. */
    async replySuppressed(orgId: string, ticketId: string, plan: { enabled: boolean; extra: string[]; templateKey: string; source: string }, opts: { message: string; actor: string; subject: string }): Promise<string> {
        const why = suppressedNote("reply", plan.enabled ? "nobody" : "off", plan.source);
        await this.note(ticketId, why);
        if (plan.extra.length) await this.sendReplyCopies(orgId, ticketId, plan, opts);
        return why;
    }
}
