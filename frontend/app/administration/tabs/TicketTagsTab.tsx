"use client";

// Ticket tags: the organization's tag list. Tags are made by typing them on a ticket; here they get a colour and can be renamed,
// merged into one another or deleted, with how many tickets use each. A rename or merge changes every ticket that has the tag.
import * as React from "react";
import Link from "next/link";
import { Tags } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { jfetch } from "@/lib/api";
import { useMe } from "@/lib/use-me";
import { hasPerm } from "@/lib/permissions";
import { errorText } from "@/lib/service-desk";
import { TagChip } from "@/components/tickets/team-bits";
import type { ToastFn } from "../types";

type Tag = { tag: string; color: string | null; count: number; open: number };
type Dialogue = { kind: "rename"; tag: Tag } | { kind: "merge"; tags: Tag[] } | { kind: "delete"; tag: Tag } | { kind: "add" } | null;

export default function TicketTagsTab({ push }: { push: ToastFn }) {
    const { permissions } = useMe();
    const canWrite = hasPerm(permissions, "settings.write");
    const [tags, setTags] = React.useState<Tag[] | null>(null);
    const [filter, setFilter] = React.useState("");
    const [picked, setPicked] = React.useState<string[]>([]);
    const [dlg, setDlg] = React.useState<Dialogue>(null);
    const [text, setText] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    const load = React.useCallback(() => {
        jfetch<{ items: Tag[] }>("/api/ticket-tags?limit=1000").then((r) => setTags(r.items)).catch((e) => push({ title: "Could not load the tags", desc: errorText(e), kind: "destructive" }));
    }, [push]);
    React.useEffect(load, [load]);

    const shown = (tags ?? []).filter((t) => !filter.trim() || t.tag.includes(filter.trim().toLowerCase()));

    function open(d: Dialogue) {
        setDlg(d);
        setError(null);
        setText(d?.kind === "rename" ? d.tag.tag : d?.kind === "merge" ? d.tags[0].tag : "");
    }

    async function run(path: string, body: Record<string, unknown>, done: string) {
        setBusy(true);
        setError(null);
        try {
            await jfetch(`/api/ticket-tags${path}`, { method: "POST", body });
            push({ title: done, kind: "success" });
            setDlg(null);
            setPicked([]);
            load();
        } catch (e) {
            setError(errorText(e));
        } finally {
            setBusy(false);
        }
    }

    async function recolor(t: Tag, color: string | null) {
        try {
            await jfetch("/api/ticket-tags", { method: "POST", body: { name: t.tag, color } });
            setTags((cur) => (cur ?? []).map((x) => (x.tag === t.tag ? { ...x, color } : x)));
        } catch (e) {
            push({ title: "Could not change the colour", desc: errorText(e), kind: "destructive" });
        }
    }

    const togglePick = (t: string) => setPicked((p) => (p.includes(t) ? p.filter((x) => x !== t) : [...p, t]));
    const chosen = (tags ?? []).filter((t) => picked.includes(t.tag));

    return (
        <div className="grid w-full min-w-0 gap-5">
            <div>
                <h2 className="flex items-center gap-2 text-xl font-semibold tracking-tight"><Tags className="h-5 w-5" aria-hidden /> Ticket tags</h2>
                <p className="mt-1 text-sm text-muted-foreground">
                    Tags are added to a ticket from the ticket page, the new ticket form, or the API, and can be used as a filter on the <Link href="/tickets" className="underline underline-offset-2">Tickets</Link> list and in saved views.
                    Tags are stored in lower case. Here you can give a tag a colour, rename it, merge several tags into one or delete it. Renaming, merging and deleting change every ticket that has the tag.
                </p>
            </div>

            <div className="flex flex-wrap items-center gap-2">
                <Input aria-label="Search tags" placeholder="Search tags" value={filter} onChange={(e) => setFilter(e.target.value)} className="max-w-xs" />
                <span className="text-sm text-muted-foreground">{tags ? `${tags.length} tag${tags.length === 1 ? "" : "s"}` : "Loading…"}</span>
                <div className="ml-auto flex flex-wrap gap-2">
                    {canWrite ? <Button variant="outline" disabled={picked.length < 2} onClick={() => open({ kind: "merge", tags: chosen })}>Merge the {picked.length || ""} selected</Button> : null}
                    {canWrite ? <Button onClick={() => open({ kind: "add" })}>Add a tag</Button> : null}
                </div>
            </div>

            {tags && tags.length === 0 ? <p className="rounded-lg border p-6 text-center text-sm text-muted-foreground">No tags yet. Add one here, or type one into the Tags box on a ticket.</p> : null}

            {shown.length > 0 ? (
                <div className="overflow-x-auto rounded-lg border">
                    <table className="w-full min-w-[40rem] text-sm">
                        <thead className="border-b bg-muted/40 text-left text-xs text-muted-foreground">
                            <tr>
                                <th className="w-8 p-2"><span className="sr-only">Select</span></th>
                                <th className="p-2 font-medium">Tag</th>
                                <th className="p-2 font-medium">Colour</th>
                                <th className="p-2 text-right font-medium">Tickets</th>
                                <th className="p-2 text-right font-medium">Open</th>
                                <th className="p-2" />
                            </tr>
                        </thead>
                        <tbody className="divide-y">
                            {shown.map((t) => (
                                <tr key={t.tag}>
                                    <td className="p-2">{canWrite ? <input type="checkbox" className="h-4 w-4" checked={picked.includes(t.tag)} onChange={() => togglePick(t.tag)} aria-label={`Select ${t.tag} to merge`} /> : null}</td>
                                    <td className="p-2"><TagChip tag={t.tag} color={t.color} /></td>
                                    <td className="p-2">
                                        <div className="flex items-center gap-2">
                                            <input type="color" value={t.color ?? "#64748b"} disabled={!canWrite} onChange={(e) => void recolor(t, e.target.value)} aria-label={`Colour of ${t.tag}`} className="h-8 w-12 cursor-pointer rounded border border-input bg-background p-1 disabled:opacity-50" />
                                            {t.color && canWrite ? <Button size="sm" variant="ghost" onClick={() => void recolor(t, null)}>Clear</Button> : null}
                                        </div>
                                    </td>
                                    <td className="p-2 text-right tabular-nums">
                                        {t.count > 0 ? <Link className="underline underline-offset-2" href={`/tickets?tag=${encodeURIComponent(t.tag)}`}>{t.count}</Link> : 0}
                                    </td>
                                    <td className="p-2 text-right tabular-nums">{t.open}</td>
                                    <td className="p-2">
                                        {canWrite ? (
                                            <div className="flex justify-end gap-1">
                                                <Button size="sm" variant="outline" onClick={() => open({ kind: "rename", tag: t })}>Rename</Button>
                                                <Button size="sm" variant="destructive" onClick={() => open({ kind: "delete", tag: t })}>Delete</Button>
                                            </div>
                                        ) : null}
                                    </td>
                                </tr>
                            ))}
                        </tbody>
                    </table>
                </div>
            ) : null}
            {tags && tags.length > 0 && shown.length === 0 ? <p className="text-sm text-muted-foreground">No tag matches that.</p> : null}

            <Dialog open={!!dlg} onOpenChange={(o) => !o && setDlg(null)}>
                <DialogContent>
                    {dlg?.kind === "add" ? (
                        <>
                            <DialogHeader><DialogTitle>Add a tag</DialogTitle><DialogDescription>It is added to the list so people can pick it. Up to 40 characters, no commas.</DialogDescription></DialogHeader>
                            <Input aria-label="Tag name" value={text} onChange={(e) => setText(e.target.value)} maxLength={40} autoFocus />
                        </>
                    ) : null}
                    {dlg?.kind === "rename" ? (
                        <>
                            <DialogHeader><DialogTitle>Rename {dlg.tag.tag}</DialogTitle><DialogDescription>{dlg.tag.count} ticket{dlg.tag.count === 1 ? "" : "s"} will show the new name. If a tag with that name already exists, the two are merged.</DialogDescription></DialogHeader>
                            <Input aria-label="New name" value={text} onChange={(e) => setText(e.target.value)} maxLength={40} autoFocus />
                        </>
                    ) : null}
                    {dlg?.kind === "merge" ? (
                        <>
                            <DialogHeader><DialogTitle>Merge {dlg.tags.length} tags</DialogTitle><DialogDescription>{dlg.tags.map((t) => t.tag).join(", ")} become one tag. Tickets that had several of them end up with it once. Type the name to keep (one of these, or a new one).</DialogDescription></DialogHeader>
                            <Input aria-label="Name of the merged tag" value={text} onChange={(e) => setText(e.target.value)} maxLength={40} autoFocus />
                        </>
                    ) : null}
                    {dlg?.kind === "delete" ? (
                        <DialogHeader><DialogTitle>Delete {dlg.tag.tag}?</DialogTitle><DialogDescription>It is taken off {dlg.tag.count} ticket{dlg.tag.count === 1 ? "" : "s"} and off the list. The tickets stay. This cannot be undone.</DialogDescription></DialogHeader>
                    ) : null}
                    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                    <DialogFooter>
                        <Button variant="outline" onClick={() => setDlg(null)}>Cancel</Button>
                        {dlg?.kind === "add" ? <Button disabled={busy || !text.trim()} onClick={() => void run("", { name: text }, "Tag added")}>Add</Button> : null}
                        {dlg?.kind === "rename" ? <Button disabled={busy || !text.trim()} onClick={() => void run("/rename", { tag: dlg.tag.tag, to: text }, "Tag renamed")}>Rename</Button> : null}
                        {dlg?.kind === "merge" ? <Button disabled={busy || !text.trim()} onClick={() => void run("/merge", { from: dlg.tags.map((t) => t.tag), to: text }, "Tags merged")}>Merge</Button> : null}
                        {dlg?.kind === "delete" ? <Button variant="destructive" disabled={busy} onClick={() => void run("/delete", { tag: dlg.tag.tag }, "Tag deleted")}>Delete tag</Button> : null}
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}
