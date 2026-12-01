// Heading anchors and the table of contents of an article. Plain functions with no imports, so a Node test can load them directly.

export type Heading = { id: string; level: number; text: string };
export type TocItem = Heading & { depth: number };

export const TOC_MIN_HEADINGS = 3;
export const TOC_LEVELS = [1, 2, 3, 4, 5, 6] as const;
export const TOC_DEFAULT_MAX_LEVEL = 4;

/** A heading's text as an anchor: letters and digits of any script kept, everything else becomes one hyphen. */
export function slugify(text: string): string {
    const s = String(text ?? "")
        .normalize("NFKC")
        .toLowerCase()
        .replace(/[^\p{L}\p{N}\p{M}]+/gu, "-")
        .replace(/^-+|-+$/g, "")
        .slice(0, 80)
        .replace(/-+$/g, "");
    return s || "section";
}

/** Returns a function that turns heading texts into unique anchors: the second "Setup" is "setup-1", and so on. */
export function makeSlugger(): (text: string) => string {
    const used = new Set<string>();
    return (text: string) => {
        const base = slugify(text);
        let id = base;
        for (let n = 1; used.has(id); n++) id = `${base}-${n}`;
        used.add(id);
        return id;
    };
}

/** The headings to list, down to maxLevel, each with how far to indent it (relative to the highest level in the article). */
export function tocItems(headings: Heading[], maxLevel = TOC_DEFAULT_MAX_LEVEL): TocItem[] {
    const shown = headings.filter((h) => h.level <= maxLevel);
    if (!shown.length) return [];
    const top = Math.min(...shown.map((h) => h.level));
    const items: TocItem[] = [];
    let last = 0;
    for (const h of shown) {
        // a jump of more than one level (h2 straight to h4) is indented one step, so the list never has a gap
        const depth = Math.min(h.level - top, last + 1);
        items.push({ ...h, depth });
        last = depth;
    }
    return items;
}

/** An article needs at least three headings before a contents list is worth showing. */
export function shouldShowToc(items: readonly unknown[]): boolean {
    return items.length >= TOC_MIN_HEADINGS;
}

/** The heading being read: the last one whose top edge has passed the line `offset` pixels below the top of the view. */
export function activeHeadingId(tops: { id: string; top: number }[], offset = 96): string | null {
    let current: string | null = tops.length ? tops[0].id : null;
    for (const t of tops) {
        if (t.top - offset <= 1) current = t.id;
        else break;
    }
    return current;
}

export function parseMaxLevel(raw: unknown): number {
    const n = Number(raw);
    return Number.isInteger(n) && n >= 1 && n <= 6 ? n : TOC_DEFAULT_MAX_LEVEL;
}
