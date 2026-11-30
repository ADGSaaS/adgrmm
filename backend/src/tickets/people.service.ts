// The People of a customer: its contact list (customer_contacts) plus the requesters its tickets already have, with how many
// tickets each person asked for. Adding, changing and removing a person works on the contact list; a requester that only
// came in by email or the portal is listed too, and one click adds them to the contact list.
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { isCanonicalUuid } from "../common/agent-lookup.util";
import { looksLikeEmail } from "../common/text-util";
import { CONTACT_ROLES } from "../customers/customer-profile";
import { ClientAccessService } from "../reports/client-access.service";
import { PrismaService } from "../storage/prisma.service";
import { likePattern } from "./ticket-search";

export const MAX_PEOPLE = 50;
const oneLine = (v: unknown) => String(v ?? "").replace(/\s+/g, " ").trim();

export type Person = {
    /** The contact list entry, or null for a requester who is only known from tickets. */
    id: string | null;
    source: "contact" | "ticket";
    name: string;
    email: string | null;
    phone: string | null;
    mobile: string | null;
    jobTitle: string | null;
    role: string;
    isPrimary: boolean;
    notes: string | null;
    ticketCount: number;
    openTicketCount: number;
    lastTicketAt: string | null;
};

export type PersonInput = { name: string; email: string | null; phone: string | null; mobile: string | null; jobTitle: string | null; role: string; isPrimary: boolean; notes: string | null };

/** What was typed for a person, cleaned, or the first thing that is wrong with it. Only what is sent is returned when partial. */
export function cleanPerson(body: any, partial: boolean): Partial<PersonInput> {
    const out: Partial<PersonInput> = {};
    const has = (k: string) => body && body[k] !== undefined;
    if (!partial || has("name")) {
        const name = oneLine(body?.name);
        if (!name) throw new BadRequestException("Give the person a name.");
        if (name.length > 120) throw new BadRequestException("The name is too long (120 characters at most).");
        out.name = name;
    }
    if (!partial || has("email")) {
        const email = oneLine(body?.email).toLowerCase();
        if (email && (!looksLikeEmail(email) || email.length > 200)) throw new BadRequestException("That email address does not look right.");
        out.email = email || null;
    }
    for (const [key, max, label] of [["phone", 40, "phone number"], ["mobile", 40, "mobile number"], ["jobTitle", 120, "job title"]] as const) {
        if (!partial || has(key)) {
            const v = oneLine(body?.[key]);
            if (v.length > max) throw new BadRequestException(`The ${label} is too long (${max} characters at most).`);
            out[key] = v || null;
        }
    }
    if (!partial || has("role")) {
        const role = oneLine(body?.role) || "other";
        if (!(CONTACT_ROLES as readonly string[]).includes(role)) throw new BadRequestException("That role is not one we know.");
        out.role = role;
    }
    if (!partial || has("isPrimary")) out.isPrimary = body?.isPrimary === true;
    if (!partial || has("notes")) {
        const notes = String(body?.notes ?? "").trim();
        if (notes.length > 1000) throw new BadRequestException("The notes are too long (1000 characters at most).");
        out.notes = notes || null;
    }
    return out;
}

const orgOf = (req: any): string | null => {
    const u = req?.user ?? null;
    return u?.organizationId ?? u?.organization_id ?? u?.orgId ?? null;
};

@Injectable()
export class PeopleService {
    constructor(private readonly prisma: PrismaService, private readonly access: ClientAccessService) { }

    /** The customer (by id or by name) in this organization, for a person limited to some customers only one of theirs. */
    private async client(param: string, req: any): Promise<{ id: string; name: string }> {
        const orgId = orgOf(req);
        const byId = isCanonicalUuid(param);
        const c = await this.prisma.clients.findFirst({
            where: { ...(byId ? { id: param } : { name: { equals: param, mode: "insensitive" as const } }), ...(orgId ? { organization_id: orgId } : {}) },
            select: { id: true, name: true },
        });
        if (!c) throw new NotFoundException("Customer not found");
        const visible = await this.access.visibleClientsFor(req?.user?.id ? String(req.user.id) : null);
        if (visible && !visible.includes(c.id)) throw new NotFoundException("Customer not found");
        return c;
    }

    /** Everyone who asked for something, or can: the contact list first (main contact on top), then requesters only tickets know. */
    async list(clientParam: string, q: unknown, req: any): Promise<{ clientId: string; clientName: string; items: Person[] }> {
        const c = await this.client(clientParam, req);
        const term = oneLine(q).slice(0, 100);
        const pattern = term ? likePattern(term) : null;

        const contacts = await this.prisma.$queryRaw<{ id: string; name: string; email: string | null; phone: string | null; mobile: string | null; job_title: string | null; role: string; is_primary: boolean; notes: string | null; tickets: number; open: number; last_at: Date | null }[]>`
            SELECT cc.id::text AS id, cc.name, cc.email, cc.phone, cc.mobile, cc.job_title, cc.role, cc.is_primary, cc.notes,
                   COALESCE(s.tickets, 0) AS tickets, COALESCE(s.open, 0) AS open, s.last_at
              FROM customer_contacts cc
              LEFT JOIN LATERAL (
                SELECT count(*)::int AS tickets,
                       count(*) FILTER (WHERE t.status::text NOT IN ('resolved', 'closed'))::int AS open,
                       max(t.created_at) AS last_at
                  FROM tickets t
                  LEFT JOIN contacts rc ON rc.id = t.requester_contact_id
                  LEFT JOIN portal_accounts pa ON pa.id = t.portal_account_id
                 WHERE t.client_id = cc.client_id
                   AND (t.requester_customer_contact_id = cc.id
                        OR (cc.email IS NOT NULL AND (lower(rc.email::text) = lower(cc.email) OR lower(pa.email::text) = lower(cc.email))))
              ) s ON true
             WHERE cc.client_id = ${c.id}::uuid
               ${pattern ? Prisma.sql`AND (cc.name ILIKE ${pattern} ESCAPE '\\' OR cc.email ILIKE ${pattern} ESCAPE '\\' OR cc.phone ILIKE ${pattern} ESCAPE '\\' OR cc.mobile ILIKE ${pattern} ESCAPE '\\' OR cc.job_title ILIKE ${pattern} ESCAPE '\\')` : Prisma.empty}
             ORDER BY cc.is_primary DESC, lower(cc.name) ASC`;

        const known = await this.prisma.$queryRaw<{ email: string; name: string | null; tickets: number; open: number; last_at: Date | null }[]>`
            SELECT lower(COALESCE(pa.email::text, rc.email::text)) AS email,
                   max(COALESCE(pa.name, rc.name)) AS name,
                   count(*)::int AS tickets,
                   count(*) FILTER (WHERE t.status::text NOT IN ('resolved', 'closed'))::int AS open,
                   max(t.created_at) AS last_at
              FROM tickets t
              LEFT JOIN contacts rc ON rc.id = t.requester_contact_id
              LEFT JOIN portal_accounts pa ON pa.id = t.portal_account_id
             WHERE t.client_id = ${c.id}::uuid
               AND t.requester_customer_contact_id IS NULL
               AND COALESCE(pa.email::text, rc.email::text) IS NOT NULL
               AND NOT EXISTS (SELECT 1 FROM customer_contacts cc WHERE cc.client_id = t.client_id AND lower(cc.email) = lower(COALESCE(pa.email::text, rc.email::text)))
               ${pattern ? Prisma.sql`AND (COALESCE(pa.name, rc.name) ILIKE ${pattern} ESCAPE '\\' OR COALESCE(pa.email::text, rc.email::text) ILIKE ${pattern} ESCAPE '\\')` : Prisma.empty}
             GROUP BY 1
             ORDER BY max(t.created_at) DESC
             LIMIT 200`;

        const items: Person[] = [
            ...contacts.map((r): Person => ({ id: r.id, source: "contact", name: r.name, email: r.email, phone: r.phone, mobile: r.mobile, jobTitle: r.job_title, role: r.role, isPrimary: r.is_primary, notes: r.notes, ticketCount: r.tickets, openTicketCount: r.open, lastTicketAt: r.last_at ? r.last_at.toISOString() : null })),
            ...known.map((r): Person => ({ id: null, source: "ticket", name: r.name || r.email, email: r.email, phone: null, mobile: null, jobTitle: null, role: "other", isPrimary: false, notes: null, ticketCount: r.tickets, openTicketCount: r.open, lastTicketAt: r.last_at ? r.last_at.toISOString() : null })),
        ];
        return { clientId: c.id, clientName: c.name, items };
    }

    private async assertEmailFree(clientId: string, email: string | null, exceptId?: string) {
        if (!email) return;
        const dup = await this.prisma.customer_contacts.findFirst({ where: { client_id: clientId, email: { equals: email, mode: "insensitive" }, ...(exceptId ? { id: { not: exceptId } } : {}) }, select: { name: true } });
        if (dup) throw new ConflictException(`${dup.name} already has that email address at this customer.`);
    }

    async create(clientParam: string, body: any, req: any): Promise<Person> {
        const c = await this.client(clientParam, req);
        const p = cleanPerson(body, false) as PersonInput;
        await this.assertEmailFree(c.id, p.email);
        if ((await this.prisma.customer_contacts.count({ where: { client_id: c.id } })) >= MAX_PEOPLE) throw new BadRequestException(`A customer can have ${MAX_PEOPLE} people on its list at most.`);
        const made = await this.prisma.$transaction(async (tx) => {
            const first = (await tx.customer_contacts.count({ where: { client_id: c.id } })) === 0;
            const primary = p.isPrimary || first;
            if (primary) await tx.customer_contacts.updateMany({ where: { client_id: c.id, is_primary: true }, data: { is_primary: false } });
            return tx.customer_contacts.create({ data: { client_id: c.id, name: p.name, email: p.email, phone: p.phone, mobile: p.mobile, job_title: p.jobTitle, role: p.role, is_primary: primary, notes: p.notes } });
        });
        return this.one(c.id, made.id, req);
    }

    async update(clientParam: string, personId: string, body: any, req: any): Promise<Person> {
        const c = await this.client(clientParam, req);
        if (!isCanonicalUuid(personId)) throw new NotFoundException("Person not found");
        const row = await this.prisma.customer_contacts.findFirst({ where: { id: personId, client_id: c.id } });
        if (!row) throw new NotFoundException("Person not found");
        const p = cleanPerson(body, true);
        if (p.email !== undefined) await this.assertEmailFree(c.id, p.email, row.id);
        await this.prisma.$transaction(async (tx) => {
            if (p.isPrimary === true) await tx.customer_contacts.updateMany({ where: { client_id: c.id, is_primary: true, id: { not: row.id } }, data: { is_primary: false } });
            await tx.customer_contacts.update({
                where: { id: row.id },
                data: {
                    ...(p.name !== undefined ? { name: p.name } : {}),
                    ...(p.email !== undefined ? { email: p.email } : {}),
                    ...(p.phone !== undefined ? { phone: p.phone } : {}),
                    ...(p.mobile !== undefined ? { mobile: p.mobile } : {}),
                    ...(p.jobTitle !== undefined ? { job_title: p.jobTitle } : {}),
                    ...(p.role !== undefined ? { role: p.role } : {}),
                    ...(p.isPrimary !== undefined ? { is_primary: p.isPrimary } : {}),
                    ...(p.notes !== undefined ? { notes: p.notes } : {}),
                    updated_at: new Date(),
                },
            });
        });
        return this.one(c.id, row.id, req);
    }

    /** Takes a person off the list. Their tickets stay, and show the name they were asked under. */
    async remove(clientParam: string, personId: string, req: any): Promise<{ ok: true; ticketCount: number }> {
        const c = await this.client(clientParam, req);
        if (!isCanonicalUuid(personId)) throw new NotFoundException("Person not found");
        const row = await this.prisma.customer_contacts.findFirst({ where: { id: personId, client_id: c.id }, select: { id: true } });
        if (!row) throw new NotFoundException("Person not found");
        const ticketCount = await this.prisma.tickets.count({ where: { requester_customer_contact_id: row.id } });
        await this.prisma.customer_contacts.delete({ where: { id: row.id } });
        return { ok: true, ticketCount };
    }

    private async one(clientId: string, personId: string, req: any): Promise<Person> {
        const all = await this.list(clientId, "", req);
        const found = all.items.find((p) => p.id === personId);
        if (!found) throw new NotFoundException("Person not found");
        return found;
    }
}
