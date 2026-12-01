"use client";

// Renders an article body: GitHub-flavoured Markdown (tables, task lists, strikethrough, autolinks) plus a small safe subset of
// HTML. Nothing is put into the page as an HTML string: the body is parsed into a tree, cleaned against an allow list
// (lib/kb/markdown-pipeline.ts), and turned into React elements. Headings get stable anchors and a copy-link button, code blocks
// a copy button, tables scroll sideways on a phone, and links to other sites open in a new tab without leaking the page.
import * as React from "react";
import ReactMarkdown, { type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import { Check, Copy, Link2 } from "lucide-react";
import { cn } from "@/lib/utils";
import { toast } from "@/components/ui/use-toast";
import { KB_SCHEMA, rehypeHeadingIds, remarkTameHtml, safeUrl } from "@/lib/kb/markdown-pipeline";
import type { Heading } from "@/lib/kb/toc";

function nodeText(n: React.ReactNode): string {
    if (n == null || typeof n === "boolean") return "";
    if (typeof n === "string" || typeof n === "number") return String(n);
    if (Array.isArray(n)) return n.map(nodeText).join("");
    if (React.isValidElement(n)) return nodeText((n.props as { children?: React.ReactNode }).children);
    return "";
}

async function copyText(text: string): Promise<boolean> {
    try {
        await navigator.clipboard.writeText(text);
        return true;
    } catch {
        try {
            const ta = document.createElement("textarea");
            ta.value = text;
            ta.style.position = "fixed";
            ta.style.opacity = "0";
            document.body.appendChild(ta);
            ta.select();
            const ok = document.execCommand("copy");
            ta.remove();
            return ok;
        } catch {
            return false;
        }
    }
}

function CodeBlock({ children }: { children?: React.ReactNode }) {
    const [copied, setCopied] = React.useState(false);
    const text = nodeText(children).replace(/\n$/, "");
    return (
        <div className="group relative">
            <pre className="overflow-x-auto rounded-md border bg-muted/50 p-3 pr-12 text-sm [&>code]:font-mono">{children}</pre>
            <button
                type="button"
                aria-label="Copy code"
                title="Copy code"
                className="absolute right-2 top-2 inline-flex h-7 w-7 items-center justify-center rounded-md border bg-background/90 text-muted-foreground opacity-100 hover:text-foreground focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100"
                onClick={async () => {
                    if (await copyText(text)) {
                        setCopied(true);
                        setTimeout(() => setCopied(false), 1500);
                    } else toast({ title: "Could not copy", variant: "destructive" });
                }}
            >
                {copied ? <Check className="h-3.5 w-3.5" aria-hidden /> : <Copy className="h-3.5 w-3.5" aria-hidden />}
            </button>
        </div>
    );
}

const HEADING_CLASS: Record<number, string> = { 1: "text-xl font-semibold", 2: "text-lg font-semibold", 3: "text-base font-semibold", 4: "text-base font-medium", 5: "text-sm font-semibold", 6: "text-sm font-medium text-muted-foreground" };

function makeComponents(headingOffset: number, linkable: boolean): Components {
    const heading = (level: number) => {
        const H = function H({ id, children }: { id?: string; children?: React.ReactNode }) {
            const Tag = `h${Math.min(level + headingOffset, 6)}` as "h2";
            return (
                <Tag id={id} className={cn(HEADING_CLASS[level], "group mt-5 scroll-mt-20 first:mt-0")}>
                    {children}
                    {linkable && id ? (
                        <a
                            href={`#${id}`}
                            aria-label="Copy link to this section"
                            title="Copy link to this section"
                            className="ml-2 inline-flex align-middle text-muted-foreground opacity-100 hover:text-foreground focus-visible:opacity-100 sm:opacity-0 sm:group-hover:opacity-100"
                            onClick={async (e) => {
                                e.preventDefault();
                                const url = `${location.origin}${location.pathname}${location.search}#${id}`;
                                history.replaceState(null, "", `#${id}`);
                                document.getElementById(id)?.scrollIntoView({ behavior: "smooth", block: "start" });
                                toast({ title: (await copyText(url)) ? "Link to this section copied" : "Link set in the address bar" });
                            }}
                        >
                            <Link2 className="h-4 w-4" aria-hidden />
                        </a>
                    ) : null}
                </Tag>
            );
        };
        return H;
    };
    return {
        h1: heading(1),
        h2: heading(2),
        h3: heading(3),
        h4: heading(4),
        h5: heading(5),
        h6: heading(6),
        p: ({ children }) => <p className="leading-relaxed">{children}</p>,
        a: ({ href, children }) => {
            const h = href ?? "";
            if (h.startsWith("#")) return <a href={h} className="text-primary underline underline-offset-2">{children}</a>;
            const internal = h.startsWith("/");
            return (
                <a href={h} className="text-primary underline underline-offset-2" {...(internal ? {} : { target: "_blank", rel: "noopener noreferrer nofollow" })}>
                    {children}
                </a>
            );
        },
        img: ({ src, alt, width, height }) => (
            // eslint-disable-next-line @next/next/no-img-element
            <img src={typeof src === "string" && src ? src : undefined} alt={alt ?? ""} width={width} height={height} loading="lazy" decoding="async" referrerPolicy="no-referrer" className="h-auto max-w-full rounded-md border" />
        ),
        ul: ({ className, children }) => <ul className={cn("list-disc space-y-1 pl-6", className?.includes("contains-task-list") && "list-none pl-1")}>{children}</ul>,
        ol: ({ start, className, children }) => <ol start={start} className={cn("list-decimal space-y-1 pl-6", className?.includes("contains-task-list") && "list-none pl-1")}>{children}</ol>,
        li: ({ className, children }) => <li className={cn(className?.includes("task-list-item") && "flex items-start gap-2 [&>input]:mt-1", "[&>ol]:mt-1 [&>p]:my-1 [&>ul]:mt-1")}>{children}</li>,
        blockquote: ({ children }) => <blockquote className="space-y-2 border-l-4 pl-3 text-muted-foreground">{children}</blockquote>,
        hr: () => <hr className="my-4" />,
        pre: ({ children }) => <CodeBlock>{children}</CodeBlock>,
        code: ({ className, children }) => (className ? <code className={cn(className, "font-mono")}>{children}</code> : <code className="rounded bg-muted px-1 py-0.5 font-mono text-[0.9em]">{children}</code>),
        table: ({ children }) => (
            <div className="-mx-1 max-w-full overflow-x-auto px-1" tabIndex={0} role="region" aria-label="Table">
                <table className="w-full min-w-max border-collapse text-left text-sm">{children}</table>
            </div>
        ),
        thead: ({ children }) => <thead className="bg-muted/60">{children}</thead>,
        th: ({ children, style }) => <th style={style} className="border px-3 py-2 align-top font-semibold">{children}</th>,
        td: ({ children, style, colSpan, rowSpan }) => <td colSpan={colSpan} rowSpan={rowSpan} style={style} className="border px-3 py-2 align-top">{children}</td>,
        details: ({ children }) => <details className="rounded-md border bg-muted/20 px-3 py-2 [&>summary]:cursor-pointer [&>summary]:font-medium [&[open]>summary]:mb-2">{children}</details>,
        kbd: ({ children }) => <kbd className="rounded border bg-muted px-1.5 py-0.5 font-mono text-[0.85em] shadow-sm">{children}</kbd>,
        input: ({ checked }) => <input type="checkbox" checked={!!checked} disabled readOnly className="h-4 w-4 shrink-0 accent-[hsl(var(--primary))]" />,
    };
}

export type MarkdownProps = {
    text: string;
    className?: string;
    /** `#` is shown as a second-level heading by default, because the page title is the first. */
    headingOffset?: number;
    /** Called with the headings (anchor, level, text) each time the body is rendered. */
    onHeadings?: (headings: Heading[]) => void;
    /** Show the copy-link button on headings (not wanted where headings are only a preview). */
    linkableHeadings?: boolean;
};

export function Markdown({ text, className, headingOffset = 1, onHeadings, linkableHeadings = true }: MarkdownProps) {
    const sink = React.useRef<{ list: Heading[] }>({ list: [] });
    const components = React.useMemo(() => makeComponents(headingOffset, linkableHeadings), [headingOffset, linkableHeadings]);
    const remarkPlugins = React.useMemo(() => [remarkGfm, remarkTameHtml], []);
    const rehypePlugins = React.useMemo(() => [rehypeRaw, [rehypeSanitize, KB_SCHEMA], [rehypeHeadingIds, { sink: sink.current }]] as never, []);
    const body = String(text ?? "").replace(/\r\n?/g, "\n");
    const key = React.useRef("");
    React.useEffect(() => {
        if (!onHeadings) return;
        const sig = JSON.stringify(sink.current.list);
        if (sig === key.current) return;
        key.current = sig;
        onHeadings(sink.current.list);
    });
    return (
        <div className={cn("space-y-3 text-sm [overflow-wrap:anywhere]", className)}>
            <ReactMarkdown remarkPlugins={remarkPlugins} rehypePlugins={rehypePlugins} components={components} urlTransform={safeUrl}>
                {body}
            </ReactMarkdown>
        </div>
    );
}

/** Shows a search snippet where the server marked matches with << and >>. */
export function Snippet({ text }: { text: string }) {
    const parts = text.split(/(<<|>>)/);
    let on = false;
    return (
        <>
            {parts.map((p, n) => {
                if (p === "<<") { on = true; return null; }
                if (p === ">>") { on = false; return null; }
                return on ? <mark key={n} className="rounded bg-yellow-200/70 px-0.5 dark:bg-yellow-500/30">{p}</mark> : <React.Fragment key={n}>{p}</React.Fragment>;
            })}
        </>
    );
}
