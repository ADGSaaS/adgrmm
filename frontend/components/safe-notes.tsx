"use client";
// Release notes shown safely: the text is parsed into a small subset of Markdown (headings, bullet lists, paragraphs, **bold**, `code`,
// and [text](https://...) links) and built as React elements. No HTML from the notes is ever inserted into the page.
import * as React from "react";

function inline(text: string, keyBase: string): React.ReactNode[] {
    const out: React.ReactNode[] = [];
    const re = /(\*\*([^*]{1,200})\*\*)|(`([^`]{1,200})`)|(\[([^\]]{1,200})\]\((https:\/\/[^\s)]{1,300})\))|(https:\/\/[^\s)<>]{1,300})/g;
    let last = 0;
    let m: RegExpExecArray | null;
    let i = 0;
    while ((m = re.exec(text))) {
        if (m.index > last) out.push(text.slice(last, m.index));
        const k = `${keyBase}-${i++}`;
        if (m[2] !== undefined) out.push(<strong key={k}>{m[2]}</strong>);
        else if (m[4] !== undefined) out.push(<code key={k} className="rounded bg-muted px-1 py-0.5 text-[0.85em]">{m[4]}</code>);
        else if (m[6] !== undefined) out.push(<a key={k} href={m[7]} target="_blank" rel="noopener noreferrer" className="underline underline-offset-2">{m[6]}</a>);
        else if (m[8] !== undefined) out.push(<a key={k} href={m[8]} target="_blank" rel="noopener noreferrer" className="break-all underline underline-offset-2">{m[8]}</a>);
        last = m.index + m[0].length;
    }
    if (last < text.length) out.push(text.slice(last));
    return out;
}

export function SafeNotes({ text, className = "" }: { text: string; className?: string }) {
    const blocks: React.ReactNode[] = [];
    let list: string[] = [];
    let para: string[] = [];
    const flushList = () => {
        if (!list.length) return;
        const items = list;
        const n = blocks.length;
        blocks.push(<ul key={`u${n}`} className="ml-5 list-disc space-y-0.5">{items.map((t, i) => <li key={i}>{inline(t, `l${n}-${i}`)}</li>)}</ul>);
        list = [];
    };
    const flushPara = () => {
        if (!para.length) return;
        const n = blocks.length;
        blocks.push(<p key={`p${n}`}>{inline(para.join(" "), `p${n}`)}</p>);
        para = [];
    };
    for (const raw of String(text ?? "").replace(/\r/g, "").split("\n").slice(0, 400)) {
        const line = raw.replace(/\s+$/, "");
        const h = /^(#{1,6})\s+(.*)$/.exec(line);
        const b = /^\s*[-*]\s+(.*)$/.exec(line);
        if (!line.trim()) { flushList(); flushPara(); }
        else if (h) { flushList(); flushPara(); const n = blocks.length; blocks.push(<h4 key={`h${n}`} className="pt-1 font-semibold">{inline(h[2], `h${n}`)}</h4>); }
        else if (b) { flushPara(); list.push(b[1]); }
        else { flushList(); para.push(line.trim()); }
    }
    flushList();
    flushPara();
    if (!blocks.length) return <p className={`text-sm text-muted-foreground ${className}`}>No release notes were published.</p>;
    return <div className={`grid gap-2 text-sm ${className}`}>{blocks}</div>;
}
