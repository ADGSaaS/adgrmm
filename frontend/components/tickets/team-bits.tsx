"use client";

// Teams (user groups used as assignment targets) and tags on tickets: the data hooks, the badge and chips, the grouped
// People / Groups assignment dropdown, and the tag editor with autocomplete. Used by the ticket list, the new-ticket form,
// the ticket page and the filter panel, so they all look and behave the same.
import * as React from "react";
import { Users, X } from "lucide-react";
import { Input } from "@/components/ui/input";
import { jfetch } from "@/lib/api";
import { cn } from "@/lib/utils";

export type Team = { id: string; name: string; description: string | null; color: string | null; memberCount: number; isMember: boolean; open: number; waiting: number };
export type TagInfo = { tag: string; color: string | null; count: number; open: number };

/* ------------------------------ data ------------------------------ */

/** The teams (user groups) with what is waiting in each. Shared between components so the lists load once. */
let teamsCache: { at: number; items: Team[] } | null = null;

export function useTeams() {
    const [teams, setTeams] = React.useState<Team[]>(() => teamsCache?.items ?? []);
    const [loaded, setLoaded] = React.useState(!!teamsCache);
    const reload = React.useCallback(async () => {
        try {
            const r = await jfetch<{ items: Team[] }>("/api/ticket-groups");
            teamsCache = { at: Date.now(), items: r.items };
            setTeams(r.items);
        } catch {
            /* the pickers just show no teams */
        } finally {
            setLoaded(true);
        }
    }, []);
    React.useEffect(() => {
        if (!teamsCache || Date.now() - teamsCache.at > 30_000) void reload();
    }, [reload]);
    return { teams, loaded, reload };
}

/** The people a ticket can be assigned to (the console's users), by name. */
let peopleCache: PersonOption[] | null = null;
export function usePeople(): PersonOption[] {
    const [people, setPeople] = React.useState<PersonOption[]>(() => peopleCache ?? []);
    React.useEffect(() => {
        if (peopleCache) return;
        let stop = false;
        jfetch<any>("/api/users")
            .then((r) => {
                const arr: any[] = Array.isArray(r) ? r : Array.isArray(r?.items) ? r.items : [];
                const list = arr
                    .map((u) => ({ id: String(u?.id ?? ""), label: String(u?.name || u?.fullName || u?.email || u?.id || "").trim() }))
                    .filter((u) => u.id)
                    .sort((a, b) => a.label.localeCompare(b.label));
                peopleCache = list;
                if (!stop) setPeople(list);
            })
            .catch(() => undefined);
        return () => { stop = true; };
    }, []);
    return people;
}

/** Every tag in use or kept on the organization's list, with colours and counts, for chips and autocomplete. */
export function useTagCatalog() {
    const [tags, setTags] = React.useState<TagInfo[]>([]);
    const reload = React.useCallback(async () => {
        try {
            const r = await jfetch<{ items: TagInfo[] }>("/api/ticket-tags?limit=1000");
            setTags(r.items);
        } catch {
            /* chips show without colours */
        }
    }, []);
    React.useEffect(() => { void reload(); }, [reload]);
    const colors = React.useMemo(() => new Map(tags.map((t) => [t.tag.toLowerCase(), t.color])), [tags]);
    return { tags, colors, reload };
}

/* ------------------------------ badges ------------------------------ */

const hex = /^#[0-9a-f]{6}$/i;

/** The team as a small pill. `waiting` adds "(unassigned)": the ticket is with the team and nobody has taken it. */
export function TeamBadge({ name, color, waiting, className }: { name: string; color?: string | null; waiting?: boolean; className?: string }) {
    const c = color && hex.test(color) ? color : null;
    return (
        <span
            className={cn("inline-flex max-w-[12rem] items-center gap-1 rounded-full border px-2 py-0.5 text-xs font-medium", !c && "border-border bg-muted/60 text-foreground", className)}
            style={c ? { borderColor: c, backgroundColor: `${c}22` } : undefined}
            title={waiting ? `${name}: nobody has picked this ticket up yet` : `Team: ${name}`}
        >
            <Users className="h-3 w-3 shrink-0" aria-hidden />
            <span className="truncate">{name}</span>
            {waiting ? <span className="shrink-0 font-normal text-muted-foreground">(unassigned)</span> : null}
        </span>
    );
}

export function TagChip({ tag, color, onRemove, disabled }: { tag: string; color?: string | null; onRemove?: () => void; disabled?: boolean }) {
    const c = color && hex.test(color) ? color : null;
    return (
        <span
            className={cn("inline-flex max-w-full items-center gap-1 rounded-full border px-2 py-0.5 text-xs", !c && "border-border bg-muted/60")}
            style={c ? { borderColor: c, backgroundColor: `${c}22` } : undefined}
        >
            <span className="truncate">{tag}</span>
            {onRemove ? (
                <button type="button" disabled={disabled} onClick={onRemove} aria-label={`Remove the tag ${tag}`} className="rounded-full p-0.5 hover:bg-foreground/10 focus:outline-none focus:ring-2 focus:ring-ring disabled:opacity-50">
                    <X className="h-3 w-3" aria-hidden />
                </button>
            ) : null}
        </span>
    );
}

/** A row of read-only chips (the ticket list). Shows the first few and how many more. */
export function TagChips({ tags, colors, max = 4, className }: { tags?: string[]; colors: Map<string, string | null>; max?: number; className?: string }) {
    if (!tags || tags.length === 0) return null;
    const shown = tags.slice(0, max);
    return (
        <div className={cn("mt-1 flex flex-wrap gap-1", className)}>
            {shown.map((t) => (<TagChip key={t} tag={t} color={colors.get(t.toLowerCase())} />))}
            {tags.length > max ? <span className="text-xs text-muted-foreground" title={tags.slice(max).join(", ")}>+{tags.length - max}</span> : null}
        </div>
    );
}

/* ------------------------------ assignment ------------------------------ */

export type AssignPatch = { assigneeUserId?: string | null; assignedGroupId?: string | null };
export type PersonOption = { id: string; label: string };

/** What the dropdown shows as chosen: the person if there is one, else the team, else nobody. */
export const assignValue = (t: { assigneeUserId?: string | null; assignedGroupId?: string | null }) => (t.assigneeUserId ? `u:${t.assigneeUserId}` : t.assignedGroupId ? `g:${t.assignedGroupId}` : "");

/** The change a choice makes: a person keeps the team (they picked it up), a team clears the person (it waits for one), nobody clears both. */
export function assignPatchFor(value: string): AssignPatch {
    if (value.startsWith("u:")) return { assigneeUserId: value.slice(2) };
    if (value.startsWith("g:")) return { assigneeUserId: null, assignedGroupId: value.slice(2) };
    return { assigneeUserId: null, assignedGroupId: null };
}

/** One dropdown: Unassigned, then People, then Groups. */
export function AssignSelect({ value, people, teams, onPick, disabled, label, className, fallbackName }: {
    value: string;
    people: PersonOption[];
    teams: Team[];
    onPick: (patch: AssignPatch) => void;
    disabled?: boolean;
    label: string;
    className?: string;
    /** Shown when the chosen person is not in the list. */
    fallbackName?: string;
}) {
    const known = value.startsWith("u:") ? people.some((p) => `u:${p.id}` === value) : value.startsWith("g:") ? teams.some((g) => `g:${g.id}` === value) : true;
    return (
        <select aria-label={label} className={className} value={value} disabled={disabled} onChange={(e) => onPick(assignPatchFor(e.currentTarget.value))}>
            <option value="">Unassigned</option>
            {!known ? <option value={value}>{fallbackName ?? "(other)"}</option> : null}
            <optgroup label="People">
                {people.map((p) => (<option key={p.id} value={`u:${p.id}`}>{p.label}</option>))}
            </optgroup>
            {teams.length > 0 ? (
                <optgroup label="Groups">
                    {teams.map((g) => (<option key={g.id} value={`g:${g.id}`}>{value === `g:${g.id}` ? `${g.name} (unassigned)` : g.name}</option>))}
                </optgroup>
            ) : null}
        </select>
    );
}

/* ------------------------------ tag editor ------------------------------ */

const normTag = (s: string) => s.normalize("NFC").trim().replace(/\s+/g, " ").toLowerCase();

/**
 * Chips with a remove button and an input that suggests the organization's tags while you type. Enter or a comma adds the typed
 * tag, so a new tag can be made on the spot. `onChange` gets the whole new list (the server replaces the ticket's tags with it).
 */
export function TagEditor({ value, onChange, catalog, disabled, max = 20, idPrefix = "tag", placeholder = "Add a tag" }: {
    value: string[];
    onChange: (next: string[]) => void | Promise<void>;
    catalog: { tags: TagInfo[]; colors: Map<string, string | null> };
    disabled?: boolean;
    max?: number;
    idPrefix?: string;
    placeholder?: string;
}) {
    const [draft, setDraft] = React.useState("");
    const [open, setOpen] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const have = React.useMemo(() => new Set(value.map((t) => t.toLowerCase())), [value]);
    const needle = normTag(draft);
    const suggestions = React.useMemo(
        () => catalog.tags.filter((t) => !have.has(t.tag) && (!needle || t.tag.includes(needle))).sort((a, b) => Number(b.tag.startsWith(needle)) - Number(a.tag.startsWith(needle)) || b.count - a.count).slice(0, 8),
        [catalog.tags, have, needle],
    );

    async function commit(next: string[]) {
        setBusy(true);
        setError(null);
        try {
            await onChange(next);
        } catch (e) {
            setError(e instanceof Error ? e.message : "The tag was not saved.");
        } finally {
            setBusy(false);
        }
    }
    function add(raw: string) {
        const t = normTag(raw.replace(/,/g, " "));
        if (!t) return;
        setDraft("");
        if (have.has(t)) return;
        if (value.length >= max) { setError(`A ticket can have ${max} tags at most.`); return; }
        void commit([...value, t]);
    }
    const listId = `${idPrefix}-suggestions`;
    return (
        <div className="grid gap-1.5">
            {value.length > 0 ? (
                <div className="flex flex-wrap gap-1" aria-label="Tags">
                    {value.map((t) => (<TagChip key={t} tag={t} color={catalog.colors.get(t.toLowerCase())} disabled={disabled || busy} onRemove={disabled ? undefined : () => void commit(value.filter((x) => x !== t))} />))}
                </div>
            ) : null}
            {!disabled ? (
                <div className="relative">
                    <Input
                        id={`${idPrefix}-input`}
                        value={draft}
                        onChange={(e) => { const v = e.target.value; if (v.includes(",")) { v.split(",").forEach((p, i, a) => { if (i < a.length - 1) add(p); else setDraft(p); }); } else setDraft(v); setOpen(true); }}
                        onKeyDown={(e) => {
                            if (e.key === "Enter") { e.preventDefault(); add(draft); }
                            else if (e.key === "Backspace" && !draft && value.length) void commit(value.slice(0, -1));
                            else if (e.key === "Escape") setOpen(false);
                        }}
                        onFocus={() => setOpen(true)}
                        onBlur={() => window.setTimeout(() => setOpen(false), 150)}
                        placeholder={placeholder}
                        aria-label="Add a tag"
                        aria-autocomplete="list"
                        aria-controls={listId}
                        maxLength={40}
                        disabled={busy}
                        className="h-8"
                    />
                    {open && (suggestions.length > 0 || (needle && !have.has(needle))) ? (
                        <ul id={listId} role="listbox" className="absolute z-20 mt-1 max-h-56 w-full overflow-auto rounded-md border border-border bg-popover p-1 text-sm shadow-md">
                            {suggestions.map((s) => (
                                <li key={s.tag} role="option" aria-selected={false}>
                                    <button type="button" className="flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left hover:bg-accent" onMouseDown={(e) => e.preventDefault()} onClick={() => add(s.tag)}>
                                        <TagChip tag={s.tag} color={s.color} />
                                        <span className="text-xs text-muted-foreground">{s.count}</span>
                                    </button>
                                </li>
                            ))}
                            {needle && !have.has(needle) && !catalog.tags.some((t) => t.tag === needle) ? (
                                <li role="option" aria-selected={false}>
                                    <button type="button" className="w-full rounded px-2 py-1 text-left hover:bg-accent" onMouseDown={(e) => e.preventDefault()} onClick={() => add(needle)}>Add the new tag &quot;{needle}&quot;</button>
                                </li>
                            ) : null}
                        </ul>
                    ) : null}
                </div>
            ) : value.length === 0 ? <span className="text-muted-foreground">No tags</span> : null}
            {error ? <p role="alert" className="text-xs text-destructive">{error}</p> : null}
        </div>
    );
}
