"use client";

// The conversation of one ticket in its own browser window: read it, reply, leave a note, and close the window with X when done.
// It stays live (the ticket and its conversation are fetched again every few seconds while the window is visible) and has no
// menus or sidebars, so it can sit on a second screen beside the work.
import * as React from "react";
import { useParams, useRouter } from "next/navigation";
import Link from "next/link";
import { ArrowLeft, X } from "lucide-react";
import { StatusPill, PriorityPill } from "@/components/pills";
import { useTicketTimer } from "@/lib/use-ticket-timer";
import { ConversationPanel, Composer, SectionCard, buildConversation, fmtWhen, useTicket, useTicketExtras } from "@/components/tickets/conversation";

const REFRESH_MS = 10_000;
const API = process.env.NEXT_PUBLIC_API_BASE || "";

export default function TicketPopoutPage() {
    const { id } = useParams<{ id: string }>();
    const router = useRouter();
    const { ticket, setTicket, loading, error, refetch } = useTicket(id);
    const extras = useTicketExtras(id);
    const timer = useTicketTimer(ticket?.id);
    const [lastRefresh, setLastRefresh] = React.useState<Date | null>(null);
    const refetchExtras = extras.refetch;

    React.useEffect(() => {
        const again = () => {
            if (document.visibilityState === "visible") void Promise.all([refetch({ silent: true }), refetchExtras({ silent: true })]).then(() => setLastRefresh(new Date()));
        };
        const t = setInterval(again, REFRESH_MS);
        // Coming back to the window shows what happened meanwhile right away.
        document.addEventListener("visibilitychange", again);
        return () => {
            clearInterval(t);
            document.removeEventListener("visibilitychange", again);
        };
    }, [refetch, refetchExtras]);

    // Opening the ticket here counts as having read it.
    React.useEffect(() => {
        if (ticket?.id) void fetch(`${API}/api/tickets/${ticket.id}/read`, { method: "POST", credentials: "include" }).catch(() => undefined);
    }, [ticket?.id]);

    // The height that is really visible: on a phone the software keyboard covers part of the screen, and the frame (and the reply box limits) follow
    // it so the box being typed in and the end of the thread stay on screen. Browsers without visualViewport keep 100dvh.
    React.useEffect(() => {
        const vv = window.visualViewport;
        if (!vv) return;
        const set = () => document.documentElement.style.setProperty("--vvh", `${Math.round(vv.height)}px`);
        set();
        vv.addEventListener("resize", set);
        return () => {
            vv.removeEventListener("resize", set);
            document.documentElement.style.removeProperty("--vvh");
        };
    }, []);

    const conversation = React.useMemo(() => buildConversation(ticket, extras.activity, extras.history), [ticket, extras.activity, extras.history]);

    const btnBase = "font-semibold rounded-md transition-all duration-150 focus:outline-none focus:ring-2 focus:ring-offset-2 focus:ring-offset-background inline-flex items-center justify-center";
    const btnPrimary = "bg-[hsl(var(--primary))] text-[hsl(var(--primary-foreground))] hover:bg-[hsl(var(--primary))]/90 focus:ring-[hsl(var(--primary))]";
    const btnSecondary = "bg-muted hover:bg-accent text-foreground focus:ring-ring";

    function close() {
        // A window opened by the ticket page can close itself. One opened another way goes back to the ticket.
        window.close();
        window.setTimeout(() => {
            if (!window.closed) router.push(`/tickets/${id}`);
        }, 200);
    }

    return (
        <div className="flex min-h-[var(--vvh,100dvh)] flex-col gap-3 sm:h-[var(--vvh,100dvh)] bg-background p-3 text-foreground sm:p-4">
            <header className="flex shrink-0 items-start justify-between gap-3">
                <div className="min-w-0">
                    <div className="text-xs text-muted-foreground">
                        # {ticket?.ticketNumber ?? ticket?.number ?? String(id).slice(0, 8)}
                        <span className="ml-2" title={lastRefresh ? `Updated ${fmtWhen(lastRefresh.toISOString())}` : "Updates every few seconds"}>
                            <span className="mr-1 inline-block h-1.5 w-1.5 rounded-full bg-emerald-500 align-middle" aria-hidden />
                            Live
                        </span>
                    </div>
                    <h1 className="truncate text-lg font-semibold">{ticket?.title ?? "Ticket"}</h1>
                    {ticket ? (
                        <div className="mt-1 flex flex-wrap items-center gap-2 text-sm text-muted-foreground">
                            <StatusPill value={ticket.status} />
                            <PriorityPill value={ticket.priority} />
                            {ticket.escalationLevel && ticket.escalationLevel > 1 ? (
                                <span className="rounded-full bg-orange-500/20 px-2 py-0.5 text-xs font-medium text-orange-800 dark:text-orange-200">{ticket.escalationLevelName ?? `L${ticket.escalationLevel}`}</span>
                            ) : null}
                            <span>{ticket.requesterName ?? ticket.requesterEmail ?? "No requester"}</span>
                        </div>
                    ) : null}
                </div>
                <div className="flex shrink-0 items-center gap-2">
                    {/* A phone opens this in a new tab, where a script may not be allowed to close it: this always works. */}
                    <Link href={`/tickets/${encodeURIComponent(String(id))}`} className={`${btnBase} ${btnSecondary} h-9 gap-1.5 px-3 text-sm`} data-testid="popout-back">
                        <ArrowLeft className="h-4 w-4" aria-hidden /> Back to ticket
                    </Link>
                    <button type="button" onClick={close} className={`${btnBase} ${btnSecondary} h-9 w-9`} aria-label="Close this window" title="Close this window">
                        <X className="h-4 w-4" aria-hidden />
                    </button>
                </div>
            </header>

            {loading ? <SectionCard className="text-sm text-foreground/80">Loading…</SectionCard> : null}
            {error ? <SectionCard className="border-red-700/30 bg-red-900/10 text-sm text-red-600 dark:text-red-300">{error}</SectionCard> : null}

            {ticket ? (
                <>
                    <ConversationPanel items={conversation} loading={extras.loading} className="sm:min-h-0 sm:flex-1" />
                    <Composer
                        ticketId={ticket.id}
                        ticketStatus={ticket.status}
                        canned={extras.canned}
                        onSent={() => {
                            void extras.refetch({ silent: true });
                            void refetch({ silent: true });
                        }}
                        onStatusChange={(next) => setTicket((t) => (t ? { ...t, status: next as any } : t))}
                        btnBase={btnBase}
                        btnPrimary={btnPrimary}
                        btnSecondary={btnSecondary}
                        timer={timer}
                        docked
                    />
                </>
            ) : null}
        </div>
    );
}
