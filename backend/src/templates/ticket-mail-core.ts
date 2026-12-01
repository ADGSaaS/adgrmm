// Which ticket emails are sent, to whom, and with which template (Administration > Ticket emails). Pure: no database.
//
// Before this existed the system sent exactly one ticket email on its own: the reply to the requester when a technician ticks
// "notify the customer". That stays the default. The other events are off until an administrator turns them on, so an install
// that is upgraded sends the same emails as before.
import { BadRequestException } from "@nestjs/common";
import { looksLikeEmail } from "../common/text-util";
import { TICKET_EMAIL_KEYS } from "./email-template-registry";

export const TICKET_EVENTS = ["received", "reply", "resolved", "closed", "assigned", "group_assigned"] as const;
export type TicketEvent = (typeof TICKET_EVENTS)[number];

export type TicketEmailRule = {
    enabled: boolean;
    toRequester: boolean;
    toAssignee: boolean;
    /** Fixed extra addresses (a copy list), for instance a shared inbox. */
    extraAddresses: string[];
    templateKey: string;
};

export type TicketEventInfo = {
    event: TicketEvent;
    label: string;
    description: string;
    /** What the rule is when nothing has been saved: the behaviour from before the settings existed. */
    defaults: TicketEmailRule;
    /** Whether the assignee can be a recipient of this event. */
    assigneeAllowed: boolean;
    requesterAllowed: boolean;
};

const rule = (enabled: boolean, toRequester: boolean, toAssignee: boolean, templateKey: string): TicketEmailRule => ({ enabled, toRequester, toAssignee, extraAddresses: [], templateKey });

export const TICKET_EVENT_INFO: TicketEventInfo[] = [
    {
        event: "received",
        label: "Ticket received",
        description: "A ticket is opened by email or from the client portal. The acknowledgement tells the requester it arrived.",
        defaults: rule(false, true, false, "ticket_received"),
        assigneeAllowed: true,
        requesterAllowed: true,
    },
    {
        event: "reply",
        label: "Reply sent",
        description: "A technician replies with \"Notify the customer\" ticked. On means the tick is honoured, as it always was; off keeps every reply inside the ticket.",
        defaults: rule(true, true, false, "ticket_reply"),
        assigneeAllowed: false,
        requesterAllowed: true,
    },
    {
        event: "resolved",
        label: "Ticket resolved",
        description: "A ticket's status becomes Resolved.",
        defaults: rule(false, true, false, "ticket_resolved"),
        assigneeAllowed: true,
        requesterAllowed: true,
    },
    {
        event: "closed",
        label: "Ticket closed",
        description: "A ticket's status becomes Closed.",
        defaults: rule(false, true, false, "ticket_closed"),
        assigneeAllowed: true,
        requesterAllowed: true,
    },
    {
        event: "assigned",
        label: "Ticket assigned",
        description: "A ticket is assigned to a technician (not when someone assigns it to themselves).",
        defaults: rule(false, false, true, "ticket_assigned"),
        assigneeAllowed: true,
        requesterAllowed: false,
    },
    {
        event: "group_assigned",
        label: "Ticket assigned to a team",
        description: "A ticket is handed to a team (a user group). \"The assignee\" here means every member of that team. Off by default: the members still get a notice in the console unless Administration > Ticket emails says otherwise.",
        defaults: rule(false, false, true, "ticket_group_assigned"),
        assigneeAllowed: true,
        requesterAllowed: false,
    },
];

export const eventInfo = (event: string): TicketEventInfo => {
    const info = TICKET_EVENT_INFO.find((e) => e.event === event);
    if (!info) throw new BadRequestException("There is no such ticket event.");
    return info;
};

export const MAX_EXTRA = 10;

/** What may be saved for one event: addresses checked, a template that exists, and at least one recipient when it is on. */
export function checkRuleInput(event: string, input: Record<string, unknown>): TicketEmailRule {
    const info = eventInfo(event);
    const enabled = input.enabled === true;
    const toRequester = input.toRequester === true;
    const toAssignee = input.toAssignee === true;
    if (toRequester && !info.requesterAllowed) throw new BadRequestException(`The requester is not a recipient of "${info.label}".`);
    if (toAssignee && !info.assigneeAllowed) throw new BadRequestException(`The assignee is not a recipient of "${info.label}".`);
    const rawExtra = Array.isArray(input.extraAddresses) ? input.extraAddresses : typeof input.extraAddresses === "string" ? input.extraAddresses.split(/[,;\s]+/) : [];
    const extraAddresses = [...new Set(rawExtra.map((a) => String(a).trim().toLowerCase()).filter(Boolean))];
    if (extraAddresses.length > MAX_EXTRA) throw new BadRequestException(`Add at most ${MAX_EXTRA} extra addresses.`);
    for (const a of extraAddresses) if (!looksLikeEmail(a)) throw new BadRequestException(`"${a.slice(0, 80)}" is not an email address.`);
    const templateKey = String(input.templateKey ?? info.defaults.templateKey);
    if (!TICKET_EMAIL_KEYS.includes(templateKey)) throw new BadRequestException("Choose one of the ticket email templates.");
    if (enabled && !toRequester && !toAssignee && extraAddresses.length === 0) throw new BadRequestException("Choose who gets this email, or turn it off.");
    return { enabled, toRequester, toAssignee, extraAddresses, templateKey };
}

export type StoredRule = TicketEmailRule & { scope: string };

/** The rule that applies: the customer's own, else the one for everyone, else the built-in default. */
export function resolveRule(event: string, rows: StoredRule[], clientId: string | null): { rule: TicketEmailRule; source: "default" | "global" | "customer" } {
    const own = clientId ? rows.find((r) => r.scope === clientId) : undefined;
    if (own) return { rule: strip(own), source: "customer" };
    const all = rows.find((r) => r.scope === "all");
    if (all) return { rule: strip(all), source: "global" };
    return { rule: { ...eventInfo(event).defaults }, source: "default" };
}

const strip = (r: StoredRule): TicketEmailRule => ({ enabled: r.enabled, toRequester: r.toRequester, toAssignee: r.toAssignee, extraAddresses: [...r.extraAddresses], templateKey: r.templateKey });

/** The sentence that goes on the ticket when a setting kept an email from being sent. */
export function suppressedNote(event: string, why: "off" | "nobody", source: string): string {
    const label = eventInfo(event).label;
    return why === "off"
        ? `Email not sent: "${label}" is switched off in Administration > Ticket emails${source === "customer" ? " for this customer" : ""}.`
        : `Email not sent: "${label}" has no recipient with an email address.`;
}

/** The ticket tag the mailbox uses to match an answer to its ticket. A template that lost it gets it back, so replies still find the ticket. */
export const ticketTagOf = (n: number | string) => `[#${n}]`;
export function withTicketTag(subject: string, n: number | string): string {
    const tag = ticketTagOf(n);
    return subject.includes(tag) ? subject : `${subject} ${tag}`.slice(0, 300);
}
