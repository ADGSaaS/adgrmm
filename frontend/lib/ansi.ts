// lib/ansi.ts
//
// Turns text that may hold ANSI colour codes into styled segments. Output from a device is untrusted: this never produces HTML. Callers render
// each segment's text as a plain React text node, so nothing in the output can become markup. Every escape sequence that is not a colour or
// text style (cursor moves, title changes, and so on) is dropped.

export type AnsiStyle = { fg?: string; bg?: string; bold?: boolean; dim?: boolean; italic?: boolean; underline?: boolean };
export type AnsiSegment = { text: string; style: AnsiStyle };

const BASIC = ["#6b7280", "#ef4444", "#22c55e", "#eab308", "#3b82f6", "#d946ef", "#06b6d4", "#e5e7eb"];
const BRIGHT = ["#9ca3af", "#f87171", "#4ade80", "#facc15", "#60a5fa", "#e879f9", "#22d3ee", "#ffffff"];

function color256(n: number): string | undefined {
    if (!Number.isFinite(n) || n < 0 || n > 255) return undefined;
    if (n < 8) return BASIC[n];
    if (n < 16) return BRIGHT[n - 8];
    if (n >= 232) { const v = 8 + (n - 232) * 10; return `rgb(${v},${v},${v})`; }
    const i = n - 16;
    const c = (x: number) => (x === 0 ? 0 : 55 + x * 40);
    return `rgb(${c(Math.floor(i / 36))},${c(Math.floor((i % 36) / 6))},${c(i % 6)})`;
}

function applySgr(style: AnsiStyle, params: number[]): AnsiStyle {
    let s: AnsiStyle = { ...style };
    for (let i = 0; i < params.length; i++) {
        const p = params[i];
        if (p === 0) s = {};
        else if (p === 1) s.bold = true;
        else if (p === 2) s.dim = true;
        else if (p === 3) s.italic = true;
        else if (p === 4) s.underline = true;
        else if (p === 22) { s.bold = false; s.dim = false; }
        else if (p === 23) s.italic = false;
        else if (p === 24) s.underline = false;
        else if (p >= 30 && p <= 37) s.fg = BASIC[p - 30];
        else if (p === 39) s.fg = undefined;
        else if (p >= 40 && p <= 47) s.bg = BASIC[p - 40];
        else if (p === 49) s.bg = undefined;
        else if (p >= 90 && p <= 97) s.fg = BRIGHT[p - 90];
        else if (p >= 100 && p <= 107) s.bg = BRIGHT[p - 100];
        else if (p === 38 || p === 48) {
            const target = p === 38 ? "fg" : "bg";
            if (params[i + 1] === 5) { s[target] = color256(params[i + 2]); i += 2; }
            else if (params[i + 1] === 2) {
                const [r, g, b] = [params[i + 2], params[i + 3], params[i + 4]].map((x) => Math.min(255, Math.max(0, (x as number) | 0)));
                s[target] = `rgb(${r},${g},${b})`;
                i += 4;
            }
        }
    }
    return s;
}

// CSI sequences (ESC [ ... final byte), OSC sequences (ESC ] ... BEL or ESC \), and lone two-character escapes.
const ESC = /\u001b(?:\[([0-9;:?<=>]*)([ -/]*[@-~])|\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[@-Z\\-_])/g;

/** Splits one block of text into styled segments. `start` carries the style across lines. */
export function parseAnsi(text: string, start: AnsiStyle = {}): { segments: AnsiSegment[]; end: AnsiStyle } {
    const segments: AnsiSegment[] = [];
    let style = start;
    let last = 0;
    const push = (t: string) => { if (t) segments.push({ text: t, style }); };
    for (const m of text.matchAll(ESC)) {
        push(text.slice(last, m.index));
        last = (m.index ?? 0) + m[0].length;
        if (m[2] === "m") {
            const params = (m[1] ?? "").split(/[;:]/).map((x) => (x === "" ? 0 : Number(x))).filter((x) => Number.isFinite(x));
            style = applySgr(style, params.length ? params : [0]);
        }
    }
    push(text.slice(last));
    // a stray escape character left over must not be shown as a control character
    for (const seg of segments) seg.text = seg.text.replace(/\u001b/g, "");
    return { segments, end: style };
}

export const hasAnsi = (text: string) => text.includes("\u001b");
/** The text without any escape sequences: what a copy or a download should hold. */
export const stripAnsi = (text: string) => text.replace(ESC, "").replace(/\u001b/g, "");
