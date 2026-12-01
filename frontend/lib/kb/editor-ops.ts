// What the editor's toolbar does to the text: each function takes the text and the selection and returns the new text and selection.
// Plain functions with no imports, so a Node test can load them directly.

export type Edit = { text: string; start: number; end: number };

const lineStart = (t: string, i: number) => t.lastIndexOf("\n", i - 1) + 1;
const lineEnd = (t: string, i: number) => {
    const n = t.indexOf("\n", i);
    return n < 0 ? t.length : n;
};

/** True when position `pos` is inside a fenced code block (an odd number of fence lines come before it). */
export function insideFence(text: string, pos: number): boolean {
    const before = text.slice(0, pos).split("\n");
    let open: string | null = null;
    // the line the cursor is on is not counted: a fence being typed does not make the line after it code yet
    for (let i = 0; i < before.length - 1; i++) {
        const m = /^\s{0,3}(`{3,}|~{3,})/.exec(before[i]);
        if (!m) continue;
        if (!open) open = m[1];
        else if (before[i].trim().startsWith(open[0].repeat(open.length)) && /^\s*[`~]+\s*$/.test(before[i])) open = null;
    }
    return open !== null;
}

/** Wraps the selection (or a placeholder) in markers, or takes them off when they are already there. */
export function wrap(text: string, start: number, end: number, before: string, after = before, placeholder = "text"): Edit {
    const sel = text.slice(start, end);
    if (sel && sel.startsWith(before) && sel.endsWith(after) && sel.length >= before.length + after.length) {
        const inner = sel.slice(before.length, sel.length - after.length);
        return { text: text.slice(0, start) + inner + text.slice(end), start, end: start + inner.length };
    }
    if (!sel && text.slice(start - before.length, start) === before && text.slice(end, end + after.length) === after && start >= before.length) {
        return { text: text.slice(0, start - before.length) + text.slice(end + after.length), start: start - before.length, end: start - before.length };
    }
    const body = sel || placeholder;
    // spaces at the edges of the selection stay outside the markers, or the markers would not work
    const lead = /^\s*/.exec(body)![0];
    const trail = body.trim() ? /\s*$/.exec(body)![0] : "";
    const core = body.slice(lead.length, body.length - trail.length);
    const out = text.slice(0, start) + lead + before + core + after + trail + text.slice(end);
    const s = start + lead.length + before.length;
    return { text: out, start: s, end: s + core.length };
}

/** Sets the heading level of the line(s) the selection is on; level 0 makes it plain text again; the same level again takes it off. */
export function heading(text: string, start: number, end: number, level: number): Edit {
    const a = lineStart(text, start);
    const b = lineEnd(text, end);
    const lines = text.slice(a, b).split("\n");
    const current = (l: string) => /^(#{1,6})\s/.exec(l)?.[1].length ?? 0;
    const same = lines.every((l) => current(l) === level);
    const out = lines.map((l) => {
        const plain = l.replace(/^#{1,6}\s+/, "");
        return level === 0 || same ? plain : `${"#".repeat(level)} ${plain}`;
    }).join("\n");
    return { text: text.slice(0, a) + out + text.slice(b), start: a, end: a + out.length };
}

/** Starts each selected line with a list marker ("- ", "1. ", "- [ ] ", "> "), or takes it off when all of them have it. */
export function prefixLines(text: string, start: number, end: number, kind: "bullet" | "number" | "task" | "quote"): Edit {
    const a = lineStart(text, start);
    const b = lineEnd(text, end);
    const lines = text.slice(a, b).split("\n");
    const re = kind === "bullet" ? /^(\s*)[-*+]\s(?!\[[ xX]\]\s)/ : kind === "number" ? /^(\s*)\d+[.)]\s/ : kind === "task" ? /^(\s*)[-*+]\s\[[ xX]\]\s/ : /^(\s*)>\s?/;
    const all = lines.every((l) => !l.trim() || re.test(l));
    let n = 0;
    const out = lines.map((l) => {
        if (all) return l.replace(re, "$1");
        if (!l.trim() && lines.length > 1) return l;
        const stripped = l.replace(/^(\s*)([-*+]\s(\[[ xX]\]\s)?|\d+[.)]\s|>\s?)/, "$1");
        n++;
        const mark = kind === "bullet" ? "- " : kind === "number" ? `${n}. ` : kind === "task" ? "- [ ] " : "> ";
        const indent = /^\s*/.exec(stripped)![0];
        return indent + mark + stripped.slice(indent.length);
    }).join("\n");
    return { text: text.slice(0, a) + out + text.slice(b), start: a, end: a + out.length };
}

/** Code: a selection over several lines becomes a fenced block, anything else inline code. */
export function code(text: string, start: number, end: number): Edit {
    const sel = text.slice(start, end);
    if (!sel.includes("\n")) return wrap(text, start, end, "`", "`", "code");
    let longest = 0;
    for (const m of sel.matchAll(/`+/g)) longest = Math.max(longest, m[0].length);
    const fence = "`".repeat(Math.max(3, longest + 1));
    const lead = start > 0 && text[start - 1] !== "\n" ? "\n" : "";
    const block = `${lead}${fence}\n${sel.replace(/\n$/, "")}\n${fence}\n`;
    return { text: text.slice(0, start) + block + text.slice(end), start: start + lead.length + fence.length + 1, end: start + lead.length + fence.length + 1 + sel.replace(/\n$/, "").length };
}

export function link(text: string, start: number, end: number, url = "https://"): Edit {
    const sel = text.slice(start, end) || "link text";
    const out = `[${sel}](${url})`;
    const s = start + sel.length + 3;
    return { text: text.slice(0, start) + out + text.slice(end), start: s, end: s + url.length };
}

export function image(text: string, start: number, end: number, url = "https://"): Edit {
    const sel = text.slice(start, end) || "description";
    const out = `![${sel}](${url})`;
    const s = start + sel.length + 4;
    return { text: text.slice(0, start) + out + text.slice(end), start: s, end: s + url.length };
}

/** A table with a header row and `rows` rows below it, as GitHub-flavoured Markdown. */
export function tableMarkdown(rows: number, cols: number): string {
    const r = Math.min(Math.max(Math.floor(rows) || 1, 1), 50);
    const c = Math.min(Math.max(Math.floor(cols) || 1, 1), 12);
    const row = (cell: (i: number) => string) => `| ${Array.from({ length: c }, (_, i) => cell(i)).join(" | ")} |`;
    return [row((i) => `Heading ${i + 1}`), row(() => "---"), ...Array.from({ length: r }, () => row(() => "   "))].join("\n");
}

/** Puts a block (a table, a rule) on lines of its own, with a blank line before and after. */
export function insertBlock(text: string, start: number, end: number, block: string): Edit {
    const before = text.slice(0, start);
    const after = text.slice(end);
    const lead = !before ? "" : before.endsWith("\n\n") ? "" : before.endsWith("\n") ? "\n" : "\n\n";
    const trail = !after ? "\n" : after.startsWith("\n\n") ? "" : after.startsWith("\n") ? "\n" : "\n\n";
    const s = before.length + lead.length;
    return { text: before + lead + block + trail + after, start: s, end: s + block.length };
}

/** Inserts text where the selection is, replacing the selection. */
export function insertText(text: string, start: number, end: number, insert: string): Edit {
    const p = start + insert.length;
    return { text: text.slice(0, start) + insert + text.slice(end), start: p, end: p };
}
