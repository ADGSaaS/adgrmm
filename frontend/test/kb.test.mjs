// Knowledge base rendering without a browser: the sanitiser against attack strings, tables and the other Markdown the
// viewer supports, heading anchors, and the table of contents logic. Run with `node test/kb.test.mjs` (Node 22.18 or newer,
// which loads the .ts modules directly). The editor's converter is tested next to the backend, in backend/test/kb-convert.cjs.
import assert from "node:assert/strict";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import rehypeRaw from "rehype-raw";
import rehypeSanitize from "rehype-sanitize";
import { KB_SCHEMA, rehypeHeadingIds, remarkTameHtml, safeUrl } from "../lib/kb/markdown-pipeline.ts";
import * as ops from "../lib/kb/editor-ops.ts";
import { activeHeadingId, makeSlugger, parseMaxLevel, shouldShowToc, slugify, tocItems } from "../lib/kb/toc.ts";

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

function render(md) {
    const sink = { list: [] };
    const html = renderToStaticMarkup(
        createElement(ReactMarkdown, { remarkPlugins: [remarkGfm, remarkTameHtml], rehypePlugins: [rehypeRaw, [rehypeSanitize, KB_SCHEMA], [rehypeHeadingIds, { sink }]], urlTransform: safeUrl }, md),
    );
    return { html, headings: sink.list };
}

// ---------------------------------------------------------------- Markdown
check("GFM tables render as a real table with the cell text", () => {
    const { html } = render("| Capability | Technical detail |\n| --- | --- |\n| Remote desktop | WebRTC |\n| Alerts | Email \\| Teams |");
    assert.match(html, /<table><thead><tr><th>Capability<\/th><th>Technical detail<\/th><\/tr><\/thead><tbody><tr><td>Remote desktop<\/td><td>WebRTC<\/td><\/tr><tr><td>Alerts<\/td><td>Email \| Teams<\/td><\/tr><\/tbody><\/table>/);
});
check("table alignment, task lists, strikethrough and autolinks", () => {
    const { html } = render("| a | b |\n| :-- | --: |\n| 1 | 2 |\n\n- [x] done\n- [ ] todo\n\n~~gone~~ and https://example.com/x");
    assert.match(html, /<th style="text-align:left">a<\/th>/);
    assert.match(html, /<th style="text-align:right">b<\/th>/);
    assert.match(html, /<input type="checkbox" disabled="" checked=""\/>/);
    assert.match(html, /<del>gone<\/del>/);
    assert.match(html, /<a href="https:\/\/example.com\/x">/);
});
check("headings, lists, quotes, rules, code and images", () => {
    const { html } = render("# One\n\n1. a\n2. b\n\n> quote\n\n---\n\n```powershell\nGet-Service\n```\n\n![alt](https://example.com/i.png)");
    assert.match(html, /<h1 id="one">One<\/h1>/);
    assert.match(html, /<ol>/);
    assert.match(html, /<blockquote>/);
    assert.match(html, /<hr\/>/);
    assert.match(html, /<code class="language-powershell">Get-Service\n<\/code>/);
    assert.match(html, /<img src="https:\/\/example.com\/i.png" alt="alt"\/>/);
});
check("the allowed HTML subset works: tables, details, kbd, sub and sup", () => {
    const { html } = render("<details><summary>More</summary>\n\nHidden **text**\n\n</details>\n\nPress <kbd>Ctrl</kbd> H<sub>2</sub>O x<sup>2</sup>\n\n<table><tr><th>A</th></tr><tr><td colspan=\"2\">b</td></tr></table>");
    assert.match(html, /<details><summary>More<\/summary>/);
    assert.match(html, /<kbd>Ctrl<\/kbd>/);
    assert.match(html, /<sub>2<\/sub>/);
    assert.match(html, /<sup>2<\/sup>/);
    assert.match(html, /<table>/);
    assert.match(html, /colSpan="2"|colspan="2"/i);
});
check("text that only looks like a tag stays visible as text", () => {
    const { html } = render("Run it on <your-server> then press <enter>.");
    assert.match(html, /&lt;your-server&gt;/);
    assert.match(html, /&lt;enter&gt;/);
});
check("an old article written in the previous, smaller Markdown renders as before or better", () => {
    const old = "# Fix a stuck print queue\n\nRestart the **Print Spooler** service, then clear `C:\\Windows\\System32\\spool\\PRINTERS`.\n\n1. Open **Services**\n2. Restart `Print Spooler`\n\n- one\n- two\n\n> note\n\n```\ncode here\n```\n\nSee [the docs](https://example.com/docs) or https://example.com/plain.";
    const { html, headings } = render(old);
    assert.match(html, /<strong>Print Spooler<\/strong>/);
    assert.match(html, /<code>C:\\Windows\\System32\\spool\\PRINTERS<\/code>/);
    assert.match(html, /<li>Open <strong>Services<\/strong><\/li>/);
    assert.match(html, /<a href="https:\/\/example.com\/docs">the docs<\/a>/);
    assert.match(html, /<a href="https:\/\/example.com\/plain">https:\/\/example.com\/plain<\/a>/);
    assert.deepEqual(headings, [{ id: "fix-a-stuck-print-queue", level: 1, text: "Fix a stuck print queue" }]);
});

// ---------------------------------------------------------------- Attacks
const ATTACKS = [
    "<script>alert(1)</script>",
    "<img src=x onerror=alert(1)>",
    "<a href=\"javascript:alert(1)\">x</a>",
    "[x](javascript:alert(1))",
    "[x](JaVaScRiPt:alert(1))",
    "[x](data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==)",
    "![x](data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=)",
    "<iframe src=\"https://evil.test\"></iframe>",
    "<form action=\"https://evil.test\"><input name=p><button>go</button></form>",
    "<svg onload=alert(1)></svg>",
    "<math><mi xlink:href=\"javascript:alert(1)\">x</mi></math>",
    "<div onmouseover=\"alert(1)\" style=\"position:fixed\" id=\"x\" class=\"y\">hover</div>",
    "<a href=\"x\" onclick=\"alert(1)\" target=\"_top\" rel=\"opener\">x</a>",
    "<object data=\"x\"></object><embed src=\"x\">",
    "<style>body{display:none}</style>",
    "<link rel=stylesheet href=\"https://evil.test/x.css\">",
    "<meta http-equiv=\"refresh\" content=\"0;url=https://evil.test\">",
    "<base href=\"https://evil.test/\">",
    "<details open ontoggle=alert(1)><summary>x</summary></details>",
    "<input type=\"text\" autofocus onfocus=\"alert(1)\">",
    "<a href=\"&#106;avascript:alert(1)\">x</a>",
    "<a href=\" javascript:alert(1)\">x</a>",
    "<img src=\"//evil.test/x.png\">",
    "<img src=\"vbscript:x\">",
    "<table background=\"javascript:alert(1)\"><tr><td>x</td></tr></table>",
    "<video src=x onerror=alert(1)></video><audio src=x onerror=alert(1)></audio>",
    "<textarea>x</textarea><select><option>x</option></select>",
];
check("no attack string leaves a script, handler, frame, form, style or unsafe address in the page", () => {
    for (const a of ATTACKS) {
        const html = render(a).html.replace(/<link rel="preload"[^>]*>/g, "");
        assert.ok(!/<script|<iframe|<form|<object|<embed|<svg|<math|<style|<link|<meta|<base|<video|<audio|<textarea|<select|<button/i.test(html), `tag survived: ${a} -> ${html}`);
        assert.ok(!/\son[a-z]+\s*=/i.test(html), `handler survived: ${a} -> ${html}`);
        assert.ok(!/(href|src|background|action|formaction|xlink:href)=["']?\s*(javascript|vbscript|data):/i.test(html), `unsafe URL survived: ${a} -> ${html}`);
        assert.ok(!/(src|href)="\/\//i.test(html), `protocol-relative survived: ${a} -> ${html}`);
        assert.ok(!/\s(style|id|class|target|rel|autofocus)=/i.test(html.replace(/ style="text-align:(left|center|right)"/g, "").replace(/ class="(language-[\w#+.-]+|task-list-item|contains-task-list)"/g, "").replace(/<h[1-6] id="[^"]+"/g, "<h")), `attribute survived: ${a} -> ${html}`);
    }
});
check("safe links keep their address", () => {
    const { html } = render("[a](https://example.com/a) [m](mailto:a@b.test) [t](tel:+15550100) [r](/kb/x) [h](#top)");
    for (const h of ["https://example.com/a", "mailto:a@b.test", "tel:+15550100", "/kb/x", "#top"]) assert.ok(html.includes(`href="${h}"`), h);
});
check("an id written in a body cannot take over an anchor of the page", () => {
    const { html, headings } = render("<h2 id=\"setup\">A</h2>\n\n## Setup");
    assert.deepEqual(headings.map((h) => h.id), ["a", "setup"]);
    assert.equal((html.match(/id="setup"/g) ?? []).length, 1);
});
check("safeUrl", () => {
    for (const bad of ["javascript:x", " JAVASCRIPT:x", "data:text/html,x", "vbscript:x", "//evil.test/x", "\\\\evil.test\\x", "file:///etc/passwd", "blob:x"]) assert.equal(safeUrl(bad), "", bad);
    for (const ok of ["https://a.test/", "http://a.test", "mailto:a@b.test", "tel:123", "/x/y", "#a", "rel/path"]) assert.equal(safeUrl(ok), ok, ok);
});

// ---------------------------------------------------------------- Anchors and contents
check("slugs: Latin, accents, punctuation, empty, long", () => {
    assert.equal(slugify("Getting Started: Install & Run!"), "getting-started-install-run");
    assert.equal(slugify("Café Déjà Vu"), "café-déjà-vu");
    assert.equal(slugify("***"), "section");
    assert.equal(slugify(""), "section");
    assert.equal(slugify("a".repeat(200)).length, 80);
});
check("slugs: non-Latin text keeps its letters", () => {
    assert.equal(slugify("Привет, мир"), "привет-мир");
    assert.equal(slugify("安装 指南"), "安装-指南");
    assert.equal(slugify("مرحبا بالعالم"), "مرحبا-بالعالم");
    assert.equal(slugify("😀 🎉"), "section");
});
check("slugs: duplicates get a number, and a heading named like a number does not collide", () => {
    const s = makeSlugger();
    assert.deepEqual(["Setup", "Setup", "Setup", "setup-1", "Other"].map(s), ["setup", "setup-1", "setup-2", "setup-1-1", "other"]);
});
check("headings in a rendered body get unique anchors in document order", () => {
    const { headings, html } = render("# A\n\n## Setup\n\n### Setup\n\n## Setup\n\n#### Привет\n\n## ***");
    assert.deepEqual(headings.map((h) => h.id), ["a", "setup", "setup-1", "setup-2", "привет", "section"]);
    assert.deepEqual(headings.map((h) => h.level), [1, 2, 3, 2, 4, 2]);
    assert.match(html, /<h4 id="привет">/);
});
check("headings inside raw HTML and inside tables or lists are found too", () => {
    const { headings } = render("<h2>Raw <b>bold</b></h2>\n\n- ## In list");
    assert.deepEqual(headings.map((h) => h.text), ["Raw bold", "In list"]);
});
check("contents: indentation follows the level, the cap cuts deeper headings, gaps close up", () => {
    const hs = [{ id: "a", level: 2, text: "A" }, { id: "b", level: 3, text: "B" }, { id: "c", level: 5, text: "C" }, { id: "d", level: 2, text: "D" }, { id: "e", level: 4, text: "E" }];
    assert.deepEqual(tocItems(hs, 4).map((h) => [h.id, h.depth]), [["a", 0], ["b", 1], ["d", 0], ["e", 1]]);
    assert.deepEqual(tocItems(hs, 6).map((h) => [h.id, h.depth]), [["a", 0], ["b", 1], ["c", 2], ["d", 0], ["e", 1]]);
    assert.deepEqual(tocItems(hs, 2).map((h) => h.id), ["a", "d"]);
    assert.deepEqual(tocItems([{ id: "x", level: 3, text: "X" }, { id: "y", level: 4, text: "Y" }], 4).map((h) => h.depth), [0, 1]);
    assert.deepEqual(tocItems([], 4), []);
});
check("contents are hidden under three headings", () => {
    assert.equal(shouldShowToc([1, 2]), false);
    assert.equal(shouldShowToc([1, 2, 3]), true);
    assert.equal(shouldShowToc(tocItems([{ id: "a", level: 1, text: "a" }, { id: "b", level: 5, text: "b" }, { id: "c", level: 6, text: "c" }], 4)), false);
});
check("scroll-spy picks the last heading above the reading line", () => {
    const tops = [{ id: "a", top: -400 }, { id: "b", top: -20 }, { id: "c", top: 300 }];
    assert.equal(activeHeadingId(tops, 96), "b");
    assert.equal(activeHeadingId([{ id: "a", top: 500 }, { id: "b", top: 900 }], 96), "a");
    assert.equal(activeHeadingId([{ id: "a", top: 10 }, { id: "b", top: 90 }, { id: "c", top: 98 }], 96), "b");
    assert.equal(activeHeadingId([], 96), null);
});
check("the level cap setting is validated", () => {
    assert.equal(parseMaxLevel("3"), 3);
    assert.equal(parseMaxLevel("9"), 4);
    assert.equal(parseMaxLevel("x"), 4);
    assert.equal(parseMaxLevel(null), 4);
});

// ---------------------------------------------------------------- Editor toolbar
check("toolbar: bold and italic wrap, unwrap, keep edge spaces outside, and use a placeholder", () => {
    assert.deepEqual(ops.wrap("a word b", 2, 6, "**"), { text: "a **word** b", start: 4, end: 8 });
    assert.deepEqual(ops.wrap("a **word** b", 2, 10, "**"), { text: "a word b", start: 2, end: 6 });
    assert.equal(ops.wrap("x  y ", 1, 4, "*").text, "x  *y* ");
    assert.deepEqual(ops.wrap("", 0, 0, "**", "**", "bold text"), { text: "**bold text**", start: 2, end: 11 });
});
check("toolbar: headings set, change and clear the level of the selected lines", () => {
    assert.equal(ops.heading("title", 0, 0, 2).text, "## title");
    assert.equal(ops.heading("## title", 3, 3, 3).text, "### title");
    assert.equal(ops.heading("## title", 3, 3, 2).text, "title");
    assert.equal(ops.heading("### title", 0, 0, 0).text, "title");
    assert.equal(ops.heading("a\nb\nc", 0, 3, 1).text, "# a\n# b\nc");
});
check("toolbar: lists and quotes prefix every selected line, number them, and toggle off", () => {
    assert.equal(ops.prefixLines("a\nb", 0, 3, "bullet").text, "- a\n- b");
    assert.equal(ops.prefixLines("- a\n- b", 0, 7, "bullet").text, "a\nb");
    assert.equal(ops.prefixLines("a\nb\nc", 0, 5, "number").text, "1. a\n2. b\n3. c");
    assert.equal(ops.prefixLines("- a", 0, 3, "number").text, "1. a");
    assert.equal(ops.prefixLines("a", 0, 1, "task").text, "- [ ] a");
    assert.equal(ops.prefixLines("- [ ] a", 0, 7, "task").text, "a");
    assert.equal(ops.prefixLines("a\n\nb", 0, 4, "quote").text, "> a\n\n> b");
});
check("toolbar: code is inline for one line and a fenced block for several, with a longer fence when needed", () => {
    assert.equal(ops.code("run ls now", 4, 6).text, "run `ls` now");
    assert.equal(ops.code("a\nb", 0, 3).text, "```\na\nb\n```\n");
    assert.equal(ops.code("a ``` b\nc", 0, 9).text, "````\na ``` b\nc\n````\n");
});
check("toolbar: link and image keep the selection as the text and select the address", () => {
    const l = ops.link("see docs here", 4, 8);
    assert.equal(l.text, "see [docs](https://) here");
    assert.equal(l.text.slice(l.start, l.end), "https://");
    const i = ops.image("", 0, 0);
    assert.equal(i.text, "![description](https://)");
});
check("toolbar: a table is a header, a separator and the chosen number of rows, and goes on lines of its own", () => {
    const t = ops.tableMarkdown(2, 3);
    assert.equal(t, "| Heading 1 | Heading 2 | Heading 3 |\n| --- | --- | --- |\n|     |     |     |\n|     |     |     |");
    assert.equal(ops.tableMarkdown(0, 0).split("\n").length, 3);
    assert.equal(ops.tableMarkdown(999, 99).split("\n").length, 52);
    assert.equal(ops.insertBlock("before\nafter", 7, 7, "---").text, "before\n\n---\n\nafter");
    assert.equal(ops.insertBlock("", 0, 0, "x").text, "x\n");
});
check("a paste inside a fenced code block is known, so it is left as typed", () => {
    assert.equal(ops.insideFence("text\n```\ncode\n", 14), true);
    assert.equal(ops.insideFence("text\n```\ncode\n```\nmore", 20), false);
    assert.equal(ops.insideFence("no fence", 3), false);
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
