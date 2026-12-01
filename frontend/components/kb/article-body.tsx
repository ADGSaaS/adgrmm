"use client";

// An article body with its table of contents: a sticky, collapsible list beside the text on wide screens, a collapsible block above
// it on a phone, the current section highlighted as you read, and nothing at all when there are fewer than three headings.
// The same component serves the article page, the customer portal and the editor's live preview.
import * as React from "react";
import { ChevronDown, ChevronRight, ListTree, PanelRightClose, PanelRightOpen } from "lucide-react";
import { cn } from "@/lib/utils";
import { Markdown } from "@/components/kb/markdown";
import { TOC_DEFAULT_MAX_LEVEL, activeHeadingId, parseMaxLevel, shouldShowToc, tocItems, type Heading } from "@/lib/kb/toc";

const LEVEL_KEY = "kb.toc.maxLevel";
const COLLAPSED_KEY = "kb.toc.collapsed";

function readStore(key: string): string | null {
    try { return window.localStorage.getItem(key); } catch { return null; }
}
function writeStore(key: string, value: string) {
    try { window.localStorage.setItem(key, value); } catch { /* private window: the choice just is not remembered */ }
}

/** The id of the heading being read, found from the headings' positions as the page (or a scrolling pane) moves. */
function useScrollSpy(container: React.RefObject<HTMLElement | null>, ids: string[], scroller?: HTMLElement | null): string | null {
    const [active, setActive] = React.useState<string | null>(null);
    const key = ids.join("\n");
    React.useEffect(() => {
        const root = container.current;
        if (!root || !ids.length) { setActive(null); return; }
        const els = ids.map((id) => ({ id, el: root.querySelector<HTMLElement>(`[id="${id.replace(/"/g, "")}"]`) })).filter((x): x is { id: string; el: HTMLElement } => !!x.el);
        let frame = 0;
        const run = () => {
            frame = 0;
            const base = scroller ? scroller.getBoundingClientRect().top : 0;
            setActive(activeHeadingId(els.map((x) => ({ id: x.id, top: x.el.getBoundingClientRect().top - base })), 96));
        };
        const onScroll = () => { if (!frame) frame = requestAnimationFrame(run); };
        const target: HTMLElement | Window = scroller ?? window;
        target.addEventListener("scroll", onScroll, { passive: true });
        window.addEventListener("resize", onScroll);
        run();
        return () => {
            target.removeEventListener("scroll", onScroll);
            window.removeEventListener("resize", onScroll);
            if (frame) cancelAnimationFrame(frame);
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [key, scroller, container]);
    return active;
}

function TocList({ headings, active, onPick, maxLevel, onLevel }: { headings: Heading[]; active: string | null; onPick: (id: string) => void; maxLevel: number; onLevel: (n: number) => void }) {
    const items = tocItems(headings, maxLevel);
    return (
        <nav aria-label="Table of contents">
            <div className="mb-2 flex items-center justify-between gap-2">
                <label className="flex items-center gap-1 text-xs text-muted-foreground">
                    Levels
                    <select value={maxLevel} onChange={(e) => onLevel(Number(e.target.value))} className="h-7 rounded border border-input bg-background px-1 text-xs" aria-label="Deepest heading level in the contents">
                        {[1, 2, 3, 4, 5, 6].map((n) => <option key={n} value={n}>H1 to H{n}</option>)}
                    </select>
                </label>
            </div>
            <ul className="space-y-0.5 text-sm">
                {items.map((h) => (
                    <li key={h.id} style={{ paddingLeft: `${h.depth * 0.75}rem` }}>
                        <a
                            href={`#${h.id}`}
                            aria-current={active === h.id ? "location" : undefined}
                            onClick={(e) => { e.preventDefault(); onPick(h.id); }}
                            className={cn("block rounded px-2 py-1 leading-snug hover:bg-muted hover:text-foreground [overflow-wrap:anywhere]", active === h.id ? "bg-muted font-medium text-foreground" : "text-muted-foreground")}
                        >
                            {h.text || "Untitled section"}
                        </a>
                    </li>
                ))}
            </ul>
        </nav>
    );
}

export function ArticleBody({
    text,
    className,
    placement = "side",
    scroller,
    headingOffset,
}: {
    text: string;
    className?: string;
    /** "side": sticky list beside the text on wide screens, a block above on phones. "top": always a block above (the editor's preview). */
    placement?: "side" | "top";
    /** A scrolling pane the text lives in (the editor's preview), so the current section follows that pane instead of the page. */
    scroller?: HTMLElement | null;
    headingOffset?: number;
}) {
    const [headings, setHeadings] = React.useState<Heading[]>([]);
    const [maxLevel, setMaxLevel] = React.useState(TOC_DEFAULT_MAX_LEVEL);
    const [collapsed, setCollapsed] = React.useState(false);
    const [mobileOpen, setMobileOpen] = React.useState(false);
    const content = React.useRef<HTMLDivElement>(null);

    React.useEffect(() => {
        setMaxLevel(parseMaxLevel(readStore(LEVEL_KEY)));
        setCollapsed(readStore(COLLAPSED_KEY) === "1");
    }, []);

    const items = React.useMemo(() => tocItems(headings, maxLevel), [headings, maxLevel]);
    const show = shouldShowToc(items);
    const active = useScrollSpy(content, show ? items.map((i) => i.id) : [], scroller);

    // A link to a section opened the page: the body arrives after the page, so the browser has nothing to jump to yet.
    const jumped = React.useRef(false);
    React.useEffect(() => {
        if (jumped.current || placement !== "side" || !headings.length) return;
        const id = decodeURIComponent(window.location.hash.slice(1));
        if (!id) return;
        const el = content.current?.querySelector<HTMLElement>(`[id="${id.replace(/"/g, "")}"]`);
        if (el) { jumped.current = true; el.scrollIntoView({ block: "start" }); }
    }, [headings, placement]);

    const pick = (id: string) => {
        const el = content.current?.querySelector<HTMLElement>(`[id="${id.replace(/"/g, "")}"]`);
        if (!el) return;
        el.scrollIntoView({ behavior: "smooth", block: "start" });
        if (placement === "side") history.replaceState(null, "", `#${id}`);
        setMobileOpen(false);
    };
    const setLevel = (n: number) => { setMaxLevel(n); writeStore(LEVEL_KEY, String(n)); };
    const toggleCollapsed = () => { setCollapsed((c) => { writeStore(COLLAPSED_KEY, c ? "0" : "1"); return !c; }); };

    const list = <TocList headings={headings} active={active} onPick={pick} maxLevel={maxLevel} onLevel={setLevel} />;
    const body = <div ref={content}><Markdown text={text} className={className} headingOffset={headingOffset} onHeadings={setHeadings} linkableHeadings={placement === "side"} /></div>;

    const block = (
        <div className={cn("rounded-lg border bg-muted/30", placement === "side" && "lg:hidden")}>
            <button type="button" className="flex w-full items-center gap-2 px-3 py-2 text-left text-sm font-medium" aria-expanded={mobileOpen} onClick={() => setMobileOpen((o) => !o)}>
                {mobileOpen ? <ChevronDown className="h-4 w-4" aria-hidden /> : <ChevronRight className="h-4 w-4" aria-hidden />}
                <ListTree className="h-4 w-4" aria-hidden />
                On this page
                <span className="ml-auto text-xs font-normal text-muted-foreground">{items.length} sections</span>
            </button>
            {mobileOpen ? <div className="border-t px-3 py-2">{list}</div> : null}
        </div>
    );

    if (!show) return body;
    if (placement === "top") return <div className="space-y-3">{block}{body}</div>;
    return (
        <div className="space-y-3 lg:space-y-0">
            {block}
            <div className={cn("lg:grid lg:items-start lg:gap-6", collapsed ? "lg:grid-cols-[minmax(0,1fr)_auto]" : "lg:grid-cols-[minmax(0,1fr)_16rem]")}>
                {body}
                <aside className="hidden lg:sticky lg:top-4 lg:block lg:max-h-[calc(100vh-2rem)] lg:overflow-y-auto lg:pl-1" aria-label="On this page">
                    {collapsed ? (
                        <button type="button" onClick={toggleCollapsed} className="inline-flex items-center gap-1.5 rounded-md border px-2 py-1.5 text-xs text-muted-foreground hover:text-foreground" aria-label="Show the table of contents">
                            <PanelRightOpen className="h-4 w-4" aria-hidden />
                            Contents
                        </button>
                    ) : (
                        <div className="rounded-lg border bg-muted/20 p-3">
                            <div className="mb-2 flex items-center justify-between">
                                <h2 className="flex items-center gap-1.5 text-xs font-semibold uppercase tracking-wide text-muted-foreground"><ListTree className="h-3.5 w-3.5" aria-hidden />On this page</h2>
                                <button type="button" onClick={toggleCollapsed} className="rounded p-1 text-muted-foreground hover:text-foreground" aria-label="Hide the table of contents" title="Hide the table of contents">
                                    <PanelRightClose className="h-4 w-4" aria-hidden />
                                </button>
                            </div>
                            {list}
                        </div>
                    )}
                </aside>
            </div>
        </div>
    );
}
