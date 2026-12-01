// The system emails whose wording can be edited (Administration > Templates), with the variables each can use, the
// built-in wording, and the rules for rendering and checking an edited one. Pure: no database, so it can be tested alone.
import { BadRequestException } from "@nestjs/common";
import type { EmailPurpose } from "../smtp/smtp.repository";
import { sanitizeReport } from "./email-html";

export type TemplateVariable = { name: string; description: string; sample: string };

export type EmailTemplateDef = {
    key: string;
    label: string;
    /** When it is sent. */
    description: string;
    /** Which mailbox set up in Administration > Email sends it. */
    purpose: EmailPurpose;
    variables: TemplateVariable[];
    /** Variables the message cannot do without (a sign-in link, for instance). */
    required: string[];
    subject: string;
    body: string;
    /**
     * Where the template is listed in Administration > Templates. Optional so a template added by another feature still works:
     * without it the area is worked out from the key (see areaOf).
     */
    area?: EmailArea;
    /** Who receives it, in words (for the list and the inventory). */
    recipient?: string;
};

export type EmailArea = "tickets" | "billing" | "reports" | "alerts" | "accounts" | "system";
export const EMAIL_AREAS: { key: EmailArea; label: string }[] = [
    { key: "tickets", label: "Tickets" },
    { key: "billing", label: "Billing" },
    { key: "reports", label: "Reports" },
    { key: "alerts", label: "Alerts" },
    { key: "accounts", label: "Accounts" },
    { key: "system", label: "System" },
];

/** The area a template is listed under: the one it names, or a guess from its key and mailbox purpose. */
export function areaOf(def: EmailTemplateDef): EmailArea {
    if (def.area) return def.area;
    const k = def.key.toLowerCase();
    if (/^(ticket|visit|survey|chat|sla)/.test(k)) return "tickets";
    if (/(invoice|quote|billing|payment)/.test(k)) return "billing";
    if (/report/.test(k)) return "reports";
    if (/(portal|invite|reset|password|account|2fa|signup|welcome)/.test(k)) return "accounts";
    if (/(alert|monitor|expir)/.test(k) || def.purpose === "alerts") return "alerts";
    return "system";
}

export const SUBJECT_MAX = 200;
export const BODY_MAX = 5000;
/** An edited email written as HTML may be longer than plain text: markup takes room. */
export const HTML_BODY_MAX = 30000;
export type BodyFormat = "text" | "html";

const COMPANY = { name: "company", description: "Your company name (or \"Your IT provider\" when none is set)", sample: "Acme IT Services" };
const COMPANY_PREFIX = { name: "company_prefix", description: "Your company name followed by a colon and a space, or nothing when none is set", sample: "Acme IT Services: " };

/** The variables every ticket email has (the same set, so any of them can be chosen for any event in Administration > Ticket emails). */
export const TICKET_VARS: TemplateVariable[] = [
    { name: "name", description: "Who the email is for: the requester, or the technician for the assigned email", sample: "Jordan Lee" },
    COMPANY,
    COMPANY_PREFIX,
    { name: "ticket_number", description: "The ticket number", sample: "1042" },
    { name: "ticket_subject", description: "The ticket's subject", sample: "Printer offline in reception" },
    { name: "ticket_status", description: "The ticket's status", sample: "resolved" },
    { name: "ticket_priority", description: "The ticket's priority", sample: "high" },
    { name: "requester", description: "The person who asked for help (can be empty)", sample: "Jordan Lee" },
    { name: "customer", description: "The customer (can be empty)", sample: "Contoso Legal" },
    { name: "technician", description: "The technician the ticket is assigned to (can be empty)", sample: "Sam Rivera" },
    { name: "team", description: "The team (user group) the ticket is assigned to (can be empty)", sample: "Design Technology" },
    { name: "message", description: "The text of the technician's reply (only for the reply email)", sample: "We replaced the toner and the printer is back online." },
    { name: "actor", description: "Who wrote the reply or made the change", sample: "Sam Rivera" },
    { name: "ticket_link_line", description: "\"Open the ticket: \" and its address in the console, or nothing", sample: "Open the ticket: https://console.example.com/tickets/7f3a" },
    { name: "portal_link_line", description: "\"You can follow it here: \" and the ticket's address in the client portal, or nothing", sample: "You can follow it here: https://portal.example.com/tickets/7f3a" },
];

/** The keys of the ticket emails; Administration > Ticket emails offers these for every event. */
export const TICKET_EMAIL_KEYS = ["ticket_received", "ticket_reply", "ticket_resolved", "ticket_closed", "ticket_assigned", "ticket_group_assigned"];

export const EMAIL_TEMPLATES: EmailTemplateDef[] = [
    {
        key: "portal_invite",
        label: "Client portal invitation",
        description: "Sent to a customer's person when they are invited to the client portal, with a link to choose their password.",
        purpose: "invites",
        required: ["link"],
        variables: [
            { name: "name", description: "The person's name", sample: "Jordan Lee" },
            COMPANY,
            COMPANY_PREFIX,
            { name: "link", description: "The link to choose a password", sample: "https://portal.example.com/set-password?token=abc123" },
            { name: "portal_url", description: "The portal's address", sample: "https://portal.example.com" },
            { name: "valid_days", description: "How many days the link works", sample: "7" },
            { name: "features", description: "What the portal offers beyond tickets, such as \" and invoices\" (can be empty)", sample: " and invoices" },
        ],
        subject: "{{company_prefix}}You have been invited to the customer portal",
        body: [
            "Hello {{name}},",
            "",
            "{{company}} has set up a customer portal for you, where you can follow your support tickets{{features}}.",
            "",
            "Choose your password here (the link works for {{valid_days}} days):",
            "{{link}}",
            "",
            "Then sign in at {{portal_url}}",
        ].join("\n"),
    },
    {
        key: "portal_reset",
        label: "Client portal password reset",
        description: "Sent when someone asks to reset their client portal password.",
        purpose: "password_resets",
        required: ["link"],
        variables: [
            { name: "name", description: "The person's name", sample: "Jordan Lee" },
            COMPANY,
            COMPANY_PREFIX,
            { name: "link", description: "The link to choose a new password", sample: "https://portal.example.com/set-password?token=abc123" },
            { name: "valid_hours", description: "How many hours the link works", sample: "2" },
        ],
        subject: "{{company_prefix}}Reset your portal password",
        body: [
            "Hello {{name}},",
            "",
            "Someone asked to reset the password for your customer portal sign-in. Choose a new one here (the link works for {{valid_hours}} hours):",
            "{{link}}",
            "",
            "If this was not you, you can ignore this email; your password has not changed.",
        ].join("\n"),
    },
    {
        key: "alert",
        label: "Alert notification",
        description: "Sent to the people on an alert notification channel when an alert opens, is still open, or resolves.",
        purpose: "alerts",
        required: [],
        variables: [
            { name: "event", description: "Critical, Warning, Still open, Resolved or Test", sample: "Critical" },
            { name: "title", description: "What the alert is about", sample: "Disk C: is 96% full on FRONTDESK-PC" },
            { name: "customer", description: "The customer and site of the device (can be empty)", sample: "Contoso Legal / Main office" },
            { name: "customer_line", description: "\"Customer: \" and the customer and site, or nothing", sample: "Customer: Contoso Legal / Main office" },
            { name: "detail", description: "More about the alert (can be empty)", sample: "C: has 4.1 GB free of 237 GB." },
            { name: "device_line", description: "\"Open the device: \" and its address in the console, or nothing", sample: "Open the device: https://console.example.com/devices/7f3a" },
            { name: "alerts_line", description: "\"All alerts: \" and the alerts page address, or nothing", sample: "All alerts: https://console.example.com/alerts" },
        ],
        subject: "[{{event}}] {{title}}",
        body: ["{{title}}", "{{customer_line}}", "", "{{detail}}", "", "{{device_line}}", "{{alerts_line}}"].join("\n"),
    },
    {
        key: "invoice",
        label: "Invoice or quote",
        description: "Sent with the PDF attached when an invoice or a quote is emailed to a customer.",
        purpose: "reports",
        required: [],
        variables: [
            COMPANY_PREFIX,
            { name: "document", description: "invoice or quote", sample: "invoice" },
            { name: "document_title", description: "Invoice or Quote", sample: "Invoice" },
            { name: "number", description: "The document number", sample: "INV-1042" },
            { name: "total", description: "The total with its currency", sample: "$1,250.00" },
            { name: "due_line", description: "\"It is due on \" and the date (invoices only), or nothing", sample: "It is due on 2026-12-15." },
            { name: "link_line", description: "A line with the link to view (and pay) it online, or nothing", sample: "You can view it and pay online here: https://billing.example.com/pay/abc" },
        ],
        subject: "{{company_prefix}}{{document_title}} {{number}}",
        body: ["Hello,", "", "Your {{document}} {{number}} for {{total}} is attached.", "{{due_line}}", "", "{{link_line}}"].join("\n"),
    },
    {
        key: "visit_tech",
        label: "Visit booked (technician)",
        description: "Sent to each technician when a visit is booked or changed, with a calendar file attached.",
        purpose: "tickets",
        required: [],
        variables: [
            { name: "name", description: "The technician's name", sample: "Sam Rivera" },
            { name: "what", description: "booked, changed or cancelled", sample: "booked" },
            { name: "ticket", description: "The ticket number and subject", sample: "#1042 Printer offline" },
            { name: "customer", description: "The customer's name (can be empty)", sample: "Contoso Legal" },
            { name: "when", description: "Date, time and time zone of the visit", sample: "Tue 17 Nov 2026, 09:00 to 10:30 (Europe/London)" },
            { name: "location_line", description: "\"Where: \" and the place, or nothing", sample: "Where: 12 High Street, front desk" },
            { name: "notes_line", description: "\"Notes: \" and the notes, or nothing", sample: "Notes: Bring a spare toner." },
            { name: "link", description: "The address of the ticket in the console", sample: "https://console.example.com/tickets/42" },
        ],
        subject: "Visit {{what}}: {{ticket}} on {{when}}",
        body: ["Hello {{name}},", "", "A visit has been {{what}} for ticket {{ticket}}.", "Customer: {{customer}}", "When: {{when}}", "{{location_line}}", "{{notes_line}}", "", "Open the ticket: {{link}}", "A calendar file is attached."].join("\n"),
    },
    {
        key: "visit_customer",
        label: "Visit booked (customer)",
        description: "Optionally sent to the customer's contact when a visit is booked, moved or cancelled.",
        purpose: "tickets",
        required: [],
        variables: [
            { name: "name", description: "The contact's name", sample: "Jordan Lee" },
            COMPANY,
            { name: "what", description: "booked, rescheduled or cancelled", sample: "booked" },
            { name: "ticket", description: "The ticket number and subject", sample: "#1042 Printer offline" },
            { name: "when", description: "Date, time and time zone of the visit", sample: "Tue 17 Nov 2026, 09:00 to 10:30 (Europe/London)" },
            { name: "technicians", description: "Who is coming", sample: "Sam Rivera" },
            { name: "location_line", description: "\"Where: \" and the place, or nothing", sample: "Where: 12 High Street, front desk" },
        ],
        subject: "Your visit has been {{what}}: {{ticket}}",
        body: ["Hello {{name}},", "", "{{company}} has {{what}} a visit for your ticket {{ticket}}.", "When: {{when}}", "Who: {{technicians}}", "{{location_line}}", "", "Reply to this email if the time does not suit you."].join("\n"),
    },
    {
        key: "survey_request",
        label: "Satisfaction survey",
        description: "Sent to the person who asked for help, after their ticket is resolved or closed, with a link to rate the service.",
        purpose: "tickets",
        required: ["link"],
        variables: [
            { name: "name", description: "The person's name", sample: "Jordan Lee" },
            COMPANY,
            COMPANY_PREFIX,
            { name: "ticket_number", description: "The ticket number", sample: "1042" },
            { name: "ticket_subject", description: "The ticket's subject", sample: "Printer offline in reception" },
            { name: "technician", description: "Who looked after the ticket (can be empty)", sample: "Sam Rivera" },
            { name: "link", description: "The link to the one-question survey", sample: "https://console.example.com/survey?t=abc123" },
            { name: "rating_links", description: "One link per rating: a click opens the survey with that rating chosen, and one more click sends it", sample: "5 - Very happy: https://console.example.com/survey?t=abc123&r=5\n1 - Very unhappy: https://console.example.com/survey?t=abc123&r=1" },
            { name: "valid_days", description: "How many days the link works", sample: "30" },
        ],
        subject: "{{company_prefix}}How did we do? Ticket #{{ticket_number}}",
        body: [
            "Hello {{name}},",
            "",
            "Your ticket #{{ticket_number}} (\"{{ticket_subject}}\") has been resolved. We would like to know how it went. Choose a rating:",
            "",
            "{{rating_links}}",
            "",
            "Or open the survey: {{link}}",
            "The link works for {{valid_days}} days, and once.",
        ].join("\n"),
    },
    {
        key: "survey_low_score",
        label: "Low survey score",
        description: "Sent to the people chosen in Administration > Surveys when a customer gives a low score.",
        purpose: "alerts",
        required: [],
        variables: [
            { name: "score", description: "The score given, out of 5", sample: "1" },
            { name: "customer", description: "The customer (can be empty)", sample: "Contoso Legal" },
            { name: "customer_line", description: "\"Customer: \" and the customer, or nothing", sample: "Customer: Contoso Legal" },
            { name: "requester", description: "Who answered", sample: "Jordan Lee" },
            { name: "ticket_number", description: "The ticket number", sample: "1042" },
            { name: "ticket_subject", description: "The ticket's subject", sample: "Printer offline in reception" },
            { name: "technician", description: "Who looked after the ticket (can be empty)", sample: "Sam Rivera" },
            { name: "comment", description: "What they wrote (can be empty)", sample: "Took three visits to fix." },
            { name: "link_line", description: "\"Open the ticket: \" and its address in the console, or nothing", sample: "Open the ticket: https://console.example.com/tickets/7f3a" },
        ],
        subject: "[Low score {{score}}/5] Ticket #{{ticket_number}}: {{ticket_subject}}",
        body: ["{{requester}} rated ticket #{{ticket_number}} {{score}} out of 5.", "{{customer_line}}", "Technician: {{technician}}", "", "{{comment}}", "", "{{link_line}}"].join("\n"),
    },
    // ---- ticket emails, chosen per event in Administration > Ticket emails. They share one set of variables, so any can be picked for any event. ----
    {
        key: "ticket_received",
        label: "Ticket received (acknowledgement)",
        description: "Sent to the person who asked for help as soon as their ticket is opened, when the Ticket received email is switched on in Administration > Ticket emails (off unless you turn it on).",
        purpose: "tickets",
        area: "tickets",
        recipient: "The requester",
        required: [],
        variables: TICKET_VARS,
        subject: "{{company_prefix}}We received your request [#{{ticket_number}}]",
        body: [
            "Hello {{name}},",
            "",
            "Thank you for contacting {{company}}. We have opened ticket #{{ticket_number}} for you: {{ticket_subject}}",
            "",
            "A member of our team will be in touch. Reply to this email if you want to add anything.",
            "{{portal_link_line}}",
        ].join("\n"),
    },
    {
        key: "ticket_reply",
        label: "Reply to the requester",
        description: "Sent to the person who asked for help when a technician replies with Notify the customer ticked. The ticket tag in the subject is added back if it is removed, so that answers find their ticket.",
        purpose: "tickets",
        area: "tickets",
        recipient: "The requester",
        required: [],
        variables: TICKET_VARS,
        subject: "Re: {{ticket_subject}} [#{{ticket_number}}]",
        body: ["{{message}}", "", "{{actor}}"].join("\n"),
    },
    {
        key: "ticket_resolved",
        label: "Ticket resolved",
        description: "Sent to the person who asked for help when their ticket is marked resolved, when the Ticket resolved email is switched on in Administration > Ticket emails (off unless you turn it on).",
        purpose: "tickets",
        area: "tickets",
        recipient: "The requester",
        required: [],
        variables: TICKET_VARS,
        subject: "{{company_prefix}}Resolved: {{ticket_subject}} [#{{ticket_number}}]",
        body: [
            "Hello {{name}},",
            "",
            "Your ticket #{{ticket_number}} (\"{{ticket_subject}}\") has been marked as resolved.",
            "",
            "If the problem is not fixed, reply to this email and we will pick it up again.",
            "{{portal_link_line}}",
        ].join("\n"),
    },
    {
        key: "ticket_closed",
        label: "Ticket closed",
        description: "Sent to the person who asked for help when their ticket is closed, when the Ticket closed email is switched on in Administration > Ticket emails (off unless you turn it on).",
        purpose: "tickets",
        area: "tickets",
        recipient: "The requester",
        required: [],
        variables: TICKET_VARS,
        subject: "{{company_prefix}}Closed: {{ticket_subject}} [#{{ticket_number}}]",
        body: [
            "Hello {{name}},",
            "",
            "Your ticket #{{ticket_number}} (\"{{ticket_subject}}\") has been closed.",
            "",
            "If you need more help with this, reply to this email and we will reopen it.",
            "{{portal_link_line}}",
        ].join("\n"),
    },
    {
        key: "ticket_assigned",
        label: "Ticket assigned (technician)",
        description: "Sent to a technician when a ticket is assigned to them, when the Ticket assigned email is switched on in Administration > Ticket emails (off unless you turn it on).",
        purpose: "tickets",
        area: "tickets",
        recipient: "The technician the ticket is assigned to",
        required: [],
        variables: TICKET_VARS,
        subject: "Ticket #{{ticket_number}} assigned to you: {{ticket_subject}}",
        body: [
            "Hello {{name}},",
            "",
            "Ticket #{{ticket_number}} is now assigned to you: {{ticket_subject}}",
            "Customer: {{customer}}",
            "Asked by: {{requester}}",
            "Priority: {{ticket_priority}}",
            "",
            "{{ticket_link_line}}",
        ].join("\n"),
    },
    {
        key: "ticket_group_assigned",
        label: "Ticket assigned to a team (its members)",
        description: "Sent to every member of a team (user group) when a ticket is handed to it, when the Ticket assigned to a team email is switched on in Administration > Ticket emails (off unless you choose Email all members).",
        purpose: "tickets",
        area: "tickets",
        recipient: "Each member of the team the ticket is handed to",
        required: [],
        variables: TICKET_VARS,
        subject: "Ticket #{{ticket_number}} is waiting for {{team}}: {{ticket_subject}}",
        body: [
            "Hello {{name}},",
            "",
            "Ticket #{{ticket_number}} was assigned to your team, {{team}}: {{ticket_subject}}",
            "Customer: {{customer}}",
            "Asked by: {{requester}}",
            "Priority: {{ticket_priority}}",
            "",
            "Nobody has picked it up yet. Open it and choose Assign to me to take it.",
            "{{ticket_link_line}}",
        ].join("\n"),
    },
    {
        key: "chat_transcript",
        label: "Chat transcript",
        description: "Sent to the person at a computer when a chat with support ends, with a copy of what was said.",
        purpose: "tickets",
        area: "tickets",
        recipient: "The person who chatted",
        required: [],
        variables: [
            { name: "device_about", description: "\" about \" and the computer's name, or nothing", sample: " about FRONTDESK-PC" },
            { name: "device", description: "The computer's name", sample: "FRONTDESK-PC" },
            { name: "transcript", description: "The whole chat, as text", sample: "Chat transcript\nComputer: FRONTDESK-PC (Contoso Legal)\nStarted: 2026-11-17 09:02 UTC\n\n[2026-11-17 09:02 UTC] Jordan Lee: My printer is offline." },
        ],
        subject: "Your chat with support{{device_about}}: transcript",
        body: "{{transcript}}",
    },
    {
        key: "sla_escalation",
        label: "SLA warning or breach",
        description: "Sent to the people chosen in the SLA policy's escalation rules when a ticket is close to, or past, its response or resolution limit.",
        purpose: "alerts",
        area: "tickets",
        recipient: "Staff chosen in the SLA policy",
        required: [],
        variables: [
            { name: "kind", description: "warning or breach", sample: "breach" },
            { name: "title", description: "One line about what happened", sample: "SLA breached: ticket #1042, first response time is up" },
            { name: "detail", description: "The ticket, policy and priority", sample: "Printer offline (policy Standard, priority high)" },
            { name: "ticket_number", description: "The ticket number", sample: "1042" },
            { name: "ticket_subject", description: "The ticket's subject", sample: "Printer offline in reception" },
            { name: "link_line", description: "The address of the ticket in the console, or nothing", sample: "https://console.example.com/tickets/7f3a" },
        ],
        subject: "{{title}}",
        body: ["{{title}}", "", "{{detail}}", "", "{{link_line}}", "", "Sent by the SLA rules in ADG RMM."].join("\n"),
    },
    {
        key: "report_delivery",
        label: "Scheduled report",
        description: "Sent with the report attached when a scheduled report (or Send now) goes to a customer or to staff.",
        purpose: "reports",
        area: "reports",
        recipient: "The recipients of the report schedule",
        required: [],
        variables: [
            { name: "subject_line", description: "The report's own subject line, for example the report name and period", sample: "Monthly health report, 2026-10-01 to 2026-10-31" },
            { name: "summary", description: "The report's summary and the note about the attached file", sample: "Your health report for 2026-10-01 to 2026-10-31 is attached." },
        ],
        subject: "{{subject_line}}",
        body: "{{summary}}",
    },
    {
        key: "expiry_notice",
        label: "Expiring items",
        description: "Sent to the people on the email notification channels when certificates, licences or domains in the asset records are about to expire (at 30, 7 and 1 days).",
        purpose: "alerts",
        area: "alerts",
        recipient: "Email notification channels",
        required: [],
        variables: [
            { name: "count", description: "How many items", sample: "2" },
            { name: "items", description: "\"item\" or \"items\"", sample: "items" },
            { name: "lines", description: "One line per item", sample: "Contoso Legal: wildcard certificate (certificate) expires in 7 days, on 2026-12-07\nContoso Legal: contoso.example (domain) expires in 29 days, on 2026-12-29" },
        ],
        subject: "{{count}} {{items}} expiring soon",
        body: "{{lines}}",
    },
    {
        key: "system_upgrade_result",
        label: "Server upgrade result",
        description: "Sent to the people on the email notification channels (or, with none, the Owners) when an upgrade of ADG RMM finishes or fails, whether a person started it or the automatic upgrade did.",
        purpose: "alerts",
        area: "system",
        recipient: "Email notification channels, or the Owners",
        required: [],
        variables: [
            { name: "outcome", description: "succeeded or failed", sample: "succeeded" },
            { name: "from_version", description: "The version before the upgrade", sample: "0.3.0" },
            { name: "to_version", description: "The version that was asked for", sample: "0.3.1" },
            { name: "how", description: "Who started it: a person's address, or \"the automatic upgrade\"", sample: "the automatic upgrade" },
            { name: "details", description: "What happened, including whether the server went back to the old version", sample: "ADG RMM is now 0.3.1." },
        ],
        subject: "ADG RMM upgrade {{outcome}}: {{from_version}} to {{to_version}}",
        body: "The upgrade from {{from_version}} to {{to_version}} {{outcome}}.\nStarted by {{how}}.\n\n{{details}}",
    },
    {
        key: "web_monitor",
        label: "Certificate, domain or DNS monitor",
        description: "Sent to the people on the email notification channels when a web monitor finds a problem or recovers.",
        purpose: "alerts",
        area: "alerts",
        recipient: "Email notification channels",
        required: [],
        variables: [
            { name: "label", description: "Problem, Warning, Could not be checked or Recovered", sample: "Problem" },
            { name: "kind_lower", description: "certificate, domain or dns", sample: "certificate" },
            { name: "name", description: "The monitor's name", sample: "contoso.example certificate" },
            { name: "customer_suffix", description: "The customer in brackets, or nothing", sample: " (Contoso Legal)" },
            { name: "summary", description: "What was checked, the customer, the detail and the link", sample: "Certificate of contoso.example:443\nCustomer: Contoso Legal\nThe certificate expires in 5 days.\nOpen it: https://console.example.com/monitoring/web" },
        ],
        subject: "{{label}}: {{kind_lower}} monitor {{name}}{{customer_suffix}}",
        body: "{{summary}}",
    },
    {
        key: "backup_notice",
        label: "Backup result",
        description: "Sent to the address set in the server's environment (SMTP_TO) when a backup or restore test finishes, if email is chosen for the backup notices.",
        purpose: "alerts",
        area: "system",
        recipient: "The operator address set on the server",
        required: [],
        variables: [
            { name: "subject_line", description: "The notice's own subject line", sample: "Backup completed: nightly" },
            { name: "message", description: "What happened", sample: "The nightly backup finished in 4 minutes and used 1.2 GB." },
        ],
        subject: "{{subject_line}}",
        body: "{{message}}",
    },
    {
        key: "ticket.escalated",
        label: "Ticket escalated (new assignee)",
        description: "Sent to the technician a ticket is handed to when it is escalated to a higher level (Administration > Service desk > Escalation).",
        purpose: "tickets",
        area: "tickets",
        recipient: "The technician the ticket is handed to",
        required: [],
        variables: [
            { name: "name", description: "The new assignee's name", sample: "Sam Rivera" },
            { name: "ticket_number", description: "The ticket number", sample: "1042" },
            { name: "ticket_subject", description: "The ticket's subject", sample: "Printer offline in reception" },
            { name: "customer", description: "The customer (can be empty)", sample: "Contoso Legal" },
            { name: "from_level", description: "The level it was at", sample: "L1" },
            { name: "to_level", description: "The level it is at now", sample: "L2" },
            { name: "actor", description: "Who escalated it", sample: "Alex Kim" },
            { name: "priority", description: "The priority after the escalation", sample: "high" },
            { name: "reason_line", description: "\"Reason: \" and the reason given, or nothing", sample: "Reason: Needs a server admin." },
            { name: "link", description: "The address of the ticket in the console", sample: "https://console.example.com/tickets/7f3a" },
        ],
        subject: "Escalated to {{to_level}}: ticket #{{ticket_number}} {{ticket_subject}}",
        body: ["Hello {{name}},", "", "{{actor}} escalated ticket #{{ticket_number}} (\"{{ticket_subject}}\") from {{from_level}} to {{to_level}}, and it is now assigned to you.", "Customer: {{customer}}", "Priority: {{priority}}", "{{reason_line}}", "", "Open the ticket: {{link}}"].join("\n"),
    },
];

/** Who gets each email, for the ones written before templates named their recipients. */
const RECIPIENTS: Record<string, string> = {
    portal_invite: "The customer's person being invited",
    portal_reset: "The customer's person who asked for the reset",
    alert: "Email notification channels",
    invoice: "The customer (billing contact)",
    visit_tech: "Each technician on the visit",
    visit_customer: "The customer's contact",
    survey_request: "The requester",
    survey_low_score: "Staff chosen in Administration > Surveys",
};
export const recipientOf = (def: EmailTemplateDef): string => def.recipient ?? RECIPIENTS[def.key] ?? "";

export function templateDef(key: string): EmailTemplateDef {
    const def = EMAIL_TEMPLATES.find((t) => t.key === key);
    if (!def) throw new BadRequestException("There is no such email template.");
    return def;
}

const VAR = /\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}/gi;

/** The variable names used in a text. */
export function variablesIn(text: string): string[] {
    return [...new Set([...text.matchAll(VAR)].map((m) => m[1].toLowerCase()))];
}

/**
 * Fills in the variables, once, so a value that itself contains {{braces}} is never filled in again. A line that
 * ended up empty because of an empty variable does not leave a gap: runs of blank lines become one, and the ends are trimmed.
 */
export function renderText(text: string, values: Record<string, string>): string {
    const out = text.replace(VAR, (_m, name: string) => String(values[name.toLowerCase()] ?? ""));
    return out
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((l) => l.replace(/[ \t]+$/g, ""))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/** A subject is one line: a value with a line break in it (a hostile name) cannot add headers. */
export function renderSubject(text: string, values: Record<string, string>): string {
    return renderText(text, values).replace(/\s*\n+\s*/g, " ").slice(0, 300);
}

/** The values for the preview and the test email. */
export function sampleValues(def: EmailTemplateDef): Record<string, string> {
    return Object.fromEntries(def.variables.map((v) => [v.name, v.sample]));
}

/** What may be saved as the wording of a template: a subject and a body that use only its variables and keep the ones it needs. */
export function checkWording(def: EmailTemplateDef, subjectIn: unknown, bodyIn: unknown): { subject: string; body: string } {
    const { subject, body } = checkWordingAs(def, subjectIn, bodyIn, "text");
    return { subject, body };
}

/** The variables a text uses that the template does not have, in the order they appear. */
export function unknownVariables(def: EmailTemplateDef, ...texts: string[]): string[] {
    const known = new Set(def.variables.map((v) => v.name));
    return [...new Set(texts.flatMap((t) => variablesIn(t)))].filter((n) => !known.has(n));
}

/**
 * The same check for either format. A body written as HTML is cleaned (see email-html.ts) before it is checked and kept, so what is
 * stored is what will be sent; `sanitised` says whether anything had to be taken out.
 */
export function checkWordingAs(def: EmailTemplateDef, subjectIn: unknown, bodyIn: unknown, format: BodyFormat): { subject: string; body: string; format: BodyFormat; sanitised: boolean } {
    const subject = String(subjectIn ?? "").replace(/\s+/g, " ").trim();
    let body = String(bodyIn ?? "").replace(/\r\n?/g, "\n").trim();
    const max = format === "html" ? HTML_BODY_MAX : BODY_MAX;
    if (!subject) throw new BadRequestException("Give the email a subject.");
    if (!body) throw new BadRequestException("Write the email's text.");
    if (subject.length > SUBJECT_MAX) throw new BadRequestException(`The subject is too long (${SUBJECT_MAX} characters at most).`);
    if (body.length > max) throw new BadRequestException(`The text is too long (${max} characters at most).`);
    let sanitised = false;
    if (format === "html") {
        const r = sanitizeReport(body);
        body = r.html.trim();
        sanitised = r.changed;
        if (!body) throw new BadRequestException("Write the email's text.");
    }
    const unknown = unknownVariables(def, subject, body);
    if (unknown.length) {
        throw new BadRequestException(`${unknown.map((n) => `{{${n}}}`).join(", ")} ${unknown.length === 1 ? "is not a variable" : "are not variables"} this email can use. You can use: ${def.variables.map((v) => `{{${v.name}}}`).join(", ")}.`);
    }
    const used = new Set([...variablesIn(subject), ...variablesIn(body)]);
    const missing = def.required.filter((n) => !used.has(n));
    if (missing.length) throw new BadRequestException(`The text must include ${missing.map((n) => `{{${n}}}`).join(", ")}, or the person cannot use the email.`);
    return { subject, body, format, sanitised };
}
