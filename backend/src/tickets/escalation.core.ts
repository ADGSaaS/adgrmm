// The rules of escalation levels (L1 > L2 > L3), without a database so they can be tested alone.
// A ticket has a level (1 is the start). Escalating moves it up one level, de-escalating moves it down one.
// Each level has a name and a target (a person, a group of people or a role, or nobody) that the ticket is handed to.
// A customer can have its own targets for some levels; the names and the number of levels are the organization's.

export const MAX_LEVELS = 3;
export const TARGET_KINDS = ["user", "group", "role", "none"] as const;
export type TargetKind = (typeof TARGET_KINDS)[number];

export type LevelRow = { level: number; name: string; targetKind: TargetKind; targetId: string | null };

/** What the person sees when a level has no name of its own. */
export const defaultLevelName = (level: number) => `L${level}`;

/** The levels a ticket of this customer uses: the default rows, each target replaced by the customer's own row for that level. */
export function resolveLevels(defaults: LevelRow[], overrides: Pick<LevelRow, "level" | "targetKind" | "targetId">[]): LevelRow[] {
    const byLevel = new Map(overrides.map((o) => [o.level, o]));
    return [...defaults]
        .sort((a, b) => a.level - b.level)
        .map((d) => {
            const o = byLevel.get(d.level);
            return o ? { ...d, targetKind: o.targetKind, targetId: o.targetId } : d;
        });
}

export type Move = { ok: true; to: number } | { ok: false; reason: string };

/** The level a ticket moves to, or why it cannot move. The top level cannot be escalated further, the first cannot be lowered. */
export function nextLevel(current: number, levelCount: number, direction: "up" | "down"): Move {
    const cur = Number.isInteger(current) ? current : 1;
    if (levelCount < 2) return { ok: false, reason: "Escalation needs at least two levels. Set them up in Administration > Service desk." };
    if (direction === "up") {
        if (cur >= levelCount) return { ok: false, reason: "This ticket is already at the highest level." };
        return { ok: true, to: cur + 1 };
    }
    if (cur <= 1) return { ok: false, reason: "This ticket is already at the first level." };
    return { ok: true, to: Math.min(cur, levelCount) - 1 };
}

const PRIORITY_ORDER = ["low", "medium", "high", "urgent"] as const;

/** One step up (low > medium > high > urgent). Urgent stays urgent. Accepts the database's "normal" for medium. */
export function raisePriority(priority: string): string {
    const p = String(priority ?? "").toLowerCase() === "normal" ? "medium" : String(priority ?? "").toLowerCase();
    const i = PRIORITY_ORDER.indexOf(p as (typeof PRIORITY_ORDER)[number]);
    if (i < 0) return "medium";
    return PRIORITY_ORDER[Math.min(PRIORITY_ORDER.length - 1, i + 1)];
}

/** The internal note: "Escalated L1 to L2 by Sam: reason". */
export function escalationNote(direction: "up" | "down", fromName: string, toName: string, actor: string, reason: string): string {
    const what = direction === "up" ? "Escalated" : "De-escalated";
    const text = `${what} ${fromName} to ${toName} by ${actor}`;
    return reason ? `${text}: ${reason}` : text;
}

/** A reason typed in the box: one trimmed block of text, at most 500 characters. */
export function cleanReason(raw: unknown): string {
    return String(raw ?? "").replace(/\r\n/g, "\n").trim().slice(0, 500);
}

/** The person to hand a ticket to out of a team: whoever has the fewest open tickets, the first by id when equal. */
export function leastLoaded(candidates: { id: string; open: number }[], exclude?: string | null): string | null {
    const pool = candidates.filter((c) => c.id !== exclude);
    const list = pool.length ? pool : candidates;
    if (!list.length) return null;
    return [...list].sort((a, b) => a.open - b.open || a.id.localeCompare(b.id))[0].id;
}

/** What an administrator sent for the levels, cleaned, or the first thing that is wrong with it. */
export function cleanLevels(raw: unknown, opts: { needNames: boolean }): { ok: true; levels: LevelRow[] } | { ok: false; error: string } {
    if (!Array.isArray(raw)) return { ok: false, error: "Send the levels as a list." };
    if (raw.length > MAX_LEVELS) return { ok: false, error: `There can be at most ${MAX_LEVELS} levels.` };
    const out: LevelRow[] = [];
    const seen = new Set<number>();
    for (const r of raw) {
        const level = Number((r as any)?.level);
        if (!Number.isInteger(level) || level < 1 || level > MAX_LEVELS) return { ok: false, error: `A level has to be 1 to ${MAX_LEVELS}.` };
        if (seen.has(level)) return { ok: false, error: `Level ${level} is listed twice.` };
        seen.add(level);
        const name = String((r as any)?.name ?? "").replace(/\s+/g, " ").trim();
        if (opts.needNames && !name) return { ok: false, error: `Give level ${level} a name.` };
        if (name.length > 60) return { ok: false, error: `The name of level ${level} is too long (60 characters at most).` };
        const kindRaw = String((r as any)?.targetKind ?? "none");
        if (!(TARGET_KINDS as readonly string[]).includes(kindRaw)) return { ok: false, error: `Level ${level} goes to something that is not a person, group or role.` };
        const targetKind = kindRaw as TargetKind;
        const idRaw = (r as any)?.targetId;
        const targetId = targetKind === "none" ? null : String(idRaw ?? "");
        if (targetKind !== "none" && !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(targetId ?? "")) return { ok: false, error: `Choose who level ${level} goes to.` };
        out.push({ level, name: name || defaultLevelName(level), targetKind, targetId });
    }
    if (opts.needNames) {
        out.sort((a, b) => a.level - b.level);
        // Levels have to be 1, 2 (and 3) with none missing, so "the next level" always exists.
        for (let i = 0; i < out.length; i++) if (out[i].level !== i + 1) return { ok: false, error: "The levels have to start at 1 and follow each other with none left out." };
        if (out.length === 1) return { ok: false, error: "Escalation needs at least two levels." };
    }
    return { ok: true, levels: out.sort((a, b) => a.level - b.level) };
}
