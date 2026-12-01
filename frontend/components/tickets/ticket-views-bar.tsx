"use client";

// Saved views of the Tickets list: a name for a set of filters, kept on the server for the person who made it (and optionally
// shared with the team). One of them can be "my default": it is applied each time the person opens the Tickets screen.
// The dashboard's Views menu keeps device-table layouts in the browser; tickets have their own, because their filters are
// asked of the server and have to follow the person to any computer.
import * as React from "react";
import { Bookmark, ChevronDown, Star, Trash2, Save, PlusCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { toast } from "@/components/ui/use-toast";
import { jfetch } from "@/lib/api";
import { messageOf, type SavedTicketView, type ViewFilters } from "@/lib/ticket-filters";

export const ESCALATED_VIEW: ViewFilters = { escalated: true };
/** Tickets handed to a team the person is in, and those of them nobody has picked up yet. */
export const MY_GROUPS_VIEW: ViewFilters = { group: "mine" };
export const UNASSIGNED_IN_GROUPS_VIEW: ViewFilters = { group: "mine", assignee: "unassigned" };

export function useTicketViews() {
    const [views, setViews] = React.useState<SavedTicketView[]>([]);
    const [defaultId, setDefaultId] = React.useState<string | null>(null);
    const [loaded, setLoaded] = React.useState(false);
    const reload = React.useCallback(async () => {
        try {
            const r = await jfetch<{ items: SavedTicketView[]; defaultViewId: string | null }>("/api/ticket-views");
            setViews(r.items);
            setDefaultId(r.defaultViewId);
            return r;
        } catch {
            return null;
        } finally {
            setLoaded(true);
        }
    }, []);
    React.useEffect(() => { void reload(); }, [reload]);
    return { views, defaultId, loaded, reload };
}

export default function TicketViewsBar({ views, defaultId, current, activeId, onApply, onChanged }: {
    views: SavedTicketView[];
    defaultId: string | null;
    /** What the list is showing now: what "Save" stores. */
    current: () => ViewFilters;
    activeId: string | null;
    onApply: (v: { id: string | null; name: string; filters: ViewFilters }) => void;
    onChanged: () => Promise<unknown>;
}) {
    const [saveOpen, setSaveOpen] = React.useState(false);
    const [name, setName] = React.useState("");
    const [shared, setShared] = React.useState(false);
    const [makeDefault, setMakeDefault] = React.useState(false);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [toDelete, setToDelete] = React.useState<SavedTicketView | null>(null);

    async function save() {
        setBusy(true);
        setError(null);
        try {
            const made = await jfetch<SavedTicketView>("/api/ticket-views", { method: "POST", body: { name, filters: current(), shared, makeDefault } });
            await onChanged();
            setSaveOpen(false);
            setName("");
            setShared(false);
            setMakeDefault(false);
            toast({ title: "View saved", description: `"${made.name}" was saved.`, variant: "success" });
            onApply({ id: made.id, name: made.name, filters: made.filters });
        } catch (e) {
            setError(messageOf(e));
        } finally {
            setBusy(false);
        }
    }

    async function patch(v: SavedTicketView, body: Record<string, unknown>, done: string) {
        try {
            await jfetch(`/api/ticket-views/${encodeURIComponent(v.id)}`, { method: "PATCH", body });
            await onChanged();
            toast({ title: done, variant: "success" });
        } catch (e) {
            toast({ title: "Could not change the view", description: messageOf(e), variant: "destructive" });
        }
    }

    async function remove() {
        if (!toDelete) return;
        try {
            await jfetch(`/api/ticket-views/${encodeURIComponent(toDelete.id)}`, { method: "DELETE" });
            await onChanged();
            toast({ title: "View deleted", description: `"${toDelete.name}" was removed.` });
        } catch (e) {
            toast({ title: "Could not delete the view", description: messageOf(e), variant: "destructive" });
        }
        setToDelete(null);
    }

    return (
        <>
            <DropdownMenu>
                <DropdownMenuTrigger asChild>
                    <Button type="button" variant="outline" className="h-10 gap-1.5" aria-label="Saved views">
                        <Bookmark className="h-4 w-4" aria-hidden />
                        Views
                        <ChevronDown className="h-3.5 w-3.5 opacity-60" aria-hidden />
                    </Button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end" className="w-80 max-w-[calc(100vw-1rem)]">
                    <DropdownMenuItem onSelect={(e) => { e.preventDefault(); setSaveOpen(true); }}>
                        <PlusCircle className="mr-2 h-4 w-4" aria-hidden /> Save the filters as a view
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onApply({ id: null, name: "Escalated tickets", filters: ESCALATED_VIEW })}>
                        <Bookmark className="mr-2 h-4 w-4 opacity-60" aria-hidden /> Escalated tickets
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onApply({ id: null, name: "Assigned to my groups", filters: MY_GROUPS_VIEW })}>
                        <Bookmark className="mr-2 h-4 w-4 opacity-60" aria-hidden /> Assigned to my groups
                    </DropdownMenuItem>
                    <DropdownMenuItem onSelect={() => onApply({ id: null, name: "Unassigned in my groups", filters: UNASSIGNED_IN_GROUPS_VIEW })}>
                        <Bookmark className="mr-2 h-4 w-4 opacity-60" aria-hidden /> Unassigned in my groups
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    {views.length === 0 ? <div className="px-2 py-3 text-center text-xs text-muted-foreground">No saved views yet</div> : null}
                    {views.map((v) => (
                        <DropdownMenuItem key={v.id} onSelect={() => onApply({ id: v.id, name: v.name, filters: v.filters })} className="flex items-center gap-1 py-1.5">
                            <Bookmark className={`h-4 w-4 shrink-0 ${activeId === v.id ? "text-primary" : "opacity-60"}`} aria-hidden />
                            <span className="min-w-0 flex-1 truncate">
                                {v.name}
                                {!v.mine ? <span className="ml-1 text-xs text-muted-foreground">shared{v.owner ? ` by ${v.owner}` : ""}</span> : v.shared ? <span className="ml-1 text-xs text-muted-foreground">shared</span> : null}
                            </span>
                            <button
                                type="button"
                                className={`flex h-8 w-8 shrink-0 items-center justify-center rounded hover:bg-background ${defaultId === v.id ? "text-amber-500" : "text-muted-foreground"}`}
                                aria-pressed={defaultId === v.id}
                                aria-label={defaultId === v.id ? `${v.name} is your default: click to stop` : `Make ${v.name} my default`}
                                title={defaultId === v.id ? "My default view (applied when you open Tickets). Click to stop." : "Make this my default view"}
                                onClick={(e) => { e.preventDefault(); e.stopPropagation(); void patch(v, { makeDefault: defaultId !== v.id }, defaultId === v.id ? "Default view cleared" : `"${v.name}" is now your default view`); }}
                            >
                                <Star className="h-4 w-4" fill={defaultId === v.id ? "currentColor" : "none"} aria-hidden />
                            </button>
                            {v.mine ? (
                                <>
                                    <button type="button" className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-foreground" aria-label={`Update ${v.name} to the filters showing now`} title="Update this view to the filters showing now" onClick={(e) => { e.preventDefault(); e.stopPropagation(); void patch(v, { filters: current() }, `"${v.name}" updated`); }}>
                                        <Save className="h-4 w-4" aria-hidden />
                                    </button>
                                    <button type="button" className="flex h-8 w-8 shrink-0 items-center justify-center rounded text-muted-foreground hover:bg-background hover:text-destructive" aria-label={`Delete ${v.name}`} title="Delete" onClick={(e) => { e.preventDefault(); e.stopPropagation(); setToDelete(v); }}>
                                        <Trash2 className="h-4 w-4" aria-hidden />
                                    </button>
                                </>
                            ) : null}
                        </DropdownMenuItem>
                    ))}
                </DropdownMenuContent>
            </DropdownMenu>

            <Dialog open={saveOpen} onOpenChange={setSaveOpen}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Save the filters as a view</DialogTitle>
                        <DialogDescription>Keeps the status, priority, assignee, customer, tags, dates and search showing now.</DialogDescription>
                    </DialogHeader>
                    <div className="grid gap-3">
                        <div className="grid gap-1">
                            <label htmlFor="tv-name" className="text-xs text-muted-foreground">Name</label>
                            <Input id="tv-name" value={name} maxLength={80} autoFocus onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter" && name.trim() && !busy) void save(); }} />
                        </div>
                        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={makeDefault} onChange={(e) => setMakeDefault(e.target.checked)} /> Make it my default (applied each time I open Tickets)</label>
                        <label className="flex items-center gap-2 text-sm"><input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} /> Share it with the team (they can use it, not change it)</label>
                        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                    </div>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setSaveOpen(false)}>Cancel</Button>
                        <Button disabled={busy || !name.trim()} onClick={() => void save()}>{busy ? "Saving…" : "Save view"}</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={!!toDelete} onOpenChange={(o) => !o && setToDelete(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Delete this view?</DialogTitle>
                        <DialogDescription>{toDelete ? `"${toDelete.name}" is removed${toDelete.shared ? " for everyone it was shared with" : ""}.` : ""}</DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setToDelete(null)}>Cancel</Button>
                        <Button variant="destructive" onClick={() => void remove()}>Delete</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </>
    );
}
