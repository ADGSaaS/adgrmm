// Pure helpers behind the category tabs on a settings page (components/section-tabs.tsx). Kept free of React and the browser
// so they can be tested with `node test/section-tabs.test.mjs`.

/** The query parameter that names the open category tab, for example ?tab=smtp&section=sending. */
export const SECTION_PARAM = "section";

/** Where the last chosen category tab of a page is remembered. */
export function sectionStorageKey(pageKey: string): string {
    return `adg.section.${pageKey}`;
}

/** The tab to open: the one in the link, else the one remembered for this page, else the first. Unknown names are ignored. */
export function pickSection(keys: readonly string[], fromUrl?: string | null, fromStore?: string | null): string {
    if (fromUrl && keys.includes(fromUrl)) return fromUrl;
    if (fromStore && keys.includes(fromStore)) return fromStore;
    return keys[0] ?? "";
}

/** The same address with ?section= set to `key` (or removed when `key` is empty). Every other part is left alone. */
export function withSection(href: string, key: string | null): string {
    const url = new URL(href, "http://x.invalid");
    if (key) url.searchParams.set(SECTION_PARAM, key);
    else url.searchParams.delete(SECTION_PARAM);
    return `${url.pathname}${url.search}${url.hash}`;
}

/** The tab a roving-focus key press moves to, or null when the key is not a tab key. Wraps at both ends. */
export function nextSectionByKey(keys: readonly string[], current: string, key: string): string | null {
    if (!keys.length) return null;
    const i = Math.max(0, keys.indexOf(current));
    if (key === "ArrowRight" || key === "ArrowDown") return keys[(i + 1) % keys.length];
    if (key === "ArrowLeft" || key === "ArrowUp") return keys[(i - 1 + keys.length) % keys.length];
    if (key === "Home") return keys[0];
    if (key === "End") return keys[keys.length - 1];
    return null;
}

/** The event a page fires to open one of its own category tabs without changing the address first (for example an in-page link). */
export const OPEN_SECTION_EVENT = "adg:open-section";

/** Ask the category tabs on this page to open `key`. Tabs that do not have that key ignore it. Safe to call on the server. */
export function openSection(key: string): void {
    if (typeof window === "undefined") return;
    window.dispatchEvent(new CustomEvent(OPEN_SECTION_EVENT, { detail: { key } }));
}
