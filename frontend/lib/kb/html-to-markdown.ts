// Turns pasted or imported HTML (BookStack, Confluence, web pages, Word and Outlook) into GitHub-flavoured Markdown.
//
// This one file is used twice, byte for byte: by the backend (BookStack import) and by the web app (the editor's paste handling).
// frontend/lib/kb/html-to-markdown.ts is a copy; test/kb-convert.cjs fails when the two differ. Edit both together.
//
// It never produces anything it did not understand: scripts, styles, forms, frames and unknown junk are dropped, ids, classes and
// inline styles are ignored (except where a style says bold, italic or struck through, which Word and Google Docs use), and links
// or images with an unsafe address are reduced to their text.
import { parseDocument } from "htmlparser2";
import type { ChildNode, Element } from "domhandler";

export type HtmlConversion = { markdown: string; warnings: string[] };
export type ConvertOptions = {
    /** Relative links and images are made absolute against this address (an imported page's own site). */
    baseUrl?: string;
    /** Rewrites an image address, for example to a copy kept in this system. Return null to drop the image. */
    mapImage?: (absoluteSrc: string, alt: string) => string | null;
};

const BR = "\u0001"; // a line break inside a run of text, resolved when the paragraph is finished

const DROP = new Set(["script", "style", "head", "title", "meta", "link", "noscript", "iframe", "frame", "frameset", "object", "embed", "svg", "canvas", "template", "button", "select", "textarea", "audio", "video", "map", "applet", "base", "datalist", "dialog", "math"]);
const BLOCK = new Set(["address", "article", "aside", "blockquote", "body", "center", "dd", "details", "dir", "div", "dl", "dt", "fieldset", "figcaption", "figure", "footer", "form", "h1", "h2", "h3", "h4", "h5", "h6", "header", "hgroup", "hr", "html", "li", "main", "menu", "nav", "ol", "p", "pre", "section", "summary", "table", "tbody", "thead", "tfoot", "tr", "td", "th", "caption", "ul"]);

const EMBEDS = new Set(["iframe", "frame", "object", "embed", "video", "audio", "applet"]);

type State = { strong: boolean; em: boolean; del: boolean; code: boolean };
type Ctx = { warnings: Set<string>; opts: ConvertOptions };

const isTag = (n: ChildNode): n is Element => n.type === "tag" || n.type === "script" || n.type === "style";
const attr = (el: Element, name: string): string => String(el.attribs?.[name] ?? "");
const classes = (el: Element): string[] => attr(el, "class").toLowerCase().split(/\s+/).filter(Boolean);
const styleHas = (el: Element, re: RegExp): boolean => re.test(attr(el, "style").toLowerCase().replace(/\s+/g, ""));

function noteDropped(el: Element, ctx: { warnings: Set<string> }) {
    if (EMBEDS.has(el.name)) ctx.warnings.add("An embedded frame, video or object was left out.");
}

function hasBlock(n: ChildNode): boolean {
    if (!isTag(n)) return false;
    return n.children.some((c) => isTag(c) && !DROP.has(c.name) && (BLOCK.has(c.name) || hasBlock(c)));
}

function textOf(nodes: ChildNode[]): string {
    let s = "";
    for (const n of nodes) {
        if (n.type === "text") s += (n as any).data;
        else if (isTag(n)) {
            if (DROP.has(n.name)) continue;
            if (n.name === "br") s += "\n";
            else s += textOf(n.children);
        }
    }
    return s;
}

/** Characters that mean something in Markdown, made literal. Underscores inside a word are left alone. */
function escapeText(s: string): string {
    return s
        .replace(/\\/g, "\\\\")
        .replace(/([*`~[\]<])/g, "\\$1")
        .replace(/_/g, (m, off: number, str: string) => (/[\p{L}\p{N}]/u.test(str[off - 1] ?? "") && /[\p{L}\p{N}]/u.test(str[off + 1] ?? "") ? m : "\\_"))
        .replace(/&(?=#?[a-zA-Z0-9]+;)/g, "&amp;");
}

/** A line that would start a list, heading, quote or rule gets its first character escaped. */
function escapeLineStart(line: string): string {
    return line
        .replace(/^(\s*)([#>+-])(?=\s|$)/, "$1\\$2")
        .replace(/^(\s*)(\d+)([.)])(?=\s|$)/, "$1$2\\$3")
        .replace(/^(\s*)([-*_=])(?=\1*\2{2,}\s*$)/, "$1\\$2");
}

function finishParagraph(run: string, asCell: boolean): string {
    let t = run.replace(/[ \t\f]+/g, " ");
    t = t.split(BR).map((p) => p.trim()).join(BR);
    t = t.replace(new RegExp(`^${BR}+|${BR}+$`, "g"), "");
    t = t.replace(new RegExp(`${BR}{2,}`, "g"), BR);
    if (asCell) return t.split(BR).join("<br>").trim();
    return t.split(BR).map(escapeLineStart).join("  \n").trim();
}

function indentBlock(s: string, pad: string): string {
    return s.split("\n").map((l) => (l ? pad + l : l)).join("\n");
}

function fenceFor(content: string, ch: "`" | "~" = "`"): string {
    let longest = 0;
    for (const m of content.matchAll(ch === "`" ? /`+/g : /~+/g)) longest = Math.max(longest, m[0].length);
    return ch.repeat(Math.max(3, longest + 1));
}

function absolute(url: string, base?: string): string | null {
    const raw = url.trim();
    if (!raw) return null;
    if (/^(javascript|vbscript|data|file|blob|cid):/i.test(raw)) return null;
    try {
        const u = new URL(raw, base || "http://relative.invalid/");
        if (u.hostname === "relative.invalid") return raw.replace(/\s/g, "%20");
        if (!/^(https?:|mailto:|tel:)$/.test(u.protocol)) return null;
        return u.toString();
    } catch {
        return /^(#|\/|\.{1,2}\/|[\w-]+(\/|$))/.test(raw) && !/^[a-z][a-z0-9+.-]*:/i.test(raw) ? raw.replace(/\s/g, "%20") : null;
    }
}

const destination = (u: string) => u.replace(/\(/g, "%28").replace(/\)/g, "%29").replace(/</g, "%3C").replace(/>/g, "%3E").replace(/[\r\n]+/g, "");

function wrap(marker: string, inner: string): string {
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(inner)!;
    if (!m[2].replace(new RegExp(BR, "g"), "").trim()) return inner;
    return `${m[1]}${marker}${m[2]}${marker}${m[3]}`;
}

/* ----------------------------------------- inline ----------------------------------------- */

function inlineNode(n: ChildNode, ctx: Ctx, st: State): string {
    if (n.type === "text") {
        const data = String((n as any).data).replace(/[​‌‍﻿]/g, "");
        const t = data.replace(/[ \t\r\n\f ]+/g, " ");
        return st.code ? t : escapeText(t);
    }
    if (!isTag(n)) return "";
    return inlineElement(n, ctx, st);
}

function inlineChildren(nodes: ChildNode[], ctx: Ctx, st: State): string {
    let out = "";
    for (const n of nodes) out += inlineNode(n, ctx, st);
    return out;
}

function inlineElement(el: Element, ctx: Ctx, st: State): string {
    const name = el.name;
    if (DROP.has(name)) { noteDropped(el, ctx); return ""; }
    switch (name) {
        case "br":
            return BR;
        case "wbr":
            return "";
        case "b":
        case "strong": {
            // Google Docs wraps a whole document in <b style="font-weight:normal">
            if (st.strong || styleHas(el, /(^|;)font-weight:(normal|400)/)) return inlineChildren(el.children, ctx, st);
            return wrap("**", inlineChildren(el.children, ctx, { ...st, strong: true }));
        }
        case "i":
        case "em":
        case "cite":
        case "var":
        case "dfn": {
            if (st.em) return inlineChildren(el.children, ctx, st);
            return wrap("*", inlineChildren(el.children, ctx, { ...st, em: true }));
        }
        case "s":
        case "strike":
        case "del": {
            if (st.del) return inlineChildren(el.children, ctx, st);
            return wrap("~~", inlineChildren(el.children, ctx, { ...st, del: true }));
        }
        case "code":
        case "tt":
        case "samp": {
            if (st.code) return inlineChildren(el.children, ctx, st);
            const text = textOf(el.children).replace(/[\r\n\t ]+/g, " ");
            if (!text.trim()) return text ? " " : "";
            const fence = "`".repeat(Math.max(1, ...[...text.matchAll(/`+/g)].map((m) => m[0].length + 1), 1));
            const pad = text.startsWith("`") || text.endsWith("`") || (text.startsWith(" ") && text.endsWith(" ") && text.trim()) ? " " : "";
            return `${fence}${pad}${text}${pad}${fence}`;
        }
        case "kbd":
        case "sub":
        case "sup": {
            const inner = inlineChildren(el.children, ctx, st);
            return inner.trim() ? `<${name}>${inner.trim()}</${name}>` : inner;
        }
        case "a": return anchor(el, ctx, st);
        case "img": return image(el, ctx);
        case "input": {
            // a task list box; anything else is a form control and is dropped
            if (attr(el, "type").toLowerCase() === "checkbox") return el.attribs && "checked" in el.attribs ? "[x] " : "[ ] ";
            return "";
        }
        case "span":
        case "font":
        case "label":
        case "mark":
        case "u":
        case "ins":
        case "small":
        case "big":
        case "abbr":
        case "time":
        case "q":
        default: {
            if (name === "span" || name === "font") {
                const bold = !st.strong && styleHas(el, /(^|;)font-weight:(bold|[6-9]00)/);
                const ital = !st.em && styleHas(el, /(^|;)font-style:italic/);
                const strike = !st.del && styleHas(el, /(^|;)text-decoration[^;]*line-through/);
                const st2 = { ...st, strong: st.strong || bold, em: st.em || ital, del: st.del || strike };
                let inner = inlineChildren(el.children, ctx, st2);
                if (strike) inner = wrap("~~", inner);
                if (ital) inner = wrap("*", inner);
                if (bold) inner = wrap("**", inner);
                return inner;
            }
            if (name === "q") return `"${inlineChildren(el.children, ctx, st)}"`;
            return inlineChildren(el.children, ctx, st);
        }
    }
}

function anchor(el: Element, ctx: Ctx, st: State): string {
    const inner = inlineChildren(el.children, ctx, st);
    const href = attr(el, "href").trim();
    if (!href || href.startsWith("#")) return inner; // in-page anchors (BookStack's bkmrk links) mean nothing once pasted
    const url = absolute(href, ctx.opts.baseUrl);
    if (!url) {
        ctx.warnings.add("A link with an unsafe address was reduced to its text.");
        return inner;
    }
    const label = inner.replace(new RegExp(BR, "g"), " ");
    if (!label.trim()) return `<${destination(url)}>`;
    const m = /^(\s*)([\s\S]*?)(\s*)$/.exec(label)!;
    return `${m[1]}[${m[2]}](${destination(url)})${m[3]}`;
}

function image(el: Element, ctx: Ctx): string {
    const src = attr(el, "src").trim() || attr(el, "data-src").trim();
    const alt = attr(el, "alt").replace(/\s+/g, " ").trim();
    const label = alt.replace(/([[\]\\])/g, "\\$1");
    if (/^data:/i.test(src)) {
        ctx.warnings.add("An embedded (data:) image was left out. Upload it and add it again.");
        return alt ? `*(image: ${escapeText(alt)})*` : "";
    }
    const url = absolute(src, ctx.opts.baseUrl);
    if (!url || !/^(https?:\/\/|\/|\.{0,2}\/|[\w-]+\/)/i.test(url)) {
        if (src) ctx.warnings.add("An image that is not on the web (a local or mail attachment) was left out.");
        return alt ? `*(image: ${escapeText(alt)})*` : "";
    }
    let finalUrl: string | null = url;
    if (ctx.opts.mapImage) finalUrl = ctx.opts.mapImage(url, alt);
    if (!finalUrl) return alt ? `*(image: ${escapeText(alt)})*` : "";
    return `![${label}](${destination(finalUrl)})`;
}

/* ----------------------------------------- blocks ----------------------------------------- */

function convertChildren(nodes: ChildNode[], ctx: Ctx, st: State, asCell = false): string[] {
    const blocks: string[] = [];
    let run = "";
    const flush = () => {
        const p = finishParagraph(run, asCell);
        run = "";
        if (p) blocks.push(p);
    };
    for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.type !== "text" && !isTag(n)) continue;
        if (n.type === "text") { run += inlineNode(n, ctx, st); continue; }
        const el = n as Element;
        if (DROP.has(el.name)) { noteDropped(el, ctx); continue; }
        if (isMsoList(el)) {
            flush();
            const group: Element[] = [];
            while (i < nodes.length) {
                const m = nodes[i];
                if (isTag(m) && isMsoList(m)) { group.push(m); i++; } else if (m.type === "text" && !String((m as any).data).trim()) i++; else break;
            }
            i--;
            blocks.push(msoList(group, ctx, st));
            continue;
        }
        if (!BLOCK.has(el.name) && !hasBlock(el)) { run += inlineElement(el, ctx, st); continue; }
        flush();
        for (const b of blockElement(el, ctx, st, asCell)) if (b) blocks.push(b);
    }
    flush();
    return blocks;
}

function blockElement(el: Element, ctx: Ctx, st: State, asCell: boolean): string[] {
    const name = el.name;
    if (/^h[1-6]$/.test(name)) {
        const text = finishParagraph(inlineChildren(el.children, ctx, st), true).replace(/<br>/g, " ").replace(/^(\*\*|\*)+|(\*\*|\*)+$/g, "").trim();
        if (!text) return [];
        return asCell ? [`**${text}**`] : [`${"#".repeat(Number(name[1]))} ${text}`];
    }
    switch (name) {
        case "hr": return asCell ? [] : ["---"];
        case "pre": return [codeBlock(el, asCell)];
        case "blockquote": {
            const inner = convertChildren(el.children, ctx, st, asCell).join("\n\n");
            if (!inner) return [];
            return [asCell ? inner : inner.split("\n").map((l) => (l ? `> ${l}` : ">")).join("\n")];
        }
        case "ul":
        case "ol":
        case "menu":
        case "dir": return [list(el, ctx, st, asCell)];
        case "table": return table(el, ctx, st, asCell);
        case "details": {
            const summary = el.children.find((c): c is Element => isTag(c) && c.name === "summary");
            const rest = el.children.filter((c) => c !== summary);
            const body = convertChildren(rest, ctx, st, asCell).join("\n\n");
            const s = summary ? finishParagraph(inlineChildren(summary.children, ctx, st), true) : "Details";
            return [`<details>\n<summary>${s.replace(/<br>/g, " ")}</summary>\n\n${body}\n\n</details>`];
        }
        case "dl": {
            const out: string[] = [];
            for (const c of el.children) {
                if (!isTag(c)) continue;
                const t = convertChildren(c.children, ctx, st, asCell).join(" ");
                if (!t) continue;
                out.push(c.name === "dt" ? `**${t.replace(/\*\*/g, "")}**` : t);
            }
            return out;
        }
        case "figcaption": {
            const t = finishParagraph(inlineChildren(el.children, ctx, st), true);
            return t ? [`*${t.replace(/\*/g, "")}*`] : [];
        }
        case "li":
        case "dd":
        case "dt":
        case "td":
        case "th":
        case "tr":
        case "tbody":
        case "thead":
        case "tfoot":
        case "caption":
        default:
            return convertChildren(el.children, ctx, st, asCell);
    }
}

function codeBlock(el: Element, asCell: boolean): string {
    const codeChild = el.children.find((c): c is Element => isTag(c) && c.name === "code");
    let text = textOf(el.children).replace(/\r\n?/g, "\n");
    if (text.startsWith("\n")) text = text.slice(1);
    text = text.replace(/[\s ]+$/g, "").replace(/ /g, " ");
    if (asCell) return `\`${text.replace(/\s*\n\s*/g, " ").replace(/`/g, "'")}\``;
    const hint = [...classes(el), ...(codeChild ? classes(codeChild) : []), attr(el, "data-lang"), attr(el, "data-language")].join(" ");
    const lang = /(?:language|lang|brush:|highlight-source)[-:\s]*([a-z0-9#+_.-]+)/i.exec(hint)?.[1]?.toLowerCase() ?? "";
    const fence = fenceFor(text);
    return `${fence}${/^[a-z0-9#+_.-]+$/.test(lang) ? lang : ""}\n${text}\n${fence}`;
}

function list(el: Element, ctx: Ctx, st: State, asCell: boolean): string {
    const ordered = el.name === "ol";
    let n = ordered ? Number.parseInt(attr(el, "start"), 10) : 1;
    if (!Number.isFinite(n)) n = 1;
    const items: string[] = [];
    for (const li of el.children) {
        if (!isTag(li) || li.name !== "li") {
            // text or a nested list placed straight inside the list (invalid but common)
            if (isTag(li) && (li.name === "ul" || li.name === "ol") && items.length) items[items.length - 1] += "\n" + indentBlock(list(li, ctx, st, asCell), "  ");
            continue;
        }
        const blocks = convertChildren(li.children, ctx, st, asCell);
        if (!blocks.length) continue;
        const marker = ordered ? `${n++}. ` : "- ";
        const pad = " ".repeat(marker.length);
        let body = marker + indentBlock(blocks[0], pad).slice(pad.length);
        for (let i = 1; i < blocks.length; i++) {
            const nested = /^([-*+]|\d+[.)]) /.test(blocks[i]) && !blocks[i].startsWith("---");
            body += (nested ? "\n" : "\n\n") + indentBlock(blocks[i], pad);
        }
        items.push(body);
    }
    const loose = items.some((it) => /\n\n/.test(it));
    return items.join(loose ? "\n\n" : "\n");
}

function isMsoList(el: Element): boolean {
    return el.name === "p" && classes(el).some((c) => c.startsWith("msolistparagraph"));
}

function msoList(items: Element[], ctx: Ctx, st: State): string {
    const lines: string[] = [];
    const counters: number[] = [];
    for (const p of items) {
        const level = Math.max(1, Number(/level(\d+)/i.exec(attr(p, "style"))?.[1] ?? 1));
        // The visible bullet or number sits between "if !supportLists" and "endif" markers: it is dropped, and it tells ordered from unordered.
        const kept: ChildNode[] = [];
        let bullet = "";
        let inBullet = false;
        for (const c of p.children) {
            const data = c.type === "comment" || c.type === "directive" ? String((c as any).data) : null;
            if (data !== null && /supportLists/i.test(data) && !/endif/i.test(data)) { inBullet = true; continue; }
            if (data !== null && /endif/i.test(data)) { inBullet = false; continue; }
            if (inBullet) bullet += textOf([c]);
            else kept.push(c);
        }
        const ordered = /^\s*(\d+|[a-zA-Z]|[ivxIVX]+)[.)]/.test(bullet.replace(/ /g, " "));
        counters.length = level;
        counters[level - 1] = (counters[level - 1] ?? 0) + 1;
        const text = finishParagraph(inlineChildren(kept, ctx, st), true).replace(/<br>/g, " ");
        if (!text) continue;
        lines.push(`${"   ".repeat(level - 1)}${ordered ? `${counters[level - 1]}.` : "-"} ${text}`);
    }
    return lines.join("\n");
}

/* ----------------------------------------- tables ----------------------------------------- */

type Cell = { text: string; header: boolean; align: "" | "left" | "center" | "right" };

function cellText(el: Element, ctx: Ctx, st: State): string {
    const parts = convertChildren(el.children, ctx, st, true);
    return parts.join("<br>").replace(/\n+/g, "<br>").replace(/(<br>\s*){2,}/g, "<br>").replace(/^(<br>\s*)+|(<br>\s*)+$/g, "").replace(/\s+/g, " ").replace(/\|/g, "\\|").trim();
}

function tableRows(el: Element): { row: Element; inHead: boolean }[] {
    const out: { row: Element; inHead: boolean }[] = [];
    const visit = (e: Element, inHead: boolean) => {
        for (const c of e.children) {
            if (!isTag(c)) continue;
            if (c.name === "tr") out.push({ row: c, inHead });
            else if (c.name === "thead") visit(c, true);
            else if (c.name === "tbody" || c.name === "tfoot") visit(c, false);
            // a table inside a cell is handled as that cell's text, so tables nested straight in a table are skipped
        }
    };
    visit(el, false);
    return out;
}

function table(el: Element, ctx: Ctx, st: State, asCell: boolean): string[] {
    const rows = tableRows(el);
    if (!rows.length) return [];
    const grid: (Cell | null)[][] = [];
    rows.forEach(({ row }, r) => {
        const line: (Cell | null)[] = grid[r] ?? (grid[r] = []);
        let col = 0;
        const cells = row.children.filter((c): c is Element => isTag(c) && (c.name === "td" || c.name === "th"));
        for (const c of cells) {
            while (line[col]) col++; // skip columns taken by a cell spanning down from above
            const colspan = Math.min(Math.max(Number.parseInt(attr(c, "colspan"), 10) || 1, 1), 50);
            const rowspan = Math.min(Math.max(Number.parseInt(attr(c, "rowspan"), 10) || 1, 1), 50);
            const al = (attr(c, "align") || /text-align:\s*(left|center|right)/i.exec(attr(c, "style"))?.[1] || "").toLowerCase();
            const cell: Cell = { text: cellText(c, ctx, st), header: c.name === "th", align: al === "left" || al === "center" || al === "right" ? al : "" };
            for (let dr = 0; dr < rowspan; dr++) {
                const target = grid[r + dr] ?? (grid[r + dr] = []);
                for (let dc = 0; dc < colspan; dc++) target[col + dc] = dr === 0 && dc === 0 ? cell : { text: "", header: cell.header, align: cell.align };
            }
            col += colspan;
        }
    });
    const width = Math.max(...grid.map((g) => g?.length ?? 0), 0);
    if (!width) return [];
    const full = grid.map((g) => Array.from({ length: width }, (_, i) => g?.[i] ?? { text: "", header: false, align: "" as const }));
    const out: string[] = [];
    const caption = el.children.find((c): c is Element => isTag(c) && c.name === "caption");
    if (caption) {
        const t = finishParagraph(inlineChildren(caption.children, ctx, st), true).replace(/<br>/g, " ");
        if (t && !asCell) out.push(`**${t.replace(/\*\*/g, "")}**`);
    }
    if (asCell) {
        // markdown cannot hold a table inside a table: flatten it into "a / b" text
        const flat = full.map((r) => r.map((c) => c.text).filter(Boolean).join(" / ")).filter(Boolean).join("<br>");
        return flat ? [flat] : [];
    }
    // The header is the head rows, or a first row of header cells; with neither, the first row serves as the header (GFM needs one).
    const aligns = Array.from({ length: width }, (_, i) => full.find((r) => r[i].header)?.[i].align || full[0][i].align);
    const line = (r: Cell[]) => `| ${r.map((c) => c.text || " ").join(" | ")} |`;
    const sep = `| ${aligns.map((a) => (a === "left" ? ":---" : a === "center" ? ":---:" : a === "right" ? "---:" : "---")).join(" | ")} |`;
    const body = full.slice(1).map(line);
    out.push([line(full[0]), sep, ...body].join("\n"));
    return out;
}

/* ----------------------------------------- entry points ----------------------------------------- */

/** HTML in, Markdown and a list of things that could not be kept out. */
export function convertHtml(html: string, opts: ConvertOptions = {}): HtmlConversion {
    const ctx: Ctx = { warnings: new Set(), opts };
    const doc = parseDocument(String(html ?? ""), { decodeEntities: true, lowerCaseTags: true, lowerCaseAttributeNames: true });
    const blocks = convertChildren(doc.children as ChildNode[], ctx, { strong: false, em: false, del: false, code: false });
    return { markdown: blocks.join("\n\n").replace(/\n{3,}/g, "\n\n").trim(), warnings: [...ctx.warnings] };
}

export function htmlToMarkdown(html: string, opts: ConvertOptions = {}): string {
    return convertHtml(html, opts).markdown;
}

/** True when text looks like HTML markup rather than prose that happens to contain a "<". */
export function looksLikeHtml(text: string): boolean {
    return /<\/?(p|div|span|table|thead|tbody|tr|td|th|h[1-6]|ul|ol|li|br|a|img|pre|code|strong|b|em|i|blockquote|section|article|hr|colgroup|col|details|summary)(\s[^<>]*)?\/?>/i.test(text);
}

const BLOCK_START = /^[ \t]*<(table|div|ul|ol|pre|blockquote|section|article|details|h[1-6]|p)\b/i;

/**
 * For a body that is Markdown with raw HTML blocks in it (a table pasted as markup, say): converts only the HTML blocks and leaves
 * the Markdown, including fenced code, alone. A body that is HTML all the way through is converted whole.
 */
export function convertHtmlInMarkdown(text: string, opts: ConvertOptions = {}): { markdown: string; changed: boolean; warnings: string[] } {
    const src = String(text ?? "").replace(/\r\n?/g, "\n");
    const warnings: string[] = [];
    const t = src.trim();
    if (/^<(!doctype|html|body|meta|style|div|table|p|h[1-6]|ul|ol|section|article)\b/i.test(t) && looksLikeHtml(t) && !t.includes("```")) {
        const r = convertHtml(src, opts);
        return { markdown: r.markdown, changed: r.markdown !== src.trim(), warnings: r.warnings };
    }
    const lines = src.split("\n");
    const out: string[] = [];
    let changed = false;
    let fence: string | null = null;
    for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        const f = /^\s*(`{3,}|~{3,})/.exec(line);
        if (f) {
            if (!fence) fence = f[1][0].repeat(f[1].length);
            else if (line.trim().startsWith(fence) && /^\s*[`~]+\s*$/.test(line)) fence = null;
            out.push(line);
            continue;
        }
        const m = !fence ? BLOCK_START.exec(line) : null;
        if (!m) { out.push(line); continue; }
        const tag = m[1].toLowerCase();
        const open = new RegExp(`<${tag}(?=[\\s>/])`, "gi");
        const close = new RegExp(`</${tag}\\s*>`, "gi");
        let depth = 0;
        let end = -1;
        for (let j = i; j < lines.length && end < 0; j++) {
            depth += (lines[j].match(open) ?? []).length - (lines[j].match(close) ?? []).length;
            if (depth <= 0) end = j;
        }
        if (end < 0) { out.push(line); continue; }
        const r = convertHtml(lines.slice(i, end + 1).join("\n"), opts);
        warnings.push(...r.warnings);
        out.push("", r.markdown, "");
        changed = true;
        i = end;
    }
    return { markdown: changed ? out.join("\n").replace(/\n{3,}/g, "\n\n").trim() : src, changed, warnings: [...new Set(warnings)] };
}
