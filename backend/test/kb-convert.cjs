// The HTML to Markdown converter used by the knowledge base editor (paste) and the BookStack import, and its link to
// the web app's copy: the tester's BookStack table, every kind of paste the editor sees, unsafe input, mixed bodies.
//   (needs `npx tsc -p tsconfig.json` first, like the other flows; no database is used)
"use strict";
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const dist = (p) => require(path.join(__dirname, "..", "dist", p));
const { convertHtml, htmlToMarkdown, looksLikeHtml, convertHtmlInMarkdown } = dist("kb/html-to-markdown.js");

let passed = 0, failed = 0;
function check(name, fn) {
    try { fn(); passed++; console.log(`ok   ${name}`); } catch (e) { failed++; console.log(`FAIL ${name}: ${e.message}`); }
}

// The shape of the table the tester copied out of BookStack: table id "bkmrk-...", a colgroup, header cells in the first
// row of the body, and two stray newlines inside every cell.
const ROWS = [
    ["Capability", "Technical detail"],
    ["Remote desktop", "WebRTC video, up to 60 fps"],
    ["Remote shell", "PowerShell, cmd and bash"],
    ["Patching", "Windows Update and winget"],
    ["Monitoring", "CPU, memory, disk and services"],
    ["Alerts", "Email, Teams, Slack and webhooks"],
    ["Scripting", "Run | schedule | review"],
    ["Ticketing", "Built-in help desk & knowledge base"],
];
const bookstackTable = (rows) =>
    `<table id="bkmrk-capabilitytechnical-"><colgroup><col></col><col></col></colgroup><tbody>` +
    rows.map((r, i) => `<tr>${r.map((c) => (i === 0 ? `<th>${c}\n\n</th>` : `<td>${c.replace(/&/g, "&amp;")}\n\n</td>`)).join("")}</tr>`).join("") +
    `</tbody></table>`;

check("the tester's BookStack table becomes a 2-column, 8-row GFM table with the exact cell text", () => {
    const md = htmlToMarkdown(bookstackTable(ROWS));
    const lines = md.split("\n");
    assert.equal(lines.length, 9, "header + separator + 7 rows");
    assert.equal(lines[1], "| --- | --- |");
    const cells = (l) => l.replace(/^\| /, "").replace(/ \|$/, "").split(/(?<!\\) \| /).map((c) => c.replace(/\\\|/g, "|"));
    const got = [lines[0], ...lines.slice(2)].map(cells);
    assert.equal(got.length, 8);
    for (const r of got) assert.equal(r.length, 2);
    assert.deepEqual(got, ROWS);
    assert.ok(!/bkmrk|<|\n\n\n/.test(md), "no ids, tags or stray blank lines");
});
check("the converted table is exactly the text a person would have typed", () => {
    const md = htmlToMarkdown(bookstackTable(ROWS.slice(0, 3)));
    assert.equal(md, "| Capability | Technical detail |\n| --- | --- |\n| Remote desktop | WebRTC video, up to 60 fps |\n| Remote shell | PowerShell, cmd and bash |");
});
check("a table with a head, alignment, spans and a nested list in a cell", () => {
    const md = htmlToMarkdown(`<table><thead><tr><th align="left">A</th><th style="text-align:right">B</th></tr></thead><tbody><tr><td rowspan="2">x</td><td><ul><li>one</li><li>two</li></ul></td></tr><tr><td>y<br>z</td></tr><tr><td colspan="2">wide</td></tr></tbody></table>`);
    assert.equal(md, "| A | B |\n| :--- | ---: |\n| x | - one<br>- two |\n|   | y<br>z |\n| wide |   |");
});
check("a table without header cells uses its first row as the header", () => {
    assert.equal(htmlToMarkdown("<table><tr><td>a</td><td>b</td></tr><tr><td>1</td><td>2</td></tr></table>"), "| a | b |\n| --- | --- |\n| 1 | 2 |");
});
check("headings, paragraphs, emphasis, links, images and rules", () => {
    const md = htmlToMarkdown(`<h2 id="bkmrk-x" class="a">Title <small>here</small></h2><p>Some <strong>bold</strong>, <em>italic</em>, <del>gone</del> and <code>code</code>. <a href="https://example.com/a(b)" title="t">a link</a> <img src="https://example.com/i.png" alt="pic"></p><hr><h4>Deep</h4>`);
    assert.equal(md, "## Title here\n\nSome **bold**, *italic*, ~~gone~~ and `code`. [a link](https://example.com/a%28b%29) ![pic](https://example.com/i.png)\n\n---\n\n#### Deep");
});
check("emphasis keeps its spaces outside the markers and empty emphasis disappears", () => {
    assert.equal(htmlToMarkdown("<p>a<b> bold </b>b<i></i><strong> </strong>c</p>"), "a **bold** b c");
});
check("lists: nested, ordered with a start, task items, and paragraphs inside items", () => {
    const md = htmlToMarkdown(`<ul><li>a<ul><li>a1</li><li>a2</li></ul></li><li><p>b</p><p>b2</p></li></ul><ol start="3"><li>c</li><li>d</li></ol><ul><li><input type="checkbox" checked> done</li><li><input type="checkbox"> todo</li></ul>`);
    assert.equal(md, "- a\n  - a1\n  - a2\n\n- b\n\n  b2\n\n3. c\n4. d\n\n- [x] done\n- [ ] todo");
});
check("code blocks keep their text, take the language from the class, and use a longer fence when needed", () => {
    assert.equal(htmlToMarkdown(`<pre id="bkmrk-1"><code class="language-powershell">Get-Service | Where Status -eq 'Running'\n  Restart-Service Spooler\n</code></pre>`), "```powershell\nGet-Service | Where Status -eq 'Running'\n  Restart-Service Spooler\n```");
    assert.equal(htmlToMarkdown("<pre>a ``` b</pre>"), "````\na ``` b\n````");
    assert.equal(htmlToMarkdown("<p>use <code>a`b</code> now</p>"), "use ``a`b`` now");
});
check("blockquotes, details, definition lists and figures", () => {
    assert.equal(htmlToMarkdown("<blockquote><p>one</p><p>two</p></blockquote>"), "> one\n>\n> two");
    assert.equal(htmlToMarkdown("<details><summary>More</summary><p>Hidden</p></details>"), "<details>\n<summary>More</summary>\n\nHidden\n\n</details>");
    assert.equal(htmlToMarkdown("<dl><dt>Term</dt><dd>Meaning</dd></dl>"), "**Term**\n\nMeaning");
    assert.equal(htmlToMarkdown(`<figure><img src="https://e.test/a.png" alt="a"><figcaption>Caption</figcaption></figure>`), "![a](https://e.test/a.png)\n\n*Caption*");
});
check("kbd, sub and sup survive as the safe HTML the viewer allows", () => {
    assert.equal(htmlToMarkdown("<p>Press <kbd>Ctrl</kbd>+<kbd>C</kbd> H<sub>2</sub>O x<sup>2</sup></p>"), "Press <kbd>Ctrl</kbd>+<kbd>C</kbd> H<sub>2</sub>O x<sup>2</sup>");
});
check("markdown characters in plain text are made literal, so they are not read as markup", () => {
    assert.equal(htmlToMarkdown("<p>2 * 3 * 4, snake_case, _under_, [x], &lt;tag&gt;, a|b, 1. not a list</p>"), "2 \\* 3 \\* 4, snake_case, \\_under\\_, \\[x\\], \\<tag>, a|b, 1. not a list");
    assert.equal(htmlToMarkdown("<p># not a heading</p><p>- not a bullet</p><p>1. nor this</p>"), "\\# not a heading\n\n\\- not a bullet\n\n1\\. nor this");
});
check("scripts, styles, forms, frames, comments, event handlers and ids are all gone", () => {
    const md = htmlToMarkdown(`<style>p{color:red}</style><script>alert(1)</script><p id="x" onclick="evil()" style="color:red">Hello<iframe src="https://evil.test"></iframe><!-- hidden --> <button>Press</button><input type="text" value="secret"></p><form action="/x"><p>Inside</p><textarea>t</textarea></form>`);
    assert.equal(md, "Hello\n\nInside");
});
check("unsafe links and images are reduced to their text, data images are left out with a warning", () => {
    const r = convertHtml(`<p><a href="javascript:alert(1)">click</a> <a href="data:text/html;base64,AAAA">d</a> <a href="vbscript:x">v</a> <img src="data:image/png;base64,AAAA" alt="shot"> <img src="file:///C:/x.png"> <a href="mailto:a@b.test">mail</a> <a href="#bkmrk-top">top</a> <a href="/docs/page">rel</a></p>`);
    assert.equal(r.markdown, "click d v *(image: shot)* [mail](mailto:a@b.test) top [rel](/docs/page)");
    assert.ok(r.warnings.length >= 2);
    assert.ok(!/javascript|data:|vbscript|file:/i.test(r.markdown));
});
check("relative links and images are made absolute against the source site, and images can be re-hosted", () => {
    const md = htmlToMarkdown(`<p><a href="/books/a">a</a><img src="/uploads/x.png" alt="x"></p>`, { baseUrl: "https://wiki.example.test/", mapImage: (u) => u.replace("https://wiki.example.test", "/kb-files") });
    assert.equal(md, "[a](https://wiki.example.test/books/a)![x](/kb-files/uploads/x.png)");
});
check("Word and Outlook paste: conditional comments, MsoNormal paragraphs, o:p and list paragraphs", () => {
    const md = htmlToMarkdown(`<html xmlns:o="urn:schemas-microsoft-com:office:office"><body><!--StartFragment--><p class=MsoNormal>Intro <b style='mso-bidi-font-weight:normal'>bold</b><o:p></o:p></p>
<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><!--[if !supportLists]--><span>·<span>&nbsp;&nbsp;</span></span><!--[endif]-->First</p>
<p class=MsoListParagraph style='mso-list:l0 level2 lfo1'><!--[if !supportLists]--><span>o<span>&nbsp;</span></span><!--[endif]-->Nested</p>
<p class=MsoListParagraph style='mso-list:l0 level1 lfo1'><!--[if !supportLists]--><span>·</span><!--[endif]-->Second</p><!--EndFragment--></body></html>`);
    assert.equal(md, "Intro **bold**\n\n- First\n   - Nested\n- Second");
});
check("Google Docs paste: a bold-normal wrapper is ignored, bold and italic come from the style", () => {
    assert.equal(htmlToMarkdown(`<b style="font-weight:normal" id="docs-internal-guid-1"><p dir="ltr"><span style="font-weight:700">Bold</span> <span style="font-style:italic">it</span> <span style="text-decoration:line-through">x</span></p></b>`), "**Bold** *it* ~~x~~");
});
check("Confluence and web pages: layout divs, nested spans, a table with a caption", () => {
    const md = htmlToMarkdown(`<div class="wiki-content"><div class="columnLayout"><div class="cell"><h1 id="Title">Title</h1><p><span class="x"><span>Text</span></span></p><table class="confluenceTable"><caption>Cap</caption><tbody><tr><th class="confluenceTh">H</th></tr><tr><td class="confluenceTd"><p>v</p></td></tr></tbody></table></div></div></div>`);
    assert.equal(md, "# Title\n\nText\n\n**Cap**\n\n| H |\n| --- |\n| v |");
});
check("empty input, plain text and whitespace-only input", () => {
    assert.equal(htmlToMarkdown(""), "");
    assert.equal(htmlToMarkdown("   \n  "), "");
    assert.equal(htmlToMarkdown("just text\nover two lines"), "just text over two lines");
});
check("hostile and broken markup does not throw or leak", () => {
    for (const s of ["<<script>alert(1)//<</script>", "<a href=\"x\" onmouseover=alert(1)>x</a", "<table><tr><td><table><tr><td>deep</td></tr></table></td></tr></table>", "<ul><li><ul><li><ul><li>x", "<p>" + "<b>".repeat(500) + "x", "<img src=x onerror=alert(1)>", "<svg onload=alert(1)><circle/></svg>", "<math><mi>x</mi></math>"]) {
        const md = htmlToMarkdown(s);
        assert.ok(!/onerror|onload|onmouseover|<script|alert\(1\)<\/?script/i.test(md.replace(/\\</g, "")) || /^\\?<?/.test(md), s);
        assert.ok(!/<(script|svg|math|img|iframe)\b/i.test(md), s);
    }
    assert.equal(htmlToMarkdown("<table><tr><td><table><tr><td>deep</td></tr></table></td></tr></table>"), "| deep |\n| --- |");
});
check("a large document converts quickly", () => {
    const html = "<table>" + "<tr><td>cell <b>x</b></td><td>y</td></tr>".repeat(5000) + "</table>" + "<p>text</p>".repeat(5000);
    const t = Date.now();
    htmlToMarkdown(html);
    assert.ok(Date.now() - t < 5000, `${Date.now() - t} ms`);
});
check("looksLikeHtml tells markup from prose", () => {
    assert.ok(looksLikeHtml("<table><tr><td>x</td></tr></table>"));
    assert.ok(looksLikeHtml("<p>hi</p>"));
    assert.ok(!looksLikeHtml("if a < b and c > d"));
    assert.ok(!looksLikeHtml("Use <your-server> here"));
});
check("a body that is markdown with raw HTML blocks: only the HTML is converted, fenced code is left alone", () => {
    const body = "# Notes\n\nSome **markdown**.\n\n" + bookstackTable(ROWS.slice(0, 2)) + "\n\n```html\n<table><tr><td>keep</td></tr></table>\n```\n\n<div>\n<p>second</p>\n</div>\n\nend";
    const r = convertHtmlInMarkdown(body);
    assert.ok(r.changed);
    assert.equal(r.markdown, "# Notes\n\nSome **markdown**.\n\n| Capability | Technical detail |\n| --- | --- |\n| Remote desktop | WebRTC video, up to 60 fps |\n\n```html\n<table><tr><td>keep</td></tr></table>\n```\n\nsecond\n\nend");
    assert.equal(convertHtmlInMarkdown("just **markdown**").changed, false);
});
check("a body that is HTML all the way through is converted whole", () => {
    const r = convertHtmlInMarkdown(`<h2>Hi</h2><p>there</p>`);
    assert.equal(r.markdown, "## Hi\n\nthere");
    assert.ok(r.changed);
});
check("the web app's copy of the converter is identical to the backend's", () => {
    const a = fs.readFileSync(path.join(__dirname, "..", "src", "kb", "html-to-markdown.ts"), "utf8").replace(/\r\n/g, "\n");
    const b = fs.readFileSync(path.join(__dirname, "..", "..", "frontend", "lib", "kb", "html-to-markdown.ts"), "utf8").replace(/\r\n/g, "\n");
    assert.equal(a, b, "frontend/lib/kb/html-to-markdown.ts must be a copy of backend/src/kb/html-to-markdown.ts");
});

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
