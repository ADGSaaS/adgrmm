// The rules of teams (user groups as assignment targets) and of ticket tags, without a database, so they can be tested alone.
import { BadRequestException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { isCanonicalUuid } from "../common/agent-lookup.util";

/* ------------------------------ teams ------------------------------ */

/** What happens when a ticket is handed to a team: nothing, a notice in the console for its people, or that and an email to each of them. */
export type GroupNotifyMode = "off" | "in_app" | "email";
export const GROUP_NOTIFY_MODES: readonly GroupNotifyMode[] = ["off", "in_app", "email"];

/** The mode from the two stored switches: the email rule (event group_assigned) and the in-app notice. Email includes the notice. */
export function groupNotifyMode(emailOn: boolean, inApp: boolean): GroupNotifyMode {
    return emailOn ? "email" : inApp ? "in_app" : "off";
}

export function cleanNotifyMode(raw: unknown): GroupNotifyMode {
    const v = String(raw ?? "");
    if (!(GROUP_NOTIFY_MODES as readonly string[]).includes(v)) throw new BadRequestException(`mode must be one of ${GROUP_NOTIFY_MODES.join(", ")}.`);
    return v as GroupNotifyMode;
}

/** A team's badge colour: #rrggbb (lower case), or nothing. */
export function cleanColor(raw: unknown): string | null {
    if (raw === undefined || raw === null || raw === "") return null;
    const v = String(raw).trim().toLowerCase();
    if (!/^#[0-9a-f]{6}$/.test(v)) throw new BadRequestException("A colour looks like #1a73e8.");
    return v;
}

/** The short text on a team: at most 200 characters. */
export function cleanDescription(raw: unknown): string | null {
    const v = String(raw ?? "").trim();
    if (v.length > 200) throw new BadRequestException("The description can be 200 characters at most.");
    return v || null;
}

/**
 * Who a ticket belongs to, as the list shows it: the person, or "<Team> (unassigned)" when only a team has it, or Unassigned.
 * A person and a team can both be set (a member picked the ticket up): then the person is shown and the team beside it.
 */
export function assigneeLabel(person: string | null, team: string | null): string {
    if (person) return person;
    if (team) return `${team} (unassigned)`;
    return "Unassigned";
}

/** What one edit does to the team and the person. `undefined` means "not mentioned": left as it is. */
export type AssignEdit = { assigneeUserId?: string | null; assignedGroupId?: string | null };
export type AssignState = { assigneeUserId: string | null; assignedGroupId: string | null };

/**
 * The rule: the person and the team are separate fields and an edit changes only what it names. Picking a ticket up (a person is
 * set) keeps the team, so "this came to IT Support and Sam took it" stays on the ticket. Naming no person while handing the ticket to
 * a team that the current person is not in is the caller's choice: the person stays unless the edit also clears them.
 */
export function applyAssign(current: AssignState, edit: AssignEdit): AssignState {
    return {
        assigneeUserId: edit.assigneeUserId !== undefined ? edit.assigneeUserId : current.assigneeUserId,
        assignedGroupId: edit.assignedGroupId !== undefined ? edit.assignedGroupId : current.assignedGroupId,
    };
}

/** "mine", a group's id, or "none" (tickets of no team). */
export function parseGroupFilter(raw: string | undefined): { kind: "mine" | "none" | "group"; id?: string } | null {
    if (raw === undefined || raw === null || raw === "" || raw === "any") return null;
    if (raw === "mine") return { kind: "mine" };
    if (raw === "none") return { kind: "none" };
    if (isCanonicalUuid(raw)) return { kind: "group", id: raw };
    throw new BadRequestException("group must be mine, none or a group.");
}

/** The groups of a person, as a sub-select. */
export const myGroupIdsSql = (userId: string): Prisma.Sql => Prisma.sql`(SELECT m.group_id FROM user_group_members m WHERE m.user_id = ${userId}::uuid)`;

/** The part of the ticket list that is about teams: the group filter, and what "My tickets" means for a person who opted in. */
export function teamFilterSql(o: { group?: string; assignee?: string; userId: string | null; includeGroups: boolean }): { sql: Prisma.Sql[]; assigneeHandled: boolean } {
    const sql: Prisma.Sql[] = [];
    let assigneeHandled = false;
    const g = parseGroupFilter(o.group);
    if (g) {
        if (g.kind === "none") sql.push(Prisma.sql`t.assigned_group_id IS NULL`);
        else if (g.kind === "group") sql.push(Prisma.sql`t.assigned_group_id = ${g.id}::uuid`);
        else sql.push(o.userId && isCanonicalUuid(o.userId) ? Prisma.sql`t.assigned_group_id IN ${myGroupIdsSql(o.userId)}` : Prisma.sql`FALSE`);
    }
    // "My tickets" is the person's own; for someone who chose it, also what is waiting (no person yet) for a team they are in.
    if (o.assignee === "me" && o.includeGroups && o.userId && isCanonicalUuid(o.userId)) {
        sql.push(Prisma.sql`(t.assignee_user_id = ${o.userId}::uuid OR (t.assignee_user_id IS NULL AND t.assigned_group_id IN ${myGroupIdsSql(o.userId)}))`);
        assigneeHandled = true;
    }
    return { sql, assigneeHandled };
}

/* ------------------------------ tags ------------------------------ */

export const MAX_TAG_LENGTH = 40;
export const MAX_TAGS_PER_TICKET = 20;
const TAG_SHAPE = /^[\p{L}\p{N}][\p{L}\p{N} _.:/+#&@'-]*$/u;

/** The form a tag is compared and stored in for new tags: trimmed, single spaces, lower case. Commas are separators of the filter, so they are refused. */
export function normalizeTag(raw: unknown): string {
    const v = String(raw ?? "").normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
    if (!v) throw new BadRequestException("A tag cannot be empty.");
    if (v.length > MAX_TAG_LENGTH) throw new BadRequestException(`A tag can be ${MAX_TAG_LENGTH} characters at most.`);
    if (!TAG_SHAPE.test(v)) throw new BadRequestException("A tag starts with a letter or digit and may then use letters, digits, spaces and - _ . : / + # & @ ' (no commas).");
    return v;
}

/** A list of tags, normalised and without repeats; refuses more than the cap. Empty strings are skipped. */
export function normalizeTagList(raw: unknown, max = MAX_TAGS_PER_TICKET): string[] {
    if (raw === undefined || raw === null) return [];
    if (!Array.isArray(raw)) throw new BadRequestException("Tags have to be a list.");
    const out: string[] = [];
    for (const r of raw) {
        if (typeof r !== "string" || !r.trim()) continue;
        const t = normalizeTag(r);
        if (!out.includes(t)) out.push(t);
    }
    if (out.length > max) throw new BadRequestException(`A ticket can have ${max} tags at most.`);
    return out;
}

/**
 * What to add and remove to turn the tags a ticket has into the wanted ones. Matching is case-blind, so an old row "VIP" (from an
 * import) counts as "vip": it is kept as it is, not duplicated.
 */
export function diffTags(have: string[], want: string[]): { add: string[]; remove: string[] } {
    const wantLc = new Set(want.map((t) => t.toLowerCase()));
    const haveLc = new Set(have.map((t) => t.toLowerCase()));
    return { add: want.filter((t) => !haveLc.has(t.toLowerCase())), remove: have.filter((t) => !wantLc.has(t.toLowerCase())) };
}

/**
 * The tags a ticket should have after an edit, from the list that was sent. A tag the ticket already has (matched case-blind) is
 * kept exactly as stored, whatever its length or spelling, so old data from an import keeps working; a new one has to pass
 * normalizeTag. The result is capped.
 */
export function resolveTags(have: string[], raw: unknown, max = MAX_TAGS_PER_TICKET): string[] {
    if (raw === undefined || raw === null) return [...have];
    if (!Array.isArray(raw)) throw new BadRequestException("Tags have to be a list.");
    const stored = new Map(have.map((t) => [t.toLowerCase(), t]));
    const out: string[] = [];
    const seen = new Set<string>();
    for (const r of raw) {
        if (typeof r !== "string" || !r.trim()) continue;
        const lc = r.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();
        const tag = stored.get(lc) ?? normalizeTag(r);
        if (seen.has(tag.toLowerCase())) continue;
        seen.add(tag.toLowerCase());
        out.push(tag);
    }
    if (out.length > max) throw new BadRequestException(`A ticket can have ${max} tags at most.`);
    return out;
}

/** The order tags are shown in: case-blind, so it does not depend on the database's collation. */
export const sortTags = (tags: string[]): string[] => [...tags].sort((a, b) => { const x = a.toLowerCase(), y = b.toLowerCase(); return x < y ? -1 : x > y ? 1 : a < b ? -1 : a > b ? 1 : 0; });
