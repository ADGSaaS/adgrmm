"use client";

import * as React from "react";
import { TicketTimeCard } from "@/components/tickets/ticket-time-card";
import { InsertArticleButton, TicketKbCard } from "@/components/kb/ticket-kb";
import { ServiceDeskCard } from "@/components/tickets/service-desk-card";
import { TicketVisitsCard } from "@/components/schedule/ticket-visits";
import { TicketSurveyCard } from "@/components/surveys/ticket-survey-cards";
import { useTicketTimer, type TicketTimer } from "@/lib/use-ticket-timer";
import { clock, formatMinutes, parseDuration } from "@/lib/duration";
import { useMe } from "@/lib/use-me";
import { hasPerm } from "@/lib/permissions";
import LinksPanel from "@/components/itdocs/links-panel";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { cn } from "@/lib/utils";
import { StatusPill, PriorityPill } from "@/components/pills";
import { ExternalLink } from "lucide-react";
import {
    Dialog,
    DialogContent,
    DialogDescription,
    DialogFooter,
    DialogHeader,
    DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { TicketCustomFieldsCard } from "@/components/tickets/ticket-custom-fields";
import { TicketDevicesCard } from "@/components/tickets/ticket-devices-card";
import { RequesterRow } from "@/components/tickets/requester-row";
import { EscalationButtons, EscalationCard, LevelBadge } from "@/components/tickets/escalation";
import { TagEditor, TeamBadge, useTagCatalog, useTeams } from "@/components/tickets/team-bits";
import { type Ticket, type ActivityMessageOrNote, type ActivityItem, type CannedResponse, type LinkedTicket, type HistoryItem, type ConversationItem, type Attachment, SectionCard, ActivityCard, fmtWhen, getIsInternal, safeReadErrorMessage, useTicket, useTicketExtras, ConversationPanel, Composer } from "@/components/tickets/conversation";

/* -------------------------------- Types -------------------------------- */



type SearchTicket = {
    id: string;
    title: string;
    status: string;
    ticketNumber?: number | null;
    number?: string | null;
};

/* ----------------------------- Helpers --------------------------------- */

const API = process.env.NEXT_PUBLIC_API_BASE || "";

const shortId = (s: string) => String(s || "").slice(0, 8);

function getDisplayTicketNumber(t: Ticket): string {
    const tn = (t as any)?.ticketNumber;
    if (typeof tn === "number" && Number.isFinite(tn)) return String(tn);
    const n = t.number;
    if (typeof n === "string" && n.trim()) return n.trim();
    return shortId(t.id);
}


function safeText(v: unknown) {
    return typeof v === "string" ? v : "";
}



/* ----------------------------- Data hooks ------------------------------ */


/* ------------------------ Options (dropdown data) ---------------------- */

type Option = { value: string; label: string };

function useOptions(candidates: string[], mapper: (item: any) => Option | null) {
    const [options, setOptions] = React.useState<Option[]>([]);
    const [loading, setLoading] = React.useState(true);

    React.useEffect(() => {
        let cancelled = false;
        (async () => {
            setLoading(true);
            try {
                for (const path of candidates) {
                    try {
                        const res = await fetch(`${API}${path}`, { credentials: "include" });
                        if (!res.ok) continue;
                        const data = await res.json();
                        const arr: any[] = Array.isArray(data) ? data : Array.isArray(data?.items) ? data.items : [];
                        const mapped = arr
                            .map(mapper)
                            .filter((x): x is Option => !!x)
                            .filter((x, i, a) => a.findIndex((y) => y.value === x.value) === i);
                        if (!cancelled) setOptions(mapped);
                        break;
                    } catch {
                        // try next
                    }
                }
            } finally {
                if (!cancelled) setLoading(false);
            }
        })();
        return () => {
            cancelled = true;
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [candidates.join("|")]);

    return { options, loading };
}

const userMapper = (u: any): Option | null => {
    const id = safeText(u?.id).trim();
    const label = safeText(u?.name || u?.fullName || u?.email || u?.username || id).trim();
    if (!id || !label) return null;
    return { value: id, label };
};

// Customers are chosen by id, so the ticket stays with the right customer even if it is renamed.
const clientMapper = (c: any): Option | null => {
    const label = safeText(c?.name || c?.title || c?.displayName || c?.company).trim();
    const id = safeText(c?.key || c?.id).trim();
    if (!label || !id) return null;
    return { value: id, label };
};

const siteMapper = (s: any): Option | null => {
    const label = safeText(s?.name || s?.title || s?.label || s?.id).trim();
    if (!label) return null;
    return { value: label, label };
};

const PRIORITY_OPTIONS: Option[] = [
    { value: "low", label: "Low" },
    { value: "medium", label: "Normal" },
    { value: "high", label: "High" },
    { value: "urgent", label: "Urgent" },
];

/* ------------------------ Inline editable SELECT ----------------------- */

function EditableSelectRow({
    label,
    value,
    placeholder,
    options,
    saving,
    onSave,
    displayValue,
}: {
    label: string;
    value?: string | null;
    placeholder: string;
    options: Option[];
    saving?: boolean;
    onSave: (v: string | null) => Promise<void> | void;
    displayValue?: string;
}) {
    const [editing, setEditing] = React.useState(false);
    const [draft, setDraft] = React.useState(value ?? "");
    const [pending, setPending] = React.useState(false);

    React.useEffect(() => {
        setDraft(value ?? "");
    }, [value]);

    const hasValue = !!(value && value.toString().trim());
    const labelForValue = displayValue ?? (hasValue ? options.find((o) => o.value === value)?.label ?? value : "");

    return (
        <div>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="mt-1">
                {!editing ? (
                    hasValue ? (
                        <button
                            className="font-medium text-foreground hover:underline underline-offset-2"
                            onClick={() => setEditing(true)}
                            title={`Edit ${label.toLowerCase()}`}
                        >
                            {labelForValue}
                        </button>
                    ) : (
                        <button
                            className="text-xs rounded-lg border border-input px-2 py-1 text-foreground/80 hover:bg-accent"
                            onClick={() => setEditing(true)}
                            title={`Set ${label.toLowerCase()}`}
                        >
                            + {placeholder}
                        </button>
                    )
                ) : (
                    <div className="flex items-center gap-2">
                        <select
                            className="h-8 w-full rounded-lg border border-input bg-card/60 px-2 text-sm text-foreground"
                            value={draft}
                            onChange={(e) => setDraft(e.currentTarget.value)}
                        >
                            <option value="">{placeholder}</option>
                            {options.map((opt) => (
                                <option key={opt.value} value={opt.value}>
                                    {opt.label}
                                </option>
                            ))}
                        </select>
                        <button
                            disabled={pending || saving}
                            className="inline-flex h-8 items-center rounded-lg border border-input px-2 text-xs text-foreground hover:bg-accent disabled:opacity-50"
                            onClick={async () => {
                                try {
                                    setPending(true);
                                    await onSave(draft.trim() ? draft : null);
                                    setEditing(false);
                                } finally {
                                    setPending(false);
                                }
                            }}
                        >
                            Save
                        </button>
                        <button
                            className="inline-flex h-8 items-center rounded-lg border border-input px-2 text-xs text-foreground hover:bg-accent"
                            onClick={() => {
                                setDraft(value ?? "");
                                setEditing(false);
                            }}
                        >
                            Cancel
                        </button>
                    </div>
                )}
            </dd>
        </div>
    );
}

/* ------------------------- Link Ticket Modal -------------------------- */

function TicketLinkModal({
    open,
    onOpenChange,
    currentTicketId,
    onLinked,
    btnBase,
    btnSecondary,
}: {
    open: boolean;
    onOpenChange: (v: boolean) => void;
    currentTicketId: string;
    onLinked: () => void;
    btnBase: string;
    btnSecondary: string;
}) {
    const [q, setQ] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [results, setResults] = React.useState<SearchTicket[]>([]);
    const [err, setErr] = React.useState<string | null>(null);

    React.useEffect(() => {
        if (!open) {
            setQ("");
            setResults([]);
            setErr(null);
            setBusy(false);
        }
    }, [open]);

    React.useEffect(() => {
        if (!open) return;
        const needle = q.trim();
        if (!needle) {
            setResults([]);
            setErr(null);
            return;
        }

        let cancelled = false;
        const t = window.setTimeout(async () => {
            try {
                setBusy(true);
                setErr(null);

                const params = new URLSearchParams();
                params.set("search", needle);
                params.set("pageSize", "20");

                const res = await fetch(`${API}/api/tickets?${params.toString()}`, { credentials: "include" });
                if (!res.ok) throw new Error(`Search failed (${res.status})`);

                const raw = await res.json();
                const arr: any[] = Array.isArray(raw) ? raw : Array.isArray(raw?.items) ? raw.items : [];

                const mapped: SearchTicket[] = arr
                    .map((t: any) => ({
                        id: String(t?.id ?? ""),
                        title: String(t?.title ?? ""),
                        status: String(t?.status ?? ""),
                        ticketNumber: t?.ticketNumber !== undefined && t?.ticketNumber !== null ? Number(t.ticketNumber) : null,
                        number: t?.number ?? null,
                    }))
                    .filter((t) => t.id && t.title)
                    .filter((t) => t.id !== currentTicketId);

                if (!cancelled) setResults(mapped);
            } catch (e: any) {
                if (!cancelled) {
                    setErr(e?.message ?? String(e));
                    setResults([]);
                }
            } finally {
                if (!cancelled) setBusy(false);
            }
        }, 250);

        return () => {
            cancelled = true;
            clearTimeout(t);
        };
    }, [open, q, currentTicketId]);

    async function linkTicket(target: SearchTicket) {
        if (!target?.id) return;
        setBusy(true);
        setErr(null);
        try {
            const res = await fetch(`${API}/api/tickets/${currentTicketId}/linked`, {
                method: "POST",
                credentials: "include",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ linkedId: target.id }),
            });

            if (!res.ok) {
                const msg = await safeReadErrorMessage(res);
                throw new Error(msg || `Link failed (${res.status})`);
            }

            onOpenChange(false);
            onLinked();
        } catch (e: any) {
            setErr(e?.message ?? String(e));
        } finally {
            setBusy(false);
        }
    }

    return (
        <Dialog open={open} onOpenChange={onOpenChange}>
            <DialogContent className="sm:max-w-[680px]">
                <DialogHeader>
                    <DialogTitle>Link a ticket</DialogTitle>
                    <DialogDescription>
                        Type a ticket number, title, or the first 8 characters of a ticket UUID, then click the ticket to link it.
                    </DialogDescription>
                </DialogHeader>

                <div className="space-y-3">
                    <Input
                        value={q}
                        onChange={(e) => setQ(e.target.value)}
                        placeholder="Example: 1234  |  printer  |  d45157b8"
                        autoFocus
                    />

                    {err && (
                        <div className="rounded-md border border-red-700/40 bg-red-900/10 p-2 text-sm text-red-600 dark:text-red-300">{err}</div>
                    )}

                    <div className="max-h-[340px] overflow-auto rounded-md border border-border [scrollbar-gutter:stable]">
                        {busy && <div className="p-3 text-sm text-muted-foreground">Searching…</div>}

                        {!busy && q.trim() && results.length === 0 && <div className="p-3 text-sm text-muted-foreground">No matches.</div>}

                        {!busy && results.length > 0 && (
                            <ul className="divide-y divide-border">
                                {results.map((t) => {
                                    const displayNum =
                                        t.ticketNumber !== null && t.ticketNumber !== undefined ? String(t.ticketNumber) : t.number ?? shortId(t.id);

                                    return (
                                        <li key={t.id}>
                                            <button
                                                type="button"
                                                className={cn(
                                                    "w-full text-left p-3 hover:bg-accent/60 transition-colors",
                                                    "flex items-start justify-between gap-3"
                                                )}
                                                onClick={() => linkTicket(t)}
                                                disabled={busy}
                                                title="Click to link this ticket"
                                            >
                                                <div className="min-w-0">
                                                    <div className="text-sm text-foreground truncate">
                                                        <span className="font-semibold">#{displayNum}</span>{" "}
                                                        <span className="text-foreground/80">—</span>{" "}
                                                        <span>{t.title}</span>
                                                    </div>
                                                    <div className="mt-1 text-xs text-muted-foreground">
                                                        UUID: <span className="font-mono">{shortId(t.id)}</span>
                                                    </div>
                                                </div>
                                                <div className="shrink-0">
                                                    <StatusPill value={t.status} />
                                                </div>
                                            </button>
                                        </li>
                                    );
                                })}
                            </ul>
                        )}

                        {!q.trim() && <div className="p-3 text-sm text-muted-foreground">Start typing to search…</div>}
                    </div>
                </div>

                <DialogFooter>
                    <button type="button" className={cn(btnBase, btnSecondary, "h-9 px-3 text-sm")} onClick={() => onOpenChange(false)} disabled={busy}>
                        Close
                    </button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}

/* -------------------------- Small presentational ------------------------- */

function MetaRow({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="font-medium text-foreground">{children}</dd>
        </div>
    );
}

function SmallBtn(props: React.ButtonHTMLAttributes<HTMLButtonElement> & { className?: string }) {
    return (
        <button
            {...props}
            className={cn("inline-flex h-8 items-center rounded-md px-2 text-xs transition-colors", props.className)}
        />
    );
}

function ListPanel({
    title,
    count,
    badgeLabel,
    badgeClassName,
    items,
    emptyText,
    className,
}: {
    title: string;
    count: number;
    badgeLabel: string;
    badgeClassName: string;
    items: ActivityMessageOrNote[];
    emptyText: string;
    className?: string;
}) {
    return (
        <SectionCard className={cn("flex min-w-0 flex-col", className)}>
            <div className="mb-3 flex items-center justify-between shrink-0">
                <h2 className="text-base font-semibold text-foreground">{title}</h2>
                <span className="text-xs text-muted-foreground">{count} item(s)</span>
            </div>

            <div className="min-w-0 overflow-x-auto">
                <ol className="space-y-4">
                    {items.map((a) => (
                        <ActivityCard key={a.id} a={a} />
                    ))}

                    {items.length === 0 && <li className="text-sm text-muted-foreground">{emptyText}</li>}
                </ol>
            </div>
        </SectionCard>
    );
}

function TicketHistoryPanel({ history, className }: { history: HistoryItem[]; className?: string }) {
    const sorted = React.useMemo(
        () => history.slice().sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime()),
        [history]
    );

    return (
        <SectionCard className={cn("flex min-w-0 flex-col", className)}>
            <h3 className="mb-3 text-base font-semibold text-foreground shrink-0">Ticket History</h3>
            <div className="min-w-0 overflow-x-auto">
                <ul className="space-y-2 text-sm">
                    {sorted.map((h, i) => (
                        <li key={`${h.at}-${i}`}>
                            <div className="text-muted-foreground">{fmtWhen(h.at)}</div>
                            <div className="text-foreground">
                                {h.what} — {h.who}
                            </div>
                        </li>
                    ))}
                    {sorted.length === 0 && <li className="text-muted-foreground">No history entries.</li>}
                </ul>
            </div>
        </SectionCard>
    );
}


/* -------------------------------- Page --------------------------------- */

export default function TicketDetailPage() {
    const { id } = useParams<{ id: string }>();
    const router = useRouter();

    const { ticket, setTicket, loading, refreshing, error, refetch } = useTicket(id);
    const extras = useTicketExtras(id);

    const users = useOptions(["/api/users"], userMapper);
    const teamList = useTeams();
    const tagCatalog = useTagCatalog();
    const me = useMe();
    const clients = useOptions(["/api/customers"], clientMapper);
    const sites = useOptions(["/api/sites", "/api/locations"], siteMapper);

    const btnBase =
        "font-semibold rounded-md transition-all duration-150 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-background inline-flex items-center justify-center";
    const btnPrimary =
        "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] hover:bg-[hsl(var(--primary))]/90 focus:ring-[hsl(var(--primary))]";
    const btnSecondary = "bg-muted hover:bg-accent text-foreground focus:ring-ring";

    const [savingField, setSavingField] = React.useState<string | null>(null);
    const canEditFields = hasPerm(me.permissions, "tickets.write");
    const [linkModalOpen, setLinkModalOpen] = React.useState(false);

    const isResolvedOrClosed = ticket?.status === "resolved" || ticket?.status === "closed";
    const isClosed = ticket?.status === "closed";

    // ---- New replies from the customer ----
    // Opening the ticket says so when the customer replied since it was last opened, and marks it seen. While it stays open,
    // the replies are checked every 20 seconds and a new one is announced.
    const [notice, setNotice] = React.useState<string | null>(null);
    const markedFor = React.useRef<string | null>(null);
    const seenInbound = React.useRef<number | null>(null);
    const markRead = React.useCallback((ticketId: string) => {
        void fetch(`${API}/api/tickets/${ticketId}/read`, { method: "POST", credentials: "include" }).catch(() => undefined);
    }, []);
    React.useEffect(() => {
        if (!ticket || markedFor.current === ticket.id) return;
        markedFor.current = ticket.id;
        if (ticket.hasNewReply) setNotice(`The customer replied${ticket.lastCustomerReplyAt ? ` (${fmtWhen(ticket.lastCustomerReplyAt)})` : ""} since you last opened this ticket.`);
        markRead(ticket.id);
    }, [ticket, markRead]);
    const inboundCount = React.useMemo(() => extras.activity.filter((a) => a.kind === "message" && (a as ActivityMessageOrNote).isInbound === true).length, [extras.activity]);
    React.useEffect(() => {
        if (extras.loading || !ticket) return;
        if (seenInbound.current !== null && inboundCount > seenInbound.current) {
            setNotice("The customer just replied.");
            markRead(ticket.id);
        }
        seenInbound.current = inboundCount;
    }, [inboundCount, extras.loading, ticket, markRead]);
    const refetchExtras = extras.refetch;
    React.useEffect(() => {
        const t = setInterval(() => {
            if (document.visibilityState === "visible") void refetchExtras({ silent: true });
        }, 20_000);
        return () => clearInterval(t);
    }, [refetchExtras]);

    // The stopwatch lives on the server and is started on purpose (see the Time worked card).
    const timer = useTicketTimer(ticket?.id);
    const [timeTick, setTimeTick] = React.useState(0);

    const replies = React.useMemo(() => {
        const items = extras.activity.filter((a): a is ActivityMessageOrNote => a.kind === "message" || a.kind === "note");
        return items
            .filter((a) => a.kind === "message" && !getIsInternal(a))
            .slice()
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    }, [extras.activity]);

    const notes = React.useMemo(() => {
        const items = extras.activity.filter((a): a is ActivityMessageOrNote => a.kind === "message" || a.kind === "note");
        return items
            .filter((a) => a.kind === "note" || getIsInternal(a))
            .slice()
            .sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime());
    }, [extras.activity]);

    // Replies and private notes together, newest first, so what was said to the customer and what was kept private read as one story.
    const timeline = React.useMemo(
        () => [...replies, ...notes].sort((a, b) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()),
        [replies, notes]
    );
    // The whole story in time order: the original request, replies, private notes and changes.
    const conversation = React.useMemo<ConversationItem[]>(() => {
        const list: ConversationItem[] = [];
        if (ticket?.description) {
            list.push({
                t: "item", at: ticket.createdAt ?? "", original: true,
                a: { id: "original-request", kind: "message", author: ticket.requesterName ?? ticket.requesterEmail ?? "Requester", body: ticket.description, createdAt: ticket.createdAt ?? "", isInternal: false },
            });
        }
        for (const a of timeline) list.push({ t: "item", at: a.createdAt, a });
        for (const h of extras.history) list.push({ t: "change", at: h.at, who: h.who, what: h.what });
        return list.sort((x, y) => new Date(x.at).getTime() - new Date(y.at).getTime());
    }, [ticket, timeline, extras.history]);
    // The handoff note stays up top until someone adds anything after it: that is the next technician picking it up.
    const latestHandoff = timeline.length > 0 && timeline[0].kind === "note" && timeline[0].isHandoff === true ? timeline[0] : null;

    /** After something changed the ticket from another card (devices, the contact who asked). */
    const refreshTicket = React.useCallback(async () => {
        await refetch({ silent: true });
        await extras.refetch({ silent: true });
    }, [refetch, extras]);

    async function patchTicket(body: Partial<Ticket>, fieldName?: string) {
        if (!ticket) return;
        if (fieldName) setSavingField(fieldName);

        setTicket({ ...ticket, ...body });

        const res = await fetch(`${API}/api/tickets/${id}`, {
            method: "PATCH",
            credentials: "include",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        });

        if (!res.ok) {
            await refetch({ silent: false });
        }

        await extras.refetch({ silent: true });

        if (fieldName) setSavingField(null);
    }

    /** The person picks the ticket up. The team it was handed to stays on it. */
    const assignToMe = () => (me.user?.id ? patchTicket({ assigneeUserId: me.user.id }, "assigneeUserId") : undefined);
    const teamOptions = teamList.teams.map((g) => ({ value: g.id, label: g.name }));
    const teamRow = ticket ? (
        <div>
            <EditableSelectRow
                label="Team"
                value={ticket.assignedGroupId ?? ""}
                placeholder="Assign to a team"
                options={teamOptions}
                saving={savingField === "assignedGroupId"}
                onSave={(v) => patchTicket({ assignedGroupId: v }, "assignedGroupId")}
                displayValue={ticket.assignedGroupId ? `${ticket.assignedGroupName ?? "Team"}${ticket.assigneeUserId ? "" : " (unassigned)"}` : undefined}
            />
            {ticket.assignedGroupId && !ticket.assigneeUserId ? <p className="mt-1 text-xs text-muted-foreground">Nobody in the team has picked this up yet.</p> : null}
        </div>
    ) : null;
    const assignMeButton = ticket && canEditFields && me.user?.id && ticket.assigneeUserId !== me.user.id ? (
        <button type="button" disabled={savingField === "assigneeUserId"} className="mt-1 inline-flex h-7 items-center rounded-lg border border-input px-2 text-xs text-foreground hover:bg-accent disabled:opacity-50" onClick={() => void assignToMe()}>
            Assign to me
        </button>
    ) : null;
    const tagsRow = ticket ? (
        <div>
            <dt className="text-muted-foreground">Tags</dt>
            <dd className="mt-1">
                <TagEditor
                    idPrefix={`ticket-tags-${ticket.id}`}
                    value={ticket.tags ?? []}
                    catalog={tagCatalog}
                    disabled={!canEditFields}
                    onChange={async (next) => {
                        const res = await fetch(`${API}/api/tickets/${ticket.id}/tags`, { method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ tags: next }) });
                        if (!res.ok) throw new Error(await safeReadErrorMessage(res));
                        const out = await res.json().catch(() => null);
                        setTicket({ ...ticket, tags: Array.isArray(out?.tags) ? out.tags : next });
                        void tagCatalog.reload();
                        await extras.refetch({ silent: true });
                    }}
                />
            </dd>
        </div>
    ) : null;

    /** The conversation in a window of its own, to keep beside the work. The same window is reused for the same ticket. */
    const openPopout = () => {
        const url = `/tickets/${encodeURIComponent(id)}/popout`;
        // A phone has no windows to size: it opens a new tab. If the browser blocks that, the same tab goes there (it has a Back to ticket button).
        const phone = window.matchMedia("(max-width: 767px)").matches;
        const w = phone ? window.open(url, `adg-ticket-${id}`) : window.open(url, `adg-ticket-${id}`, "popup=yes,width=560,height=760,resizable=yes,scrollbars=yes");
        if (w) w.focus();
        else router.push(url);
    };

    const markResolved = () => {
        if (!ticket || isResolvedOrClosed) return;
        return patchTicket({ status: "resolved" });
    };
    const markClosed = () => {
        if (!ticket || isResolvedOrClosed) return;
        return patchTicket({ status: "closed" });
    };
    const reopen = () => {
        if (!ticket) return;
        return patchTicket({ status: "open" });
    };

    // Mobile tabs: one scrollable “section” at a time (no full-page scrollbars)
    const [mobileTab, setMobileTab] = React.useState<"replies" | "notes" | "history" | "details" | "linked">("replies");

    const mobileTabs: Array<{ key: typeof mobileTab; label: string }> = [
        { key: "replies", label: "Replies" },
        { key: "notes", label: "Internal Notes" },
        { key: "history", label: "History" },
        { key: "details", label: "Details" },
        { key: "linked", label: "Linked" },
    ];

    return (
        <div className="page-frame flex min-h-dvh flex-col bg-transparent p-4 text-foreground sm:p-6 lg:h-[100dvh] lg:overflow-hidden lg:px-8">
            <header className="mb-4 sm:mb-5 flex items-center justify-between shrink-0 gap-3">
                <div className="flex items-center gap-2 text-sm text-muted-foreground min-w-0">
                    <Link href="/tickets" className="hover:underline underline-offset-2 shrink-0">
                        Tickets
                    </Link>
                    <span className="shrink-0">/</span>
                    <span className="truncate text-foreground">{ticket?.title ?? shortId(id)}</span>
                    {refreshing ? <span className="text-xs text-muted-foreground shrink-0">(refreshing)</span> : null}
                </div>

                <div className="flex items-center gap-2 shrink-0">
                    <button
                        className={cn(btnBase, btnSecondary, "px-3 sm:px-4 py-1.5 text-sm")}
                        onClick={() => {
                            refetch({ silent: false });
                            extras.refetch({ silent: false });
                        }}
                        title="Refresh"
                    >
                        Refresh
                    </button>
                    <button
                        className={cn(btnBase, btnPrimary, "px-3 sm:px-4 py-1.5 text-sm")}
                        onClick={() => router.push("/tickets")}
                    >
                        Back
                    </button>
                </div>
            </header>

            {notice ? (
                <div role="status" className="fixed right-4 top-16 z-50 flex max-w-sm items-start gap-3 rounded-lg border border-emerald-500/50 bg-card p-3 text-sm shadow-lg">
                    <span className="mt-1 h-2 w-2 shrink-0 rounded-full bg-emerald-500" aria-hidden />
                    <span className="flex-1">{notice}</span>
                    <button type="button" className="text-xs text-muted-foreground underline" onClick={() => setNotice(null)}>Dismiss</button>
                </div>
            ) : null}

            <div className="flex-1 lg:min-h-0 lg:overflow-hidden">
                {loading && <SectionCard className="text-sm text-foreground/80">Loading…</SectionCard>}

                {error && <SectionCard className="text-sm border-red-700/30 bg-red-900/10 text-red-600 dark:text-red-300">{error}</SectionCard>}

                {ticket && (
                    <>
                        {/* ============================ DESKTOP (lg+) ============================ */}
                        <div className="hidden h-full min-h-0 gap-5 overflow-hidden lg:grid lg:grid-cols-[minmax(0,1fr)_340px]">
                            {/* The conversation */}
                            <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden">
                                <SectionCard className="shrink-0">
                                    <div className="flex flex-wrap items-start justify-between gap-3">
                                        <div className="min-w-0">
                                            <div className="text-xs text-muted-foreground"># {getDisplayTicketNumber(ticket)}</div>
                                            <h1 className="text-xl font-semibold tracking-tight text-foreground">{ticket.title}</h1>
                                            <div className="mt-2 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                                                <StatusPill value={ticket.status} />
                                                <PriorityPill value={ticket.priority} />
                                                <LevelBadge level={ticket.escalationLevel} name={ticket.escalationLevelName} />
                                                <span>{ticket.requesterName ?? ticket.requesterEmail ?? "No requester"}</span>
                                                {ticket.clientId ? <span>• {clients.options.find((o) => o.value === ticket.clientId)?.label ?? "Customer"}</span> : null}
                                                {ticket.dueAt ? <span>• Due {fmtWhen(ticket.dueAt)}</span> : null}
                                            </div>
                                        </div>

                                        <div className="flex flex-wrap items-center gap-2">
                                            <button
                                                type="button"
                                                className={cn(btnBase, btnSecondary, "h-9 px-3 text-sm")}
                                                onClick={openPopout}
                                                title="Open this conversation in its own window"
                                            >
                                                Pop out
                                            </button>
                                            <EscalationButtons ticketId={ticket.id} ticketTitle={ticket.title} level={ticket.escalationLevel ?? 1} closed={isResolvedOrClosed} onChanged={refreshTicket} />
                                            {ticket.status !== "resolved" && ticket.status !== "closed" ? (
                                                <>
                                                    <button
                                                        className={cn(btnBase, btnSecondary, "h-9 px-3 text-sm disabled:opacity-50")}
                                                        onClick={markResolved}
                                                        disabled={isResolvedOrClosed}
                                                    >
                                                        Mark as Resolved
                                                    </button>
                                                    <button
                                                        className={cn(btnBase, btnSecondary, "h-9 px-3 text-sm disabled:opacity-50")}
                                                        onClick={markClosed}
                                                        disabled={isResolvedOrClosed}
                                                    >
                                                        Close
                                                    </button>
                                                </>
                                            ) : (
                                                <button className={cn(btnBase, btnSecondary, "h-9 px-3 text-sm")} onClick={reopen}>
                                                    Reopen
                                                </button>
                                            )}
                                        </div>
                                    </div>
                                </SectionCard>

                                {latestHandoff && (
                                    <div role="status" className="shrink-0 rounded-lg border border-orange-500/50 border-l-4 bg-orange-500/15 p-3 text-sm">
                                        <div className="flex flex-wrap items-center gap-2">
                                            <span className="rounded-full bg-orange-500/25 px-2 py-0.5 text-xs font-medium text-orange-800 dark:text-orange-200">Handoff</span>
                                            <span className="text-muted-foreground">Left by {latestHandoff.author} • {fmtWhen(latestHandoff.createdAt)}</span>
                                        </div>
                                        <div className="mt-1 max-h-28 overflow-auto whitespace-pre-wrap break-words text-foreground">{latestHandoff.body}</div>
                                        <div className="mt-1 text-xs text-muted-foreground">Private. Add a note or a reply to pick this up. This note stays in the conversation.</div>
                                    </div>
                                )}

                                <ConversationPanel items={conversation} loading={extras.loading} className="flex-1" />

                                <Composer
                                    ticketId={ticket.id}
                                    ticketStatus={ticket.status}
                                    canned={extras.canned}
                                    onSent={() => {
                                        extras.refetch({ silent: true });
                                        refetch({ silent: true });
                                        setTimeTick((n) => n + 1);
                                    }}
                                    onStatusChange={(next) => setTicket((t) => (t ? { ...t, status: next as any } : t))}
                                    btnBase={btnBase}
                                    btnPrimary={btnPrimary}
                                    btnSecondary={btnSecondary}
                                    timer={timer}
                                    docked
                                />
                            </div>

                            {/* The details rail */}
                            <aside className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto pr-1">
                                <SectionCard className="shrink-0">
                                    <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Ticket</h3>
                                    <dl className="space-y-3 text-sm">
                                        <RequesterRow ticketId={ticket.id} clientId={ticket.clientId} contact={ticket.requesterContact} fallbackName={ticket.requesterName} fallbackEmail={ticket.requesterEmail} canEdit={canEditFields} onChanged={refreshTicket} />
                                        <EditableSelectRow
                                            label="Priority"
                                            value={(ticket.priority ?? "") as any}
                                            placeholder="Select priority"
                                            options={PRIORITY_OPTIONS}
                                            saving={savingField === "priority"}
                                            onSave={(v) => patchTicket({ priority: v as any }, "priority")}
                                        />
                                        <EditableSelectRow
                                            label="Assignee"
                                            value={ticket.assigneeUserId ?? ""}
                                            placeholder="Select assignee"
                                            options={users.options}
                                            saving={savingField === "assigneeUserId"}
                                            onSave={(v) => patchTicket({ assigneeUserId: v }, "assigneeUserId")}
                                        />
                                        {assignMeButton}
                                        {teamRow}
                                        {tagsRow}
                                        <InlineDateRow
                                            label="Due date"
                                            value={ticket.dueAt}
                                            onSave={(v) => patchTicket({ dueAt: v as any }, "dueAt")}
                                            saving={savingField === "dueAt"}
                                        />
                                    </dl>
                                </SectionCard>

                                <EscalationCard ticketId={ticket.id} level={ticket.escalationLevel ?? 1} levelName={ticket.escalationLevelName} refreshKey={`${ticket.escalationLevel}:${ticket.updatedAt}`} className="shrink-0" />
                                <ServiceDeskCard ticket={ticket as any} canEdit={canEditFields} onPatch={patchTicket as any} onChanged={refreshTicket} className="shrink-0" />
                                <SectionCard className="shrink-0">
                                    <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Customer and device</h3>
                                    <dl className="space-y-3 text-sm">
                                        <EditableSelectRow
                                            label="Customer"
                                            value={ticket.clientId ?? ""}
                                            placeholder="Select customer"
                                            options={clients.options}
                                            saving={savingField === "clientId"}
                                            onSave={(v) => patchTicket({ clientId: (v || null) as any }, "clientId")}
                                        />
                                    </dl>
                                </SectionCard>

                                <TicketDevicesCard ticketId={ticket.id} clientId={ticket.clientId} canEdit={canEditFields} className="shrink-0" onChanged={refreshTicket} />

                                <TicketCustomFieldsCard
                                    ticketId={ticket.id}
                                    saved={ticket.customFields}
                                    canEdit={canEditFields}
                                    className="shrink-0"
                                    onSaved={async () => { await refetch({ silent: true }); await extras.refetch({ silent: true }); }}
                                />

                                <SectionCard className="shrink-0">
                                    <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Time worked</h3>
                                    <TicketTimeCard ticketId={ticket.id} timer={timer} closed={isClosed} refreshKey={timeTick} />
                                    {isClosed && <div className="mt-2 text-xs text-amber-300">Ticket is closed. Replies/notes are disabled.</div>}
                                </SectionCard>

                                <SectionCard className="shrink-0">
                                    <TicketVisitsCard ticketId={ticket.id} ticketLabel={`#${ticket.number ?? ""} ${ticket.title}`.trim()} closed={isClosed} />
                                </SectionCard>

                                <SectionCard className="shrink-0">
                                    <TicketKbCard ticketId={ticket.id} subject={ticket.title} />
                                </SectionCard>
                                <TicketSurveyCard ticketId={ticket.id} refreshKey={ticket.status} />

                                <SectionCard className="shrink-0">
                                    <h3 className="mb-3 text-sm font-semibold uppercase tracking-wide text-muted-foreground">Linked tickets</h3>
                                    <ul className="space-y-2 text-sm">
                                        {extras.linked.map((lt) => (
                                            <li key={lt.id} className="flex items-center justify-between gap-2">
                                                <Link href={`/tickets/${lt.id}`} className="underline underline-offset-2 hover:opacity-80">
                                                    {lt.number ?? shortId(lt.id)} — {lt.title}
                                                </Link>
                                                <StatusPill value={lt.status} />
                                            </li>
                                        ))}
                                        {extras.linked.length === 0 && <li className="text-muted-foreground">No linked tickets.</li>}
                                    </ul>
                                    <div className="mt-2">
                                        <SmallBtn className={cn(btnBase, btnSecondary)} onClick={() => setLinkModalOpen(true)}>
                                            + Link a ticket
                                        </SmallBtn>
                                    </div>
                                    <LinksPanel type="ticket" id={id} className="mt-3 grid gap-1 border-t border-white/10 pt-3" />

                                    <TicketLinkModal
                                        open={linkModalOpen}
                                        onOpenChange={setLinkModalOpen}
                                        currentTicketId={id}
                                        onLinked={() => extras.refetch({ silent: true })}
                                        btnBase={btnBase}
                                        btnSecondary={btnSecondary}
                                    />
                                </SectionCard>

                                <SectionCard className="shrink-0">
                                    <dl className="space-y-2 text-xs">
                                        <MetaRow label="Created">{fmtWhen(ticket.createdAt)}</MetaRow>
                                        <MetaRow label="Updated">{fmtWhen(ticket.updatedAt)}</MetaRow>
                                    </dl>
                                </SectionCard>
                            </aside>
                        </div>

                        {/* ============================ MOBILE / TABLET (<lg) ============================ */}
                        <div className="flex min-w-0 flex-col gap-4 lg:hidden">
                            {/* Summary + actions (scrolls internally on mobile) */}
                            <SectionCard className="flex shrink-0 flex-col">
                                <div className="flex items-start justify-between gap-3 shrink-0">
                                    <div className="min-w-0">
                                        <h1 className="break-words text-lg font-semibold text-foreground">{ticket.title}</h1>
                                        <div className="mt-2 flex flex-wrap items-center gap-2">
                                            <StatusPill value={ticket.status} />
                                            <PriorityPill value={ticket.priority} />
                                            <LevelBadge level={ticket.escalationLevel} name={ticket.escalationLevelName} />
                                            <span className="text-xs text-muted-foreground"># {getDisplayTicketNumber(ticket)}</span>
                                        </div>
                                    </div>

                                    <div className="flex flex-col gap-2 shrink-0">
                                        <button type="button" className={cn(btnBase, btnSecondary, "h-9 gap-1.5 px-3 text-sm")} onClick={openPopout} title="Open this conversation in its own window or tab" data-testid="ticket-popout-mobile">
                                            <ExternalLink className="h-4 w-4" aria-hidden /> Pop out
                                        </button>
                                        <EscalationButtons ticketId={ticket.id} ticketTitle={ticket.title} level={ticket.escalationLevel ?? 1} closed={isResolvedOrClosed} onChanged={refreshTicket} className="flex-col items-stretch" />
                                        {ticket.status !== "resolved" && ticket.status !== "closed" ? (
                                            <>
                                                <button
                                                    className={cn(btnBase, btnSecondary, "h-9 px-3 text-sm disabled:opacity-50")}
                                                    onClick={markResolved}
                                                    disabled={isResolvedOrClosed}
                                                >
                                                    Resolve
                                                </button>
                                                <button
                                                    className={cn(btnBase, btnSecondary, "h-9 px-3 text-sm disabled:opacity-50")}
                                                    onClick={markClosed}
                                                    disabled={isResolvedOrClosed}
                                                >
                                                    Close
                                                </button>
                                            </>
                                        ) : (
                                            <button className={cn(btnBase, btnSecondary, "h-9 px-3 text-sm")} onClick={reopen}>
                                                Reopen
                                            </button>
                                        )}
                                    </div>
                                </div>

                                {ticket.description ? (
                                    <div className="mt-3 max-w-full overflow-x-auto text-sm text-foreground whitespace-pre-wrap [overflow-wrap:anywhere]">
                                        {ticket.description}
                                    </div>
                                ) : null}
                            </SectionCard>

                            {/* Tabs */}
                            <div className="shrink-0 overflow-x-auto [scrollbar-gutter:stable]">
                                <div className="inline-flex gap-2 min-w-max">
                                    {mobileTabs.map((t) => (
                                        <button
                                            key={t.key}
                                            type="button"
                                            onClick={() => setMobileTab(t.key)}
                                            className={cn(
                                                "h-9 px-3 text-sm rounded-lg border border-input transition-colors",
                                                mobileTab === t.key
                                                    ? "bg-muted text-foreground"
                                                    : "bg-card/60 text-foreground/80 hover:bg-accent"
                                            )}
                                        >
                                            {t.label}
                                        </button>
                                    ))}
                                </div>
                            </div>

                            {/* One panel at a time */}
                            <div className="flex min-w-0 flex-col">
                                {mobileTab === "replies" && (
                                    <ListPanel
                                        title="Replies"
                                        count={replies.length}
                                        badgeLabel="Reply"
                                        badgeClassName="bg-blue-500/15 text-blue-300"
                                        items={replies}
                                        emptyText={extras.loading ? "Loading…" : "No replies yet."}
                                        className="flex-1"
                                    />
                                )}

                                {mobileTab === "notes" && (
                                    <ListPanel
                                        title="Internal Notes"
                                        count={notes.length}
                                        badgeLabel="Note"
                                        badgeClassName="bg-amber-500/15 text-amber-300"
                                        items={notes}
                                        emptyText={extras.loading ? "Loading…" : "No internal notes yet."}
                                        className="flex-1"
                                    />
                                )}

                                {mobileTab === "history" && <TicketHistoryPanel history={extras.history} className="flex-1" />}

                                {mobileTab === "details" && (
                                    <SectionCard className="flex min-w-0 flex-col">
                                        <div className="mb-3 flex items-center justify-between shrink-0">
                                            <h3 className="text-base font-semibold text-foreground">Ticket Details</h3>
                                            <div className="text-xs text-muted-foreground tabular-nums">{clock(timer.seconds)}</div>
                                        </div>

                                        <div className="min-w-0 overflow-x-auto">
                                            <dl className="grid grid-cols-1 gap-4 text-sm sm:grid-cols-2 sm:gap-x-8">
                                                <div className="space-y-3">
                                                    <MetaRow label="Ticket #">{getDisplayTicketNumber(ticket)}</MetaRow>
                                                    <RequesterRow ticketId={ticket.id} clientId={ticket.clientId} contact={ticket.requesterContact} fallbackName={ticket.requesterName} fallbackEmail={ticket.requesterEmail} canEdit={canEditFields} onChanged={refreshTicket} />

                                                    <EditableSelectRow
                                                        label="Priority"
                                                        value={(ticket.priority ?? "") as any}
                                                        placeholder="Select priority"
                                                        options={PRIORITY_OPTIONS}
                                                        saving={savingField === "priority"}
                                                        onSave={(v) => patchTicket({ priority: v as any }, "priority")}
                                                    />

                                                    <EditableSelectRow
                                                        label="Assignee"
                                                        value={ticket.assigneeUserId ?? ""}
                                                        placeholder="Select assignee"
                                                        options={users.options}
                                                        saving={savingField === "assigneeUserId"}
                                                        onSave={(v) => patchTicket({ assigneeUserId: v }, "assigneeUserId")}
                                                    />
                                                    {assignMeButton}
                                                    {teamRow}
                                                    {tagsRow}
                                                </div>

                                                <div className="space-y-3">
                                                    <EditableSelectRow
                                                        label="Customer"
                                                        value={ticket.clientId ?? ""}
                                                        placeholder="Select customer"
                                                        options={clients.options}
                                                        saving={savingField === "clientId"}
                                                        onSave={(v) => patchTicket({ clientId: (v || null) as any }, "clientId")}
                                                    />


                                                    <TicketDevicesCard ticketId={ticket.id} clientId={ticket.clientId} canEdit={canEditFields} className="!p-3 shadow-none" onChanged={refreshTicket} />

                                                    <InlineDateRow
                                                        label="Due date"
                                                        value={ticket.dueAt}
                                                        onSave={(v) => patchTicket({ dueAt: v as any }, "dueAt")}
                                                        saving={savingField === "dueAt"}
                                                    />

                                                    <MetaRow label="Updated">{fmtWhen(ticket.updatedAt)}</MetaRow>
                                                    <MetaRow label="Created">{fmtWhen(ticket.createdAt)}</MetaRow>
                                                </div>
                                            </dl>

                                            <TicketCustomFieldsCard
                                                ticketId={ticket.id}
                                                saved={ticket.customFields}
                                                canEdit={canEditFields}
                                                className="mt-4"
                                                onSaved={async () => { await refetch({ silent: true }); await extras.refetch({ silent: true }); }}
                                            />

                                            <div className="mt-4"><TicketVisitsCard ticketId={ticket.id} ticketLabel={`#${ticket.number ?? ""} ${ticket.title}`.trim()} closed={isClosed} /></div>

                                            <div className="mt-4"><TicketKbCard ticketId={ticket.id} subject={ticket.title} /></div>

                                            {isClosed && (
                                                <div className="mt-4 rounded-md border border-amber-700/40 bg-amber-900/10 p-2 text-sm text-amber-700 dark:text-amber-200">
                                                    Ticket is closed. Replies/notes are disabled.
                                                </div>
                                            )}
                                        </div>
                                    </SectionCard>
                                )}

                                {mobileTab === "linked" && (
                                    <SectionCard className="flex min-w-0 flex-col">
                                        <div className="mb-3 flex items-center justify-between shrink-0">
                                            <h3 className="text-base font-semibold text-foreground">Linked tickets</h3>
                                            <SmallBtn className={cn(btnBase, btnSecondary)} onClick={() => setLinkModalOpen(true)}>
                                                + Link
                                            </SmallBtn>
                                        </div>

                                        <div className="min-w-0 overflow-x-auto">
                                            <ul className="space-y-2 text-sm">
                                                {extras.linked.map((lt) => (
                                                    <li key={lt.id} className="flex items-center justify-between gap-2">
                                                        <Link href={`/tickets/${lt.id}`} className="underline underline-offset-2 hover:opacity-80">
                                                            {lt.number ?? shortId(lt.id)} — {lt.title}
                                                        </Link>
                                                        <StatusPill value={lt.status} />
                                                    </li>
                                                ))}
                                                {extras.linked.length === 0 && <li className="text-muted-foreground">No linked tickets.</li>}
                                            </ul>
                                        </div>

                                        <TicketLinkModal
                                            open={linkModalOpen}
                                            onOpenChange={setLinkModalOpen}
                                            currentTicketId={id}
                                            onLinked={() => extras.refetch({ silent: true })}
                                            btnBase={btnBase}
                                            btnSecondary={btnSecondary}
                                        />
                                    </SectionCard>
                                )}
                            </div>


                            {/* The reply box sits after the thread (not over it), so the keyboard never covers the messages */}
                            <Composer
                                ticketId={ticket.id}
                                ticketStatus={ticket.status}
                                canned={extras.canned}
                                onSent={() => {
                                    extras.refetch({ silent: true });
                                    refetch({ silent: true });
                                    setTimeTick((n) => n + 1);
                                }}
                                onStatusChange={(next) => setTicket((t) => (t ? { ...t, status: next as any } : t))}
                                btnBase={btnBase}
                                btnPrimary={btnPrimary}
                                btnSecondary={btnSecondary}
                                timer={timer}
                            />
                        </div>
                    </>
                )}
            </div>
        </div>
    );
}

/* --------------------- Inline date editor (due date) ------------------- */

function InlineDateRow({
    label,
    value,
    onSave,
    saving,
}: {
    label: string;
    value?: string | null;
    onSave: (v: string | null) => Promise<void> | void;
    saving?: boolean;
}) {
    const [editing, setEditing] = React.useState(false);
    const [pending, setPending] = React.useState(false);

    const toLocalInput = (iso?: string | null) => {
        if (!iso) return "";
        const d = new Date(iso);
        if (isNaN(d.getTime())) return "";
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };

    const fromLocalInput = (v: string) => {
        if (!v.trim()) return null;
        const d = new Date(v);
        if (isNaN(d.getTime())) return null;
        return d.toISOString();
    };

    const [draft, setDraft] = React.useState(toLocalInput(value));
    React.useEffect(() => setDraft(toLocalInput(value)), [value]);

    const hasValue = !!(value && value.toString().trim());

    return (
        <div>
            <dt className="text-muted-foreground">{label}</dt>
            <dd className="mt-1">
                {!editing ? (
                    hasValue ? (
                        <button className="font-medium text-foreground hover:underline underline-offset-2" onClick={() => setEditing(true)}>
                            {fmtWhen(value)}
                        </button>
                    ) : (
                        <button
                            className="text-xs rounded-lg border border-input px-2 py-1 text-foreground/80 hover:bg-accent"
                            onClick={() => setEditing(true)}
                        >
                            + Set due date
                        </button>
                    )
                ) : (
                    <div className="flex items-center gap-2">
                        <input
                            type="datetime-local"
                            value={draft}
                            onChange={(e) => setDraft(e.currentTarget.value)}
                            className="h-8 rounded-lg border border-input bg-card/60 px-2 text-sm text-foreground"
                        />
                        <button
                            disabled={pending || saving}
                            className="inline-flex h-8 items-center rounded-lg border border-input px-2 text-xs text-foreground hover:bg-accent disabled:opacity-50"
                            onClick={async () => {
                                try {
                                    setPending(true);
                                    await onSave(fromLocalInput(draft));
                                    setEditing(false);
                                } finally {
                                    setPending(false);
                                }
                            }}
                        >
                            Save
                        </button>
                        <button
                            className="inline-flex h-8 items-center rounded-lg border border-input px-2 text-xs text-foreground hover:bg-accent"
                            onClick={() => {
                                setDraft(toLocalInput(value));
                                setEditing(false);
                            }}
                        >
                            Cancel
                        </button>
                    </div>
                )}
            </dd>
        </div>
    );
}
