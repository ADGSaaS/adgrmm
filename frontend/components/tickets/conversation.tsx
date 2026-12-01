"use client";

// The conversation of a ticket, shared by the ticket page and the pop-out window: the data hooks, the story in time order
// (replies, private notes, changes) and the box to reply or leave a note in.
import * as React from "react";
import { InsertArticleButton } from "@/components/kb/ticket-kb";
import { type TicketTimer } from "@/lib/use-ticket-timer";
import { clock, formatMinutes, parseDuration } from "@/lib/duration";
import { useMe } from "@/lib/use-me";
import { hasPerm } from "@/lib/permissions";
import { cn } from "@/lib/utils";
import { type RequesterContact } from "@/components/tickets/requester-row";

export type Ticket = {
    id: string;

    ticketNumber?: number | null;
    number?: string | null;

    title: string;
    description?: string | null;

    status: "open" | "resolved" | "closed" | "in_progress" | string;
    priority?: "low" | "normal" | "medium" | "high" | "urgent" | string | null;

    requesterName?: string | null;
    requesterEmail?: string | null;
    /** The customer's own contact who asked (from the customer record). */
    requesterCustomerContactId?: string | null;
    requesterContact?: RequesterContact | null;
    /** The recurring schedule that opened this ticket. */
    recurringId?: string | null;

    assignedTo?: string | null;
    assigneeUserId?: string | null;
    /** The team (user group) the ticket was handed to. It sits beside the person: a team, a person, both or neither. */
    assignedGroupId?: string | null;
    assignedGroupName?: string | null;
    assignedGroupColor?: string | null;
    /** Tags, as stored. */
    tags?: string[];

    customerId?: string | null;
    /** The customer (client) the ticket is for. */
    clientId?: string | null;
    /** The customer has replied since this person last opened the ticket. */
    hasNewReply?: boolean;
    lastCustomerReplyAt?: string | null;
    client?: string | null;
    site?: string | null;
    deviceId?: string | null;

    createdAt?: string | null;
    updatedAt?: string | null;
    dueAt?: string | null;
    collaborators?: string[] | null;
    /** What people saved in the ticket custom fields, by field key. */
    customFields?: Record<string, unknown>;
    /** How far up the ladder the ticket has been escalated (1 = the first level) and what that level is called. */
    escalationLevel?: number;
    escalationLevelName?: string | null;
};

export type Attachment = { id: string; name: string; size?: number; url: string };

export type ActivityMessageOrNote = {
    id: string;
    kind: "message" | "note";
    author: string;
    body: string;
    createdAt: string;
    isInternal?: boolean;
    // some backends send snake_case
    is_internal?: boolean;
    /** A private note left for the next technician: where the ticket was left. */
    isHandoff?: boolean;
    /** The customer wrote this and it arrived by email or the portal. */
    isInbound?: boolean;
    /** For a customer reply: where it came from. */
    via?: "portal" | "email";
    /** Time logged with this reply or note, in seconds. */
    timeWorkedSeconds?: number;
    attachments?: Attachment[];
};

export type ActivityChange = {
    id: string;
    kind: "change";
    createdAt: string;
    actor: string;
    field: "status" | "priority" | "assignee" | "team" | "tags" | "title" | "dueAt" | "collaborators";
    from?: string | null;
    to?: string | null;
};

export type ActivityItem = ActivityMessageOrNote | ActivityChange;

export type CannedResponse = { id: string; title: string; body: string };
export type LinkedTicket = { id: string; number?: string | null; title: string; status: string };
export type HistoryItem = { at: string; who: string; what: string };

const API = process.env.NEXT_PUBLIC_API_BASE || "";

export const fmtWhen = (iso?: string | null) => (iso ? new Date(iso).toLocaleString() : "-");

export function SectionCard(props: React.HTMLAttributes<HTMLDivElement>) {
    return (
        <div
            {...props}
            className={cn("rounded-xl border border-border/70 bg-card p-5 shadow-[0_1px_2px_rgba(0,0,0,0.06),0_8px_24px_-12px_rgba(0,0,0,0.25)] backdrop-blur-sm", props.className)}
        />
    );
}

export async function safeReadErrorMessage(res: Response): Promise<string> {
    try {
        const ct = res.headers.get("content-type") || "";
        if (ct.includes("application/json")) {
            const j = await res.json();
            return String(j?.message ?? j?.error ?? "").trim();
        }
        const t = await res.text();
        return String(t ?? "").trim();
    } catch {
        return "";
    }
}

export function getIsInternal(a: any): boolean {
    return !!(a?.isInternal ?? a?.is_internal ?? a?.internal);
}

export function useTicket(id: string) {
    const [ticket, setTicket] = React.useState<Ticket | null>(null);
    const [loading, setLoading] = React.useState(true);
    const [refreshing, setRefreshing] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    const ticketRef = React.useRef<Ticket | null>(null);
    React.useEffect(() => {
        ticketRef.current = ticket;
    }, [ticket]);

    const fetchTicket = React.useCallback(
        async (opts?: { silent?: boolean }) => {
            const silent = !!opts?.silent;
            const isInitial = ticketRef.current == null;

            try {
                if (isInitial) setLoading(true);
                else if (!silent) setRefreshing(true);

                setError(null);

                const res = await fetch(`${API}/api/tickets/${id}`, { credentials: "include", cache: "no-store" });
                if (!res.ok) throw new Error(`Failed to load ticket (${res.status})`);
                const data: Ticket = await res.json();
                setTicket(data);
            } catch (e: any) {
                setError(e?.message ?? String(e));
            } finally {
                if (isInitial) setLoading(false);
                setRefreshing(false);
            }
        },
        [id]
    );

    React.useEffect(() => {
        fetchTicket();
    }, [fetchTicket]);

    return { ticket, setTicket, loading, refreshing, error, refetch: fetchTicket };
}

export function useTicketExtras(id: string) {
    const [activity, setActivity] = React.useState<ActivityItem[]>([]);
    const [canned, setCanned] = React.useState<CannedResponse[]>([]);
    const [linked, setLinked] = React.useState<LinkedTicket[]>([]);
    const [history, setHistory] = React.useState<HistoryItem[]>([]);
    const [loading, setLoading] = React.useState(true);
    const [refreshing, setRefreshing] = React.useState(false);

    const hasLoadedRef = React.useRef(false);
    const seqRef = React.useRef(0);
    const abortRef = React.useRef<AbortController | null>(null);

    const fetchExtras = React.useCallback(
        async (opts?: { silent?: boolean }) => {
            const silent = !!opts?.silent;
            const isInitial = !hasLoadedRef.current;

            abortRef.current?.abort();
            const ac = new AbortController();
            abortRef.current = ac;

            const mySeq = ++seqRef.current;

            try {
                if (isInitial) setLoading(true);
                else if (!silent) setRefreshing(true);

                const [a, n, c, l, h] = await Promise.all([
                    fetch(`${API}/api/tickets/${id}/activity`, { credentials: "include", cache: "no-store", signal: ac.signal }),
                    fetch(`${API}/api/tickets/${id}/notes`, { credentials: "include", cache: "no-store", signal: ac.signal }),
                    fetch(`${API}/api/tickets/canned-responses`, { credentials: "include", cache: "no-store", signal: ac.signal }),
                    fetch(`${API}/api/tickets/${id}/linked`, { credentials: "include", cache: "no-store", signal: ac.signal }),
                    fetch(`${API}/api/tickets/${id}/history`, { credentials: "include", cache: "no-store", signal: ac.signal }),
                ]);

                if (ac.signal.aborted) return;
                if (mySeq !== seqRef.current) return;

                const combined: ActivityItem[] = [];

                if (a.ok) {
                    try {
                        combined.push(...((await a.json()) as ActivityItem[]));
                    } catch {
                        // ignore
                    }
                }

                if (n.ok) {
                    try {
                        combined.push(...((await n.json()) as ActivityItem[]));
                    } catch {
                        // ignore
                    }
                }

                if (combined.length > 0) {
                    const map = new Map<string, ActivityItem>();
                    for (const item of combined) map.set((item as any)?.id, item);
                    setActivity(Array.from(map.values()));
                }

                if (c.ok) setCanned((await c.json()) as CannedResponse[]);
                if (l.ok) setLinked((await l.json()) as LinkedTicket[]);
                if (h.ok) setHistory((await h.json()) as HistoryItem[]);

                hasLoadedRef.current = true;
            } catch (e: any) {
                if (e?.name === "AbortError") return;
            } finally {
                if (isInitial) setLoading(false);
                setRefreshing(false);
            }
        },
        [id]
    );

    React.useEffect(() => {
        fetchExtras();
        return () => abortRef.current?.abort();
    }, [fetchExtras]);

    return { activity, canned, linked, history, loading, refreshing, refetch: fetchExtras };
}

/* ----------------------------- Conversation ---------------------------- */

export type ConversationItem =
    | { t: "item"; at: string; a: ActivityMessageOrNote; original?: boolean }
    | { t: "change"; at: string; who: string; what: string };

/** One reply, private note, handoff or the original request. What it is, is clear at a glance. */
export function ActivityCard({ a, original }: { a: ActivityMessageOrNote; original?: boolean }) {
    const isNote = !original && (a.kind === "note" || getIsInternal(a));
    const isHandoff = isNote && a.isHandoff === true;
    const isInbound = !original && !isNote && a.isInbound === true;
    return (
        <li
            className={cn(
                "text-sm rounded-lg border p-3",
                original ? "border-border/60 border-l-4 border-l-slate-400/70 bg-card/40"
                    : isHandoff ? "border-orange-500/60 border-l-4 bg-orange-500/15"
                        : isNote ? "border-amber-500/40 border-l-4 bg-amber-500/10"
                            : isInbound ? "border-border/60 border-l-4 border-l-emerald-500/70 bg-card/40"
                                : "border-border/60 border-l-4 border-l-blue-500/70 bg-card/40"
            )}
        >
            <div className="flex items-start gap-3">
                <span className={cn("inline-flex shrink-0 items-center rounded-full px-2 py-0.5 text-xs font-medium",
                    original ? "bg-muted text-muted-foreground"
                        : isNote ? "bg-amber-500/20 text-amber-700 dark:text-amber-200"
                            : isInbound ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-blue-500/15 text-blue-700 dark:text-blue-300")}>
                    {original ? "Original request" : isNote ? "Private note" : isInbound ? (a.via === "portal" ? "Customer reply (portal)" : "Customer reply (email)") : "Reply"}
                </span>
                <div className="flex-1 min-w-0">
                    <div className="text-muted-foreground">
                        {fmtWhen(a.createdAt)} • {a.author}
                        {isNote && <span className="ml-2 text-xs italic">Not sent to the customer</span>}
                        {isHandoff && <span className="ml-2 rounded-full bg-orange-500/25 px-2 py-0.5 text-xs font-medium not-italic text-orange-800 dark:text-orange-200">Handoff</span>}
                        {a.timeWorkedSeconds ? <span className="ml-2 rounded-full bg-emerald-500/15 px-2 py-0.5 text-xs font-medium not-italic text-emerald-700 dark:text-emerald-300">{formatMinutes(a.timeWorkedSeconds / 60)} logged</span> : null}
                    </div>
                    <div className="mt-1 max-w-full overflow-x-auto whitespace-pre-wrap text-foreground [overflow-wrap:anywhere]">{a.body}</div>

                    {Array.isArray(a.attachments) && a.attachments.length > 0 && (
                        <ul className="mt-2 space-y-1">
                            {a.attachments.map((f: Attachment) => (
                                <li key={f.id}>
                                    <a className="break-all underline underline-offset-2 hover:opacity-80" href={f.url} target="_blank" rel="noreferrer">
                                        {f.name}
                                    </a>
                                </li>
                            ))}
                        </ul>
                    )}
                </div>
            </div>
        </li>
    );
}

/** The whole story in time order: the request, what was said to the customer, what was kept private, and what changed. */
export function ConversationPanel({ items, loading, className }: { items: ConversationItem[]; loading: boolean; className?: string }) {
    const [filter, setFilter] = React.useState<"all" | "replies" | "notes" | "changes">("all");
    const scroller = React.useRef<HTMLDivElement | null>(null);

    const counts = React.useMemo(() => {
        const c = { all: items.length, replies: 0, notes: 0, changes: 0 };
        for (const i of items) {
            if (i.t === "change") c.changes++;
            else if (i.original) c.replies += 0;
            else if (i.a.kind === "note" || getIsInternal(i.a)) c.notes++;
            else c.replies++;
        }
        return c;
    }, [items]);

    const shown = React.useMemo(
        () => items.filter((i) => {
            if (filter === "all") return true;
            if (filter === "changes") return i.t === "change";
            if (i.t === "change") return false;
            if (i.original) return filter === "replies";
            const note = i.a.kind === "note" || getIsInternal(i.a);
            return filter === "notes" ? note : !note;
        }),
        [items, filter]
    );

    // Newest at the bottom, next to the composer: start there, and follow new items.
    const last = shown.length ? `${shown[shown.length - 1].t}:${shown[shown.length - 1].at}` : "";
    // On a phone (below sm) the thread has no scroll box of its own: the page scrolls, so there is one clear scroll area. The first time the
    // thread is shown the page goes to its end, where the reply box is.
    const firstShown = React.useRef(true);
    React.useEffect(() => {
        const el = scroller.current;
        if (el) el.scrollTop = el.scrollHeight;
        if (firstShown.current && shown.length && typeof window !== "undefined" && window.matchMedia("(max-width: 639px)").matches) {
            firstShown.current = false;
            // after the reply box below it has been drawn too
            window.setTimeout(() => window.scrollTo({ top: document.documentElement.scrollHeight }), 250);
        }
    }, [last, filter]); // eslint-disable-line react-hooks/exhaustive-deps

    const tabs: Array<[typeof filter, string]> = [["all", "All"], ["replies", "Replies"], ["notes", "Private notes"], ["changes", "Changes"]];
    return (
        <SectionCard className={cn("flex min-h-0 flex-col overflow-hidden max-sm:overflow-visible", className)}>
            <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2">
                <div role="tablist" aria-label="What to show" className="flex max-w-full gap-1 overflow-x-auto rounded-xl border border-border/70 bg-card p-1 text-sm">
                    {tabs.map(([k, label]) => (
                        <button key={k} type="button" role="tab" aria-selected={filter === k} onClick={() => setFilter(k)}
                            className={cn("inline-flex items-center gap-1.5 rounded-lg px-3 py-1 font-medium transition-colors", filter === k ? "bg-primary text-primary-foreground shadow-sm" : "text-muted-foreground hover:bg-accent hover:text-foreground")}>
                            {label}
                            <span className={cn("rounded-full px-1.5 text-[11px] tabular-nums", filter === k ? "bg-primary-foreground/20" : "bg-muted")}>{counts[k]}</span>
                        </button>
                    ))}
                </div>
                <div className="flex items-center gap-3 text-xs text-muted-foreground max-sm:hidden">
                    <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-blue-500/70" aria-hidden /> Reply, sent to the customer</span>
                    <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-amber-500/70" aria-hidden /> Private note</span>
                    <span className="inline-flex items-center gap-1"><span className="h-2.5 w-2.5 rounded-sm bg-orange-500/80" aria-hidden /> Handoff</span>
                </div>
            </div>

            <div ref={scroller} className="min-h-0 flex-1 overflow-auto pr-2 [scrollbar-gutter:stable] max-sm:flex-none max-sm:overflow-visible max-sm:pr-0">
                <ol className="space-y-3">
                    {shown.map((i) =>
                        i.t === "change" ? (
                            <li key={`c:${i.at}:${i.what}`} className="flex items-center gap-2 px-1 text-xs text-muted-foreground">
                                <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-muted-foreground/50" aria-hidden />
                                <span>{i.what} — {i.who} • {fmtWhen(i.at)}</span>
                            </li>
                        ) : (
                            <ActivityCard key={i.a.id} a={i.a} original={i.original} />
                        )
                    )}
                    {shown.length === 0 && <li className="text-sm text-muted-foreground">{loading ? "Loading…" : "Nothing here yet."}</li>}
                </ol>
            </div>
        </SectionCard>
    );
}

/* ----------------------------- Composer ----------------------------- */

export function Composer({
    ticketId,
    ticketStatus,
    canned,
    onSent,
    onStatusChange,
    btnBase,
    btnPrimary,
    btnSecondary,
    timer,
    docked = false,
}: {
    ticketId: string;
    ticketStatus: string;
    canned: CannedResponse[];
    onSent: () => void;
    onStatusChange?: (nextStatus: "open" | "in_progress" | "resolved" | "closed" | string) => void;
    btnBase: string;
    btnPrimary: string;
    btnSecondary: string;
    timer: TicketTimer;
    /** Sits under the conversation: shorter, so the conversation keeps the room. */
    docked?: boolean;
}) {
    const [mode, setMode] = React.useState<"reply" | "note">("reply");
    const [body, setBody] = React.useState("");
    const [attach, setAttach] = React.useState<File[]>([]);
    const [dontEmailCustomer, setDontEmailCustomer] = React.useState(false);
    const [handoff, setHandoff] = React.useState(false);
    // Time spent on what is being sent, logged as a time entry on the ticket.
    const [timeText, setTimeText] = React.useState("");
    const [timeBillable, setTimeBillable] = React.useState(true);
    const [fromTimer, setFromTimer] = React.useState(false);
    const timeMinutes = parseDuration(timeText);
    const timeBad = timeText.trim() !== "" && timeMinutes === null;
    // Typing time in is its own right; without it the Time worked card's timer is the way to log time.
    const canManualTime = hasPerm(useMe().permissions, "tickets.time.manual");
    const [submitting, setSubmitting] = React.useState(false);

    const isClosed = ticketStatus === "closed";

    // The height of the writing box: dragged with the grip above it (or with the arrow keys on it), or opened wide with the
    // expand button, so more of the conversation (or more of the reply) is in view with less scrolling. A dragged height is remembered.
    const minBox = 64;
    const maxBox = () => (typeof window === "undefined" ? 480 : Math.round(window.innerHeight * 0.6));
    const [boxHeight, setBoxHeight] = React.useState<number>(() => {
        try {
            const v = Number(window.localStorage.getItem("adgrmm.ticketReplyHeight"));
            if (Number.isFinite(v) && v >= minBox) return v;
        } catch { /* private window: the default is used */ }
        return docked ? 96 : 150;
    });
    const [expanded, setExpanded] = React.useState(false);
    const dragRef = React.useRef<{ y: number; h: number } | null>(null);
    const clampBox = (h: number) => Math.max(minBox, Math.min(h, maxBox()));
    const rememberBox = (h: number) => {
        try { window.localStorage.setItem("adgrmm.ticketReplyHeight", String(Math.round(h))); } catch { /* not remembered */ }
    };
    const shownHeight = expanded ? clampBox(Math.round((typeof window === "undefined" ? 600 : window.innerHeight) * 0.3)) : clampBox(boxHeight);

    async function pickCanned(id: string) {
        const match = canned.find((c) => c.id === id);
        if (!match) return;

        try {
            const res = await fetch(`${API}/api/tickets/${ticketId}/canned-render`, {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ template: match.body }),
            });

            if (!res.ok) {
                const msg = await safeReadErrorMessage(res);
                throw new Error(msg || `Render failed (${res.status})`);
            }

            const data = await res.json();
            const rendered = typeof data?.rendered === "string" ? data.rendered : match.body;

            setBody((b) => (b ? `${b}\n\n${rendered}` : rendered));
        } catch {
            setBody((b) => (b ? `${b}\n\n${match.body}` : match.body));
        }
    }

    async function uploadFiles(): Promise<{ id: string; url: string; name: string }[]> {
        if (attach.length === 0) return [];
        const form = new FormData();
        attach.forEach((f) => form.append("files", f, f.name));
        const res = await fetch(`${API}/api/tickets/${ticketId}/attachments`, {
            method: "POST",
            credentials: "include",
            body: form,
        });
        if (!res.ok) throw new Error("File upload failed");
        return res.json();
    }

    async function submit(kind: "reply" | "note", submitAs?: "reply" | "reply_and_close" | "reply_and_resolve") {
        if (isClosed) return;
        if (!body.trim() && attach.length === 0) return;
        if (timeBad) { alert("The time is not valid. Use something like 25, 1:30 or 1h 30m, up to 24 hours."); return; }

        setSubmitting(true);
        try {
            const files = await uploadFiles();
            const res = await fetch(`${API}/api/tickets/${ticketId}/${kind}`, {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    body,
                    attachments: files,
                    notifyCustomer: kind === "reply" && !dontEmailCustomer,
                    ...(kind === "note" && handoff ? { handoff: true } : {}),
                    ...(canManualTime && timeMinutes ? { timeMinutes, billable: timeBillable } : {}),
                    submitAs,
                }),
            });
            if (!res.ok) throw new Error(`Submit failed (${res.status})`);
            // The reply is saved either way. Say so when it could not be emailed to the customer.
            if (kind === "reply" && !dontEmailCustomer) {
                const sent = await res.json().catch(() => null);
                if (sent?.emailed && sent.emailed.sent === false && sent.emailed.reason) alert(sent.emailed.reason);
            }

            if (submitAs === "reply_and_resolve") onStatusChange?.("resolved");
            if (submitAs === "reply_and_close") onStatusChange?.("closed");

            setBody("");
            setAttach([]);
            setHandoff(false);
            // The timer's time went out with this reply, so it is not counted twice.
            if (fromTimer && timeMinutes) await timer.discard();
            setTimeText("");
            setFromTimer(false);
            onSent();
        } catch (e) {
            alert((e as any)?.message ?? String(e));
        } finally {
            setSubmitting(false);
        }
    }

    return (
        <SectionCard className={cn("shrink-0 flex flex-col min-h-0 overflow-hidden", expanded ? "max-h-[calc(var(--vvh,100dvh)*0.6)] max-sm:max-h-none" : docked ? "max-h-[calc(var(--vvh,100dvh)*0.42)] max-sm:max-h-none" : "")}>
            <div
                role="separator"
                aria-orientation="horizontal"
                aria-label="Drag up or down to change the size of the reply box"
                aria-valuemin={minBox}
                aria-valuemax={maxBox()}
                aria-valuenow={shownHeight}
                tabIndex={0}
                title="Drag to resize the reply box"
                className="-mt-3 mb-2 flex h-4 shrink-0 cursor-row-resize touch-none items-center justify-center rounded focus:outline-none focus-visible:ring-2 focus-visible:ring-[hsl(var(--primary))]"
                onPointerDown={(e) => {
                    dragRef.current = { y: e.clientY, h: shownHeight };
                    setExpanded(false);
                    e.currentTarget.setPointerCapture(e.pointerId);
                }}
                onPointerMove={(e) => {
                    const d = dragRef.current;
                    if (d) setBoxHeight(clampBox(d.h + (d.y - e.clientY)));
                }}
                onPointerUp={(e) => {
                    if (dragRef.current) rememberBox(clampBox(boxHeight));
                    dragRef.current = null;
                    e.currentTarget.releasePointerCapture(e.pointerId);
                }}
                onKeyDown={(e) => {
                    if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                    e.preventDefault();
                    const next = clampBox(shownHeight + (e.key === "ArrowUp" ? 24 : -24));
                    setExpanded(false);
                    setBoxHeight(next);
                    rememberBox(next);
                }}
            >
                <span className="h-1 w-12 rounded-full bg-muted-foreground/40" aria-hidden />
            </div>
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3 shrink-0">
                <div className="flex items-center gap-2 text-sm">
                    <button
                        type="button"
                        className={cn(
                            "rounded-lg border border-input px-3 py-1",
                            mode === "reply" ? "bg-muted text-foreground" : "bg-card/60 text-muted-foreground hover:bg-accent"
                        )}
                        onClick={() => setMode("reply")}
                        disabled={isClosed}
                    >
                        Reply
                    </button>
                    <button
                        type="button"
                        className={cn(
                            "rounded-lg border border-input px-3 py-1",
                            mode === "note" ? "bg-muted text-amber-700 dark:text-amber-200" : "bg-card/60 text-muted-foreground hover:bg-accent"
                        )}
                        onClick={() => setMode("note")}
                        disabled={isClosed}
                        title="Internal note (technicians only)"
                    >
                        Internal note
                    </button>
                </div>

                <div className="flex items-center gap-2 text-xs text-muted-foreground">
                    <button
                        type="button"
                        className="rounded-lg border border-input px-2 py-1 text-foreground hover:bg-accent"
                        aria-pressed={expanded}
                        title={expanded ? "Make the reply box smaller" : "Make the reply box taller"}
                        onClick={() => setExpanded((v) => !v)}
                    >
                        {expanded ? "Collapse" : "Expand"}
                    </button>
                    {timer.started ? (
                        <span className={cn("tabular-nums", timer.running && "text-emerald-600 dark:text-emerald-300")}>Timer {clock(timer.seconds)}{timer.running ? " running" : " paused"}</span>
                    ) : null}
                </div>
            </div>

            {isClosed && (
                <div className="mb-3 rounded-md border border-amber-700/40 bg-amber-900/10 p-2 text-sm text-amber-700 dark:text-amber-200 shrink-0">
                    This ticket is closed. You can’t add replies or internal notes.
                </div>
            )}

            <div className="flex-1 min-h-0 overflow-auto pr-2 [scrollbar-gutter:stable]">
                <div className="mb-2 flex flex-wrap items-center gap-2">
                    <select
                        className="h-9 rounded-lg border border-input bg-card/60 px-2 text-sm text-foreground"
                        onChange={(e) => pickCanned(e.currentTarget.value)}
                        defaultValue=""
                        title="Canned responses"
                        disabled={isClosed}
                    >
                        <option value="" disabled>
                            Select a canned response…
                        </option>
                        {canned.map((c) => (
                            <option key={c.id} value={c.id}>
                                {c.title}
                            </option>
                        ))}
                    </select>

                    <InsertArticleButton disabled={isClosed} onInsert={(t) => setBody((b) => (b ? `${b}

${t}` : t))} />

                    <label className={cn("ml-auto inline-flex cursor-pointer items-center gap-2 text-sm", isClosed && "opacity-50 cursor-not-allowed")}>
                        <input
                            type="file"
                            multiple
                            className="hidden"
                            disabled={isClosed}
                            onChange={(e) => setAttach(Array.from(e.currentTarget.files ?? []))}
                        />
                        <span className="rounded-lg border border-input px-3 py-1 text-foreground hover:bg-accent">Add file</span>
                        {attach.length > 0 ? (
                            <span className="text-xs text-muted-foreground tabular-nums">{attach.length} file(s)</span>
                        ) : (
                            <span className="text-xs text-muted-foreground tabular-nums opacity-0">0 file(s)</span>
                        )}
                    </label>
                </div>

                {canManualTime && (
                <div className="mb-2 flex flex-wrap items-center gap-2 text-sm">
                    <span className="text-xs font-medium text-muted-foreground">Time on this {mode === "note" ? "note" : "reply"}</span>
                    <input
                        aria-label="Time spent on this"
                        aria-invalid={timeBad}
                        className={cn("h-8 w-28 rounded-lg border bg-card/60 px-2 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-[hsl(var(--primary))]", timeBad ? "border-destructive" : "border-input")}
                        placeholder="25, 1:30, 1h"
                        value={timeText}
                        disabled={isClosed}
                        onChange={(e) => { setTimeText(e.currentTarget.value); setFromTimer(false); }}
                    />
                    {timer.started && (
                        <button
                            type="button"
                            className="rounded-lg border border-input px-2 py-1 text-xs text-foreground hover:bg-accent disabled:opacity-50"
                            disabled={isClosed}
                            onClick={() => { setTimeText(String(Math.max(1, Math.ceil(timer.seconds / 60)))); setFromTimer(true); }}
                            title="Use what the timer has counted, and clear the timer when this is sent"
                        >
                            Use timer ({formatMinutes(Math.max(1, Math.ceil(timer.seconds / 60)))})
                        </button>
                    )}
                    <label className="flex items-center gap-1.5 text-xs text-muted-foreground">
                        <input type="checkbox" checked={timeBillable} onChange={(e) => setTimeBillable(e.currentTarget.checked)} disabled={isClosed} /> Billable
                    </label>
                    <span className={cn("min-h-4 text-xs", timeBad ? "text-destructive" : "text-muted-foreground")}>
                        {timeBad ? "Not a valid time" : timeMinutes ? `Will log ${formatMinutes(timeMinutes)}` : ""}
                    </span>
                </div>
                )}

                <textarea
                    style={{ height: shownHeight }}
                    className={cn("w-full resize-none rounded-lg border border-input bg-card/60 p-3 text-sm text-foreground placeholder:text-muted-foreground focus:outline-none focus:ring-2 focus:ring-[hsl(var(--primary))] disabled:opacity-50")}
                    placeholder={mode === "note" ? "Type an internal note (technicians only)…" : "Type your reply…"}
                    value={body}
                    onChange={(e) => setBody(e.currentTarget.value)}
                    disabled={isClosed}
                />

                <div className="mt-3 grid gap-3 md:grid-cols-2">
                    <div className="space-y-2 text-sm">
                        {mode === "note" && (
                            <label className="flex items-start gap-2">
                                <input type="checkbox" className="mt-1" checked={handoff} onChange={(e) => setHandoff(e.currentTarget.checked)} disabled={isClosed} />
                                <span>
                                    <span className="font-medium">Handoff note</span>
                                    <span className="block text-xs text-muted-foreground">Leaving for the day or passing it on. It is pinned at the top for the next technician, and the customer never sees it.</span>
                                </span>
                            </label>
                        )}
                        {mode === "reply" && (
                            <label className="flex items-center gap-2">
                                <input
                                    type="checkbox"
                                    checked={dontEmailCustomer}
                                    onChange={(e) => setDontEmailCustomer(e.currentTarget.checked)}
                                    disabled={isClosed}
                                />
                                Don’t send email notification of this reply to the customer
                            </label>
                        )}
                        {mode === "note" && <div className="text-xs text-amber-700 dark:text-amber-200/90">Internal notes are visible to technicians only.</div>}
                    </div>

                    <div className="flex flex-wrap items-center justify-end gap-2">
                        {mode === "note" ? (
                            <button
                                className={cn(btnBase, "h-9 px-3 text-sm disabled:opacity-50", "bg-muted hover:bg-accent text-foreground")}
                                disabled={submitting || isClosed}
                                onClick={() => submit("note")}
                            >
                                Add internal note
                            </button>
                        ) : (
                            <>
                                <button className={cn(btnBase, btnSecondary, "h-9 px-3 text-sm disabled:opacity-50")} disabled={submitting || isClosed} onClick={() => submit("reply")}>
                                    Submit reply
                                </button>
                                <button className={cn(btnBase, btnPrimary, "h-9 px-3 text-sm disabled:opacity-50")} disabled={submitting || isClosed} onClick={() => submit("reply", "reply_and_resolve")}>
                                    Submit & Resolve
                                </button>
                                <button className={cn(btnBase, btnPrimary, "h-9 px-3 text-sm disabled:opacity-50")} disabled={submitting || isClosed} onClick={() => submit("reply", "reply_and_close")}>
                                    Submit & Close
                                </button>
                            </>
                        )}
                    </div>
                </div>
            </div>
        </SectionCard>
    );
}

/** The whole story in time order: the original request, replies, private notes and changes. */
export function buildConversation(ticket: Ticket | null, activity: ActivityItem[], history: HistoryItem[]): ConversationItem[] {
    const list: ConversationItem[] = [];
    if (ticket?.description) {
        list.push({
            t: "item", at: ticket.createdAt ?? "", original: true,
            a: { id: "original-request", kind: "message", author: ticket.requesterName ?? ticket.requesterEmail ?? "Requester", body: ticket.description, createdAt: ticket.createdAt ?? "", isInternal: false },
        });
    }
    for (const a of activity) if (a.kind === "message" || a.kind === "note") list.push({ t: "item", at: a.createdAt, a });
    for (const h of history) list.push({ t: "change", at: h.at, who: h.who, what: h.what });
    return list.sort((x, y) => new Date(x.at).getTime() - new Date(y.at).getTime());
}
