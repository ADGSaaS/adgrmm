"use client";

// Escalation with levels on the ticket screens: the level badge, the Escalate and De-escalate dialog (shared by the ticket
// page and the list rows) and the card that shows where a ticket has been.
import * as React from "react";
import { ArrowDownCircle, ArrowUpCircle } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Textarea } from "@/components/ui/textarea";
import { jfetch } from "@/lib/api";
import { useMe } from "@/lib/use-me";
import { hasPerm } from "@/lib/permissions";
import { cn } from "@/lib/utils";

export type EscalationSummary = { enabled: boolean; requireReason: boolean; raisePriority: boolean; notify?: boolean; levels: { level: number; name: string }[] };
export type EscalationMove = { ok: boolean; level: number; levelName: string; assigneeUserId: string | null; priority: string; notified: boolean; note?: string };
export type EscalationEntry = { id: string; at: string; direction: "up" | "down"; fromLevel: number; toLevel: number; fromName: string | null; toName: string | null; reason: string | null; by: string | null; fromAssignee: string | null; toAssignee: string | null; fromPriority: string | null; toPriority: string | null };

const OFF: EscalationSummary = { enabled: false, requireReason: false, raisePriority: false, notify: true, levels: [] };
let cache: { at: number; value: EscalationSummary } | null = null;

const messageOf = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try {
        const j = JSON.parse(raw) as { message?: string | string[] };
        return Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw;
    } catch {
        return raw;
    }
};

/** Whether escalation is on and what the levels are called. Asked once a minute at most. */
export function useEscalation(): EscalationSummary {
    const [s, setS] = React.useState<EscalationSummary>(cache && Date.now() - cache.at < 60_000 ? cache.value : OFF);
    React.useEffect(() => {
        if (cache && Date.now() - cache.at < 60_000) return;
        let stale = false;
        jfetch<EscalationSummary>("/api/ticket-escalation")
            .then((v) => {
                cache = { at: Date.now(), value: v };
                if (!stale) setS(v);
            })
            .catch(() => undefined);
        return () => { stale = true; };
    }, []);
    return s;
}

/** What this person may do with levels: the switch is on and they hold the permission. */
export function useEscalationRights() {
    const summary = useEscalation();
    const perms = useMe().permissions;
    return { summary, canUp: summary.enabled && hasPerm(perms, "tickets.escalate"), canDown: summary.enabled && hasPerm(perms, "tickets.deescalate") };
}

/** "L2" and the like, shown only above the first level. */
export function LevelBadge({ level, name, className }: { level?: number | null; name?: string | null; className?: string }) {
    if (!level || level < 2) return null;
    return (
        <span className={cn("inline-flex items-center rounded-full bg-orange-500/20 px-2 py-0.5 text-xs font-medium text-orange-800 dark:text-orange-200", className)} title={`Escalated to ${name ?? `L${level}`}`}>
            {name ?? `L${level}`}
        </span>
    );
}

/** Asks for the reason (when the settings want one) and moves the ticket one level. */
export function EscalateDialog({ open, onOpenChange, ticketId, ticketTitle, direction, level, summary, onDone }: {
    open: boolean;
    onOpenChange: (o: boolean) => void;
    ticketId: string;
    ticketTitle?: string;
    direction: "up" | "down";
    level: number;
    summary: EscalationSummary;
    onDone: (r: EscalationMove) => void;
}) {
    const [reason, setReason] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    React.useEffect(() => {
        if (open) { setReason(""); setError(null); }
    }, [open]);
    const nameOf = (l: number) => summary.levels.find((x) => x.level === l)?.name ?? `L${l}`;
    const to = direction === "up" ? level + 1 : level - 1;

    async function go() {
        if (summary.requireReason && !reason.trim()) { setError("Say why first."); return; }
        setBusy(true);
        setError(null);
        try {
            const r = await jfetch<EscalationMove>(`/api/tickets/${encodeURIComponent(ticketId)}/${direction === "up" ? "escalate" : "deescalate"}`, { method: "POST", body: { reason: reason.trim() } });
            onOpenChange(false);
            onDone(r);
        } catch (e) {
            setError(messageOf(e));
        } finally {
            setBusy(false);
        }
    }

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent>
                <DialogHeader>
                    <DialogTitle>{direction === "up" ? "Escalate" : "De-escalate"} {nameOf(level)} to {nameOf(to)}</DialogTitle>
                    <DialogDescription>
                        {ticketTitle ? `"${ticketTitle}" ` : "The ticket "}
                        {direction === "up"
                            ? `is handed to whoever ${nameOf(to)} is set to${summary.raisePriority ? ", and its priority goes up one step" : ""}.${summary.notify === false ? "" : " They are told by email."}`
                            : `moves back to ${nameOf(to)} and is handed to whoever that level is set to.`}
                    </DialogDescription>
                </DialogHeader>
                <div className="grid gap-1">
                    <label htmlFor="esc-reason" className="text-xs text-muted-foreground">Reason {summary.requireReason ? "(required)" : "(optional)"}. It is added to the ticket as a private note.</label>
                    <Textarea id="esc-reason" value={reason} onChange={(e) => setReason(e.target.value)} maxLength={500} className="min-h-[88px]" autoFocus />
                </div>
                {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                <DialogFooter>
                    <Button variant="outline" onClick={() => onOpenChange(false)}>Cancel</Button>
                    <Button disabled={busy} onClick={() => void go()}>{busy ? "Moving…" : direction === "up" ? "Escalate" : "De-escalate"}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/** The buttons of the ticket page: the level, and Escalate and De-escalate for those who may. */
export function EscalationButtons({ ticketId, ticketTitle, level, closed, onChanged, className }: { ticketId: string; ticketTitle?: string; level: number; closed?: boolean; onChanged: (r: EscalationMove) => void; className?: string }) {
    const { summary, canUp, canDown } = useEscalationRights();
    const [dir, setDir] = React.useState<"up" | "down" | null>(null);
    if (!summary.enabled) return null;
    const top = summary.levels.length;
    const up = canUp && !closed && level < top;
    const down = canDown && !closed && level > 1;
    if (!up && !down) return null;
    return (
        <>
            <div className={cn("flex flex-wrap items-center gap-2", className)}>
                {up ? (
                    <Button type="button" variant="outline" className="h-9 gap-1.5" onClick={() => setDir("up")} title={`Move this ticket up to ${summary.levels.find((l) => l.level === level + 1)?.name ?? "the next level"}`}>
                        <ArrowUpCircle className="h-4 w-4" aria-hidden /> Escalate
                    </Button>
                ) : null}
                {down ? (
                    <Button type="button" variant="outline" className="h-9 gap-1.5" onClick={() => setDir("down")} title="Move this ticket back down one level">
                        <ArrowDownCircle className="h-4 w-4" aria-hidden /> De-escalate
                    </Button>
                ) : null}
            </div>
            <EscalateDialog open={dir !== null} onOpenChange={(o) => !o && setDir(null)} ticketId={ticketId} ticketTitle={ticketTitle} direction={dir ?? "up"} level={level} summary={summary} onDone={onChanged} />
        </>
    );
}

/** The ticket page's card: where the ticket is now and every move it made. */
export function EscalationCard({ ticketId, level, levelName, refreshKey, className }: { ticketId: string; level: number; levelName?: string | null; refreshKey?: unknown; className?: string }) {
    const summary = useEscalation();
    const [items, setItems] = React.useState<EscalationEntry[]>([]);
    React.useEffect(() => {
        if (!summary.enabled && level < 2) return;
        let stale = false;
        jfetch<EscalationEntry[]>(`/api/tickets/${encodeURIComponent(ticketId)}/escalations`).then((r) => { if (!stale) setItems(r); }).catch(() => undefined);
        return () => { stale = true; };
    }, [ticketId, summary.enabled, level, refreshKey]);
    if (!summary.enabled && items.length === 0) return null;
    return (
        <div className={cn("rounded-xl border border-border/70 bg-card p-5", className)}>
            <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Escalation</h3>
            <p className="text-sm">
                Level <span className="font-medium">{levelName ?? `L${level}`}</span>
                {summary.levels.length ? <span className="text-muted-foreground"> of {summary.levels.map((l) => l.name).join(" > ")}</span> : null}
            </p>
            {items.length > 0 ? (
                <ul className="mt-3 space-y-2 text-sm">
                    {items.map((e) => (
                        <li key={e.id} className="border-l-2 border-orange-500/60 pl-2">
                            <div>
                                <span className="font-medium">{e.direction === "up" ? "Escalated" : "De-escalated"} {e.fromName} to {e.toName}</span>
                                <span className="text-muted-foreground"> by {e.by ?? "someone"}</span>
                            </div>
                            <div className="text-xs text-muted-foreground">
                                {new Date(e.at).toLocaleString()}
                                {e.toAssignee && e.toAssignee !== e.fromAssignee ? ` · now with ${e.toAssignee}` : ""}
                                {e.fromPriority && e.toPriority && e.fromPriority !== e.toPriority ? ` · priority ${e.fromPriority} to ${e.toPriority}` : ""}
                            </div>
                            {e.reason ? <div className="text-xs">{e.reason}</div> : null}
                        </li>
                    ))}
                </ul>
            ) : (
                <p className="mt-2 text-xs text-muted-foreground">Not escalated yet.</p>
            )}
        </div>
    );
}
