"use client";

// Category tabs inside one settings page, so a long page is a few short ones instead of one long scroll.
//  - Built on the shared Tabs (Radix): tablist/tab/tabpanel roles, arrow/Home/End keys, roving focus.
//  - The open tab is in the address (?section=...) so links and reloads land on it; the last one chosen is remembered
//    per page in localStorage; the first tab is the default.
//  - A tab's content mounts the first time it is opened and then stays mounted (hidden) so a half-edited form survives
//    a switch to another tab and back.
//  - On a phone the tab row scrolls sideways instead of wrapping or overflowing the page.
import * as React from "react";
import { useSearchParams } from "next/navigation";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { cn } from "@/lib/utils";
import { OPEN_SECTION_EVENT, SECTION_PARAM, pickSection, sectionStorageKey, withSection } from "@/lib/section-tabs";

export type SectionDef = {
    /** Short stable name used in ?section= and in storage, for example "sending". */
    key: string;
    /** The tab's label. */
    label: string;
    /** One line shown under the tab row. */
    description?: string;
    /** Leave the tab out (for example a card the viewer may not see). */
    hidden?: boolean;
    /** A small mark after the label, for example a count or "!". */
    badge?: React.ReactNode;
    children: React.ReactNode;
};

type Props = {
    /** Names the page for storage, for example "admin.smtp". */
    pageKey: string;
    sections: SectionDef[];
    className?: string;
    /** Called with the open tab's key whenever it changes, including the first time it is known. */
    onChange?: (key: string) => void;
};

function readStore(pageKey: string): string | null {
    try {
        return window.localStorage.getItem(sectionStorageKey(pageKey));
    } catch {
        return null;
    }
}

function writeStore(pageKey: string, key: string) {
    try {
        window.localStorage.setItem(sectionStorageKey(pageKey), key);
    } catch {
        /* storage can be blocked; the tab still works */
    }
}

export function SectionTabs({ pageKey, sections, className, onChange }: Props) {
    const shown = React.useMemo(() => sections.filter((s) => !s.hidden), [sections]);
    const keys = React.useMemo(() => shown.map((s) => s.key), [shown]);
    const keysSig = keys.join("|");

    const searchParams = useSearchParams();
    const urlSection = searchParams?.get(SECTION_PARAM) ?? null;

    // Resolved on the client after mount (the stored tab is not known on the server).
    const [active, setActive] = React.useState<string | null>(null);
    const [visited, setVisited] = React.useState<Record<string, true>>({});

    const open = React.useCallback((key: string) => {
        setActive(key);
        setVisited((v) => (v[key] ? v : { ...v, [key]: true }));
    }, []);

    // First load, and any later change of the address (a link into another card of this page while it is already open).
    React.useEffect(() => {
        if (!keys.length) return;
        const next = pickSection(keys, urlSection, active === null ? readStore(pageKey) : null);
        if (urlSection && keys.includes(urlSection)) {
            if (next !== active) open(next);
        } else if (active === null || !keys.includes(active)) {
            open(next);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [urlSection, keysSig, pageKey]);

    const choose = React.useCallback(
        (key: string) => {
            if (!keys.includes(key)) return;
            open(key);
            writeStore(pageKey, key);
            try {
                window.history.replaceState(window.history.state, "", withSection(window.location.href, key));
            } catch {
                /* ignore */
            }
        },
        [keys, open, pageKey]
    );

    // A link on the page that wants one of these tabs open (see openSection).
    React.useEffect(() => {
        const on = (e: Event) => {
            const key = (e as CustomEvent<{ key?: string }>).detail?.key;
            if (key && keys.includes(key)) choose(key);
        };
        window.addEventListener(OPEN_SECTION_EVENT, on);
        return () => window.removeEventListener(OPEN_SECTION_EVENT, on);
    }, [keys, choose]);

    const onChangeRef = React.useRef(onChange);
    onChangeRef.current = onChange;
    React.useEffect(() => {
        if (active) onChangeRef.current?.(active);
    }, [active]);

    if (!shown.length) return null;
    const current = shown.find((s) => s.key === active) ?? null;

    return (
        <Tabs value={active ?? ""} onValueChange={choose} className={cn("min-w-0", className)}>
            <TabsList
                aria-label="Categories"
                className="h-auto w-full max-w-full justify-start gap-1 overflow-x-auto rounded-md bg-muted p-1 sm:w-auto sm:max-w-full"
            >
                {shown.map((s) => (
                    <TabsTrigger key={s.key} value={s.key} className="shrink-0">
                        {s.label}
                        {s.badge ? <span className="ml-1.5">{s.badge}</span> : null}
                    </TabsTrigger>
                ))}
            </TabsList>
            {current?.description ? <p className="mt-2 text-sm text-muted-foreground">{current.description}</p> : null}
            {shown.map((s) =>
                visited[s.key] ? (
                    <TabsContent
                        key={s.key}
                        value={s.key}
                        forceMount
                        className="mt-4 min-w-0 space-y-6 data-[state=inactive]:hidden"
                    >
                        {s.children}
                    </TabsContent>
                ) : null
            )}
        </Tabs>
    );
}

export default SectionTabs;
