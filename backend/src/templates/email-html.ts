// The HTML side of the system emails: escaping, the sanitiser for edited templates, plain text to HTML and back, and the
// shared frame every email is wrapped in. Pure (no database, no network), so it can be tested alone.
//
// Rules that hold for every email:
//   * a variable's value is HTML-escaped when it is put into HTML, so a customer name cannot add markup,
//   * stored templates and the finished message both go through the sanitiser (an allow list: no scripts, no event handlers,
//     no forms, no frames, no style sheets, and only http, https, mailto and tel links),
//   * a link that is filled in by a variable is checked again after it is filled in.

const MAX_HTML = 200_000;

export function escapeHtml(s: string): string {
    return String(s ?? "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

/** A value for a place inside HTML: escaped, and line breaks kept. */
export function valueToHtml(s: string): string {
    return escapeHtml(s).replace(/\r\n?|\n/g, "<br>");
}

const NAMED: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'", nbsp: " " };
/** Undoes the entities a browser would undo, enough to read attribute values and to make plain text. */
export function decodeEntities(s: string): string {
    return s.replace(/&(#x[0-9a-f]{1,6}|#[0-9]{1,7}|[a-z]{2,6});/gi, (m, e: string) => {
        if (e[0] === "#") {
            const code = e[1].toLowerCase() === "x" ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
            return code > 0 && code < 0x110000 ? String.fromCodePoint(code) : "";
        }
        return NAMED[e.toLowerCase()] ?? m;
    });
}

const VARIABLE_ONLY = /^\{\{\s*[a-z_][a-z0-9_]*\s*\}\}/i;

/**
 * A link is kept only when it is http, https, mailto or tel (or starts with a {{variable}}, which is checked again once filled in).
 * Control characters and spaces inside the scheme are how "java script:" tricks work, so they are removed before looking.
 */
export function safeUrl(raw: string, allowVariable = false): string | null {
    const decoded = decodeEntities(String(raw ?? ""));
    const url = decoded.trim();
    if (!url || url.length > 2000) return null;
    if (allowVariable && VARIABLE_ONLY.test(url)) return url;
    const probe = [...url].filter((c) => { const n = c.charCodeAt(0); return !(n <= 0x20 || (n >= 0x7f && n <= 0x9f) || (n >= 0x200b && n <= 0x200f) || n === 0x2028 || n === 0x2029 || n === 0xfeff); }).join("").toLowerCase();
    if (/^(https?:\/\/[^/?#]|mailto:[^\s]|tel:[0-9+()\-.]{3,})/.test(probe)) return url;
    return null;
}

const TAGS = new Set([
    "a", "b", "strong", "i", "em", "u", "s", "br", "hr", "p", "div", "span", "h1", "h2", "h3", "h4", "ul", "ol", "li", "blockquote", "pre", "code", "small",
    "table", "thead", "tbody", "tr", "td", "th", "img", "center", "sub", "sup",
]);
const VOID = new Set(["br", "hr", "img"]);
/** Tags dropped together with everything inside them. */
const DROP_WITH_CONTENT = new Set(["script", "style", "iframe", "object", "embed", "svg", "math", "template", "noscript", "textarea", "select", "applet", "frameset", "title", "head"]);

const STYLE_PROPS = new Set([
    "color", "background-color", "font-size", "font-weight", "font-style", "font-family", "text-align", "text-decoration", "line-height", "letter-spacing",
    "padding", "padding-top", "padding-right", "padding-bottom", "padding-left", "margin", "margin-top", "margin-right", "margin-bottom", "margin-left",
    "border", "border-top", "border-right", "border-bottom", "border-left", "border-color", "border-width", "border-style", "border-radius", "border-collapse",
    "width", "max-width", "min-width", "height", "vertical-align", "white-space", "display",
]);
const STYLE_VALUE_OK = /^[a-z0-9#%.,\s()\-+'"/*!:_]+$/i;

function cleanStyle(raw: string): string {
    const out: string[] = [];
    for (const part of decodeEntities(raw).split(";")) {
        const i = part.indexOf(":");
        if (i < 1) continue;
        const prop = part.slice(0, i).trim().toLowerCase();
        const value = part.slice(i + 1).trim();
        if (!STYLE_PROPS.has(prop) || !value || value.length > 200 || !STYLE_VALUE_OK.test(value)) continue;
        if (/url\s*\(|expression|javascript|@import|behaviou?r|binding|\\|\/\*/i.test(value)) continue;
        if (prop === "display" && !/^(block|inline|inline-block|none|table|table-cell)$/i.test(value)) continue;
        out.push(`${prop}:${value}`);
    }
    return out.join(";");
}

type Attr = [string, string];

/** Reads the attributes of one tag's text (after the name). Quoted and unquoted values; anything odd is skipped. */
function readAttrs(s: string): Attr[] {
    const attrs: Attr[] = [];
    let i = 0;
    const n = s.length;
    while (i < n) {
        while (i < n && /[\s/]/.test(s[i])) i++;
        const start = i;
        while (i < n && !/[\s=/>]/.test(s[i])) i++;
        const name = s.slice(start, i).toLowerCase();
        while (i < n && /\s/.test(s[i])) i++;
        let value = "";
        if (s[i] === "=") {
            i++;
            while (i < n && /\s/.test(s[i])) i++;
            const q = s[i];
            if (q === '"' || q === "'") {
                const end = s.indexOf(q, i + 1);
                value = s.slice(i + 1, end < 0 ? n : end);
                i = end < 0 ? n : end + 1;
            } else {
                const vs = i;
                while (i < n && !/\s/.test(s[i])) i++;
                value = s.slice(vs, i);
            }
        }
        if (name && attrs.length < 30) attrs.push([name, value]);
    }
    return attrs;
}

/** The end of a tag that starts at `from` (just after "<"), honouring quotes. -1 when it never ends. */
function tagEnd(html: string, from: number): number {
    let q = "";
    for (let i = from; i < html.length; i++) {
        const c = html[i];
        if (q) { if (c === q) q = ""; }
        else if (c === '"' || c === "'") q = c;
        else if (c === ">") return i;
    }
    return -1;
}

const attrOut = (k: string, v: string) => ` ${k}="${escapeHtml(v)}"`;

function safeAttrs(tag: string, attrs: Attr[]): string {
    let out = "";
    for (const [k, v] of attrs) {
        if (k === "style") {
            const s = cleanStyle(v);
            if (s) out += attrOut("style", s);
        } else if (k === "title" || k === "alt") {
            out += attrOut(k, decodeEntities(v).slice(0, 300));
        } else if (tag === "a" && k === "href") {
            const u = safeUrl(v, true);
            if (u) out += attrOut("href", u);
        } else if (tag === "img" && k === "src") {
            const u = safeUrl(v, true);
            if (u && !/^(mailto|tel):/i.test(u)) out += attrOut("src", u);
        } else if ((tag === "td" || tag === "th") && (k === "colspan" || k === "rowspan") && /^[0-9]{1,2}$/.test(v)) {
            out += attrOut(k, v);
        } else if ((tag === "table" || tag === "td" || tag === "th" || tag === "img" || tag === "tr") && (k === "width" || k === "height") && /^[0-9]{1,4}%?$/.test(v)) {
            out += attrOut(k, v);
        } else if ((tag === "td" || tag === "th" || tag === "table" || tag === "tr") && k === "align" && /^(left|right|center)$/i.test(v)) {
            out += attrOut(k, v.toLowerCase());
        } else if (tag === "table" && (k === "cellpadding" || k === "cellspacing" || k === "border") && /^[0-9]{1,2}$/.test(v)) {
            out += attrOut(k, v);
        } else if ((tag === "td" || tag === "th" || tag === "table" || tag === "tr") && k === "bgcolor" && /^#[0-9a-f]{3,6}$/i.test(v)) {
            out += attrOut(k, v);
        } else if (k === "role" && v === "presentation") {
            out += attrOut(k, v);
        }
    }
    if (tag === "a" && / href="/.test(out)) out += ' rel="noopener noreferrer"';
    return out;
}

/**
 * Cleans HTML to the allow list above. Always returns well formed markup (open tags are closed). Anything not on the list loses its
 * tag but keeps its text, except scripts, styles, frames and the like, which lose their content too.
 */
export function sanitizeHtml(input: string): string {
    const html = String(input ?? "").slice(0, MAX_HTML);
    let out = "";
    const stack: string[] = [];
    let i = 0;
    const n = html.length;
    while (i < n) {
        const lt = html.indexOf("<", i);
        if (lt < 0) { out += html.slice(i); break; }
        out += html.slice(i, lt);
        i = lt;
        if (html.startsWith("<!--", i)) {
            const end = html.indexOf("-->", i + 4);
            i = end < 0 ? n : end + 3;
            continue;
        }
        const next = html[i + 1] ?? "";
        if (!/[a-zA-Z/!?]/.test(next)) { out += "&lt;"; i++; continue; }
        const end = tagEnd(html, i + 1);
        if (end < 0) { out += "&lt;"; i++; continue; }
        const inner = html.slice(i + 1, end);
        i = end + 1;
        if (inner[0] === "!" || inner[0] === "?") continue; // doctype, processing instructions
        const closing = inner[0] === "/";
        const m = /^\/?\s*([a-zA-Z][a-zA-Z0-9]*)/.exec(inner);
        if (!m) continue;
        const tag = m[1].toLowerCase();
        if (!closing && DROP_WITH_CONTENT.has(tag)) {
            const re = new RegExp(`</${tag}\\s*>`, "gi");
            re.lastIndex = i;
            const close = re.exec(html);
            i = close ? close.index + close[0].length : n;
            continue;
        }
        if (!TAGS.has(tag)) continue;
        if (closing) {
            const at = stack.lastIndexOf(tag);
            if (at < 0 || VOID.has(tag)) continue;
            while (stack.length > at) out += `</${stack.pop()}>`;
            continue;
        }
        const attrs = readAttrs(inner.slice(m[0].length));
        out += `<${tag}${safeAttrs(tag, attrs)}>`;
        if (!VOID.has(tag) && stack.length < 200) stack.push(tag);
    }
    while (stack.length) out += `</${stack.pop()}>`;
    return out;
}

/** The first problem a stored template would have, as a sentence, or null. Used to say what was taken out when something is saved. */
export function sanitizeReport(input: string): { html: string; changed: boolean } {
    const html = sanitizeHtml(input);
    const squash = (s: string) => decodeEntities(s).replace(/\s+/g, "").replace(/<br\/?>/gi, "<br>").toLowerCase();
    return { html, changed: squash(html) !== squash(input.slice(0, MAX_HTML)) };
}

const URL_IN_TEXT = /https?:\/\/[^\s<>"']+/g;

/** Plain text as the body of an email: paragraphs and line breaks kept, web addresses turned into links. Everything is escaped. */
export function textToHtml(text: string, style = "margin:0 0 14px 0"): string {
    const paras = String(text ?? "").replace(/\r\n?/g, "\n").split(/\n{2,}/).filter((p) => p.trim() !== "");
    return paras
        .map((p) => {
            const escaped = escapeHtml(p).replace(URL_IN_TEXT, (u) => {
                const trail = /[.,;:!?)\]]+$/.exec(u)?.[0] ?? "";
                const core = trail ? u.slice(0, -trail.length) : u;
                const href = safeUrl(core);
                return href ? `<a href="${core}">${core}</a>${trail}` : u;
            });
            return `<p style="${style}">${escaped.replace(/\n/g, "<br>")}</p>`;
        })
        .join("\n");
}

/** Plain text from HTML: for the text part of a message that was written as HTML. */
export function htmlToText(html: string): string {
    let s = String(html ?? "");
    s = s.replace(/<a\b[^>]*\bhref="([^"]*)"[^>]*>([\s\S]*?)<\/a>/gi, (_m, href: string, label: string) => {
        const text = decodeEntities(label.replace(/<[^>]*>/g, "")).trim();
        const url = decodeEntities(href);
        return !url || text === url || /^(mailto|tel):/i.test(url) && text.includes(url.replace(/^(mailto|tel):/i, "")) ? text || url : `${text} (${url})`;
    });
    s = s.replace(/<br\s*\/?>/gi, "\n").replace(/<\/(p|div|h[1-4]|tr|li|blockquote|pre|table)>/gi, "\n\n").replace(/<li\b[^>]*>/gi, "- ").replace(/<\/t[dh]>/gi, "  ").replace(/<hr\s*\/?>/gi, "\n---\n");
    s = s.replace(/<[^>]*>/g, "");
    return decodeEntities(s)
        .replace(/\r\n?/g, "\n")
        .split("\n")
        .map((l) => l.replace(/[ \t ]+$/g, "").replace(/^[ \t]{2,}/, ""))
        .join("\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
}

/* ------------------------------ the shared frame ------------------------------ */

export type FrameSettings = {
    enabled: boolean;
    /** #rrggbb */
    accent: string;
    /** http or https address of the logo, or null for none. */
    logoUrl: string | null;
    orgName: string;
    /** Sanitised HTML that replaces the built-in header, or null. */
    headerHtml: string | null;
    /** Sanitised HTML that replaces the built-in footer, or null. */
    footerHtml: string | null;
    /** Text put after every message ("Best regards, the Acme team"). */
    signature: string;
    /** Address, phone, web: shown in the footer. */
    companyDetails: string;
    /** A line at the end: why the person gets this, or how to stop it. */
    footerNote: string;
};

export const DEFAULT_ACCENT = "#2563eb";
export const STOCK_HEADER = "<h1>{{org_name}}</h1>";
export const STOCK_FOOTER_PREFIX = "<p>Copyright";

/** Fills {{org_name}}, {{company_details}} and {{year}} in a header or footer, escaped. Unknown names become empty. */
export function fillFrameText(template: string, f: Pick<FrameSettings, "orgName" | "companyDetails">, year = new Date().getUTCFullYear()): string {
    const values: Record<string, string> = { org_name: f.orgName, company_details: f.companyDetails, year: String(year) };
    return template.replace(/\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}/gi, (_m, name: string) => valueToHtml(values[name.toLowerCase()] ?? ""));
}

const FONT = "-apple-system,BlinkMacSystemFont,'Segoe UI',Roboto,Helvetica,Arial,sans-serif";

/** The whole message: the header, the content, the signature and the footer, as one email-safe table. */
export function renderFrame(frame: FrameSettings, o: { subject: string; contentHtml: string }): string {
    // With the frame switched off the message is just its own content (an HTML wording still needs a document around it).
    if (!frame.enabled) {
        return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(o.subject)}</title></head><body style="margin:0;padding:16px;font-family:${FONT};font-size:15px;line-height:1.5;color:#111827">${o.contentHtml}</body></html>`;
    }
    const accent = /^#[0-9a-f]{6}$/i.test(frame.accent) ? frame.accent : DEFAULT_ACCENT;
    const logo = frame.logoUrl && safeUrl(frame.logoUrl) && /^https?:/i.test(frame.logoUrl) ? frame.logoUrl : null;
    const header = frame.headerHtml
        ? sanitizeHtml(fillFrameText(frame.headerHtml, frame))
        : `${logo ? `<img src="${escapeHtml(logo)}" alt="${escapeHtml(frame.orgName)}" style="max-height:48px;max-width:240px;border:0;display:block;margin:0 0 8px 0">` : ""}` +
          (frame.orgName ? `<div style="font-size:20px;font-weight:600;color:#111827">${escapeHtml(frame.orgName)}</div>` : "");
    const details = frame.companyDetails.trim() ? `<div style="margin:0 0 6px 0">${valueToHtml(frame.companyDetails)}</div>` : "";
    const note = frame.footerNote.trim() ? `<div style="margin:6px 0 0 0">${valueToHtml(frame.footerNote)}</div>` : "";
    const footer = frame.footerHtml ? sanitizeHtml(fillFrameText(frame.footerHtml, frame)) : `${details}${note}`;
    const sig = frame.signature.trim() ? `<div style="margin:18px 0 0 0;color:#374151">${valueToHtml(frame.signature)}</div>` : "";
    const cell = (style: string, inner: string) => `<tr><td style="${style}">${inner}</td></tr>`;
    return (
        `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${escapeHtml(o.subject)}</title></head>` +
        `<body style="margin:0;padding:0;background-color:#f3f4f6"><table role="presentation" width="100%" cellpadding="0" cellspacing="0" style="background-color:#f3f4f6"><tr><td align="center" style="padding:24px 12px">` +
        `<table role="presentation" width="600" cellpadding="0" cellspacing="0" style="width:100%;max-width:600px;background-color:#ffffff;border-radius:8px;border-collapse:separate;font-family:${FONT};font-size:15px;line-height:1.5;color:#111827">` +
        cell(`height:6px;line-height:6px;font-size:0;background-color:${accent};border-radius:8px 8px 0 0`, "&nbsp;") +
        (header ? cell("padding:20px 28px 8px 28px", header) : "") +
        cell("padding:12px 28px 24px 28px", `${o.contentHtml}${sig}`) +
        (footer ? cell("padding:16px 28px 20px 28px;border-top:1px solid #e5e7eb;font-size:12px;line-height:1.5;color:#6b7280", footer) : "") +
        `</table></td></tr></table></body></html>`
    );
}
