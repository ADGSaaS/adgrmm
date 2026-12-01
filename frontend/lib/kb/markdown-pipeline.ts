// What an article body may contain, and how it is cleaned: GitHub-flavoured Markdown with a small safe subset of HTML.
// No JSX here, so a Node test can run the same plugins the page uses.
import { defaultSchema } from "rehype-sanitize";
import { makeSlugger, type Heading } from "./toc.ts";

/** HTML tags a body may use. Everything else is removed (scripts and styles with their content, other tags keep their text). */
export const ALLOWED_TAGS = [
    "a", "b", "blockquote", "br", "caption", "code", "dd", "del", "details", "div", "dl", "dt", "em", "figcaption", "figure",
    "h1", "h2", "h3", "h4", "h5", "h6", "hr", "i", "img", "input", "ins", "kbd", "li", "mark", "ol", "p", "pre", "q", "s", "section",
    "small", "span", "strike", "strong", "sub", "summary", "sup", "table", "tbody", "td", "tfoot", "th", "thead", "tr", "tt", "u", "ul",
] as const;

/** Tags that are never shown, not even as text. */
const DROPPED_TAGS = new Set(["script", "style", "iframe", "frame", "frameset", "object", "embed", "form", "link", "meta", "base", "svg", "math", "applet", "template", "textarea", "select", "button", "audio", "video", "noscript", "title", "head", "canvas", "dialog"]);

export const KB_SCHEMA = {
    ...defaultSchema,
    strip: ["script", "style"],
    tagNames: [...ALLOWED_TAGS],
    // No id, class, style or event handler is let through from a body: headings get their own ids afterwards.
    attributes: {
        a: ["href", "title"],
        img: ["src", "alt", "title", ["width", /^\d{1,4}$/], ["height", /^\d{1,4}$/]],
        td: [["style", /^text-align:(left|center|right)$/], "align", "colSpan", "rowSpan"],
        th: [["style", /^text-align:(left|center|right)$/], "align", "colSpan", "rowSpan", "scope"],
        ol: ["start", ["className", "contains-task-list"]],
        ul: [["className", "contains-task-list"]],
        li: [["className", "task-list-item"]],
        code: [["className", /^language-[\w#+.-]{1,30}$/]],
        details: ["open"],
        input: [["type", "checkbox"], "checked", ["disabled", true]],
        "*": [],
    },
    protocols: { href: ["http", "https", "mailto", "tel"], src: ["http", "https"], cite: ["http", "https"] },
    clobber: [],
    clobberPrefix: "",
    required: { input: { disabled: true, type: "checkbox" } },
};

type MdNode = { type: string; value?: string; children?: MdNode[] };
const PHRASING_PARENTS = new Set(["paragraph", "heading", "emphasis", "strong", "delete", "link", "linkReference", "tableCell"]);

/**
 * Before the HTML in a body is parsed: markup that is not on the allowed list is shown as the text it was typed as
 * ("press <enter>" stays readable), and markup that must never run is dropped. Code is never touched.
 */
export function remarkTameHtml() {
    const allowed = new Set<string>(ALLOWED_TAGS);
    const walk = (node: MdNode) => {
        if (!node.children) return;
        const next: MdNode[] = [];
        for (const child of node.children) {
            if (child.type === "html") {
                const names = [...String(child.value ?? "").matchAll(/<\/?([a-zA-Z][\w:-]*)/g)].map((m) => m[1].toLowerCase());
                if (names.some((n) => DROPPED_TAGS.has(n))) continue;
                if (names.some((n) => !allowed.has(n))) {
                    next.push(PHRASING_PARENTS.has(node.type) ? { type: "text", value: child.value } : { type: "paragraph", children: [{ type: "text", value: child.value }] });
                    continue;
                }
            } else walk(child);
            next.push(child);
        }
        node.children = next;
    };
    return (tree: MdNode) => walk(tree);
}

type HastNode = { type: string; tagName?: string; value?: string; properties?: Record<string, unknown>; children?: HastNode[] };
const textContent = (n: HastNode): string => (n.type === "text" ? String(n.value ?? "") : (n.children ?? []).map(textContent).join(""));

/** Gives every heading a unique anchor and collects them, in order, into sink.list. Runs after the sanitiser. */
export function rehypeHeadingIds(options: { sink: { list: Heading[] } }) {
    return (tree: HastNode) => {
        const slug = makeSlugger();
        const list: Heading[] = [];
        const walk = (n: HastNode) => {
            if (n.type === "element" && n.tagName && /^h[1-6]$/.test(n.tagName)) {
                const text = textContent(n).replace(/\s+/g, " ").trim();
                const id = slug(text);
                n.properties = { ...(n.properties ?? {}), id };
                list.push({ id, level: Number(n.tagName[1]), text });
            }
            n.children?.forEach(walk);
        };
        walk(tree);
        options.sink.list = list;
    };
}

/** Link and image addresses a rendered body may use: web, mail and phone addresses, and addresses on this site. */
export function safeUrl(url: string): string {
    const u = String(url ?? "").trim();
    if (!u) return "";
    if (u.startsWith("//") || u.startsWith("\\")) return "";
    if (/^(https?:|mailto:|tel:)/i.test(u)) return u;
    if (/^[a-z][a-z0-9+.-]*:/i.test(u)) return "";
    return u;
}
