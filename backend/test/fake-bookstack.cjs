// A stand-in BookStack for the importer's tests. It follows BookStack's REST API as documented at /api/docs of a BookStack
// install (v24): token authentication, list endpoints with count (max 500) / offset and a total, books with a nested "contents"
// tree, chapters with pages, pages with html, raw_html and markdown (markdown is empty for pages made in the visual editor),
// tags, drafts, uploaded images, rate limiting with Retry-After, and plain-JSON errors.
//
// It was written from the documentation and has never been run against a real BookStack: the importer is proven against this
// stand-in only. (node test/kb-import.cjs, node test/kb-import-http.e2e.cjs)
"use strict";
const http = require("node:http");

// 1x1 PNG, JPEG header, GIF header: enough bytes for the importer's type check.
const PNG = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR4nGP4z8DwHwAFAAH/q842iQAAAABJRU5ErkJggg==", "base64");
const JPEG = Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0, 16]), Buffer.from("JFIF\0\x01\x01\0\0\x01\0\x01\0\0", "latin1"), Buffer.from([0xff, 0xd9])]);
const SVG = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><circle r="1"/></svg>');

const iso = (n) => new Date(Date.UTC(2024, 0, 1) + n * 3_600_000).toISOString();

// The kind of table the tester copied: header cells in the first row of the body, "\n\n" inside every cell.
function bookstackTableHtml() {
    const rows = [["Capability", "Technical detail"], ["Remote desktop", "WebRTC video"], ["Remote shell", "PowerShell, cmd and bash"], ["Patching", "Windows Update and winget"]];
    return `<h2 id="bkmrk-features">Features</h2><table id="bkmrk-capabilitytechnical-"><colgroup><col></col><col></col></colgroup><tbody>` +
        rows.map((r, i) => `<tr>${r.map((c) => (i === 0 ? `<th>${c}\n\n</th>` : `<td>${c}\n\n</td>`)).join("")}</tr>`).join("") + `</tbody></table>`;
}

function dataset(base) {
    const pages = new Map();
    const chapters = new Map();
    const books = new Map();
    const shelves = new Map();
    let pid = 100;
    const page = (bookId, chapterId, name, extra = {}) => {
        const id = extra.id ?? pid++;
        const p = {
            id, book_id: bookId, chapter_id: chapterId ?? 0, name, slug: name.toLowerCase().replace(/\W+/g, "-"), draft: false, template: false,
            created_at: iso(id), updated_at: iso(id), html: `<p>${name}</p>`, raw_html: `<p>${name}</p>`, markdown: "", tags: [], revision_count: 1, editor: "wysiwyg", attachments: [], ...extra,
        };
        pages.set(id, p);
        return p;
    };
    const book = (id, name) => { const b = { id, name, slug: name.toLowerCase().replace(/\W+/g, "-"), description: `About ${name}`, created_at: iso(1), updated_at: iso(2) }; books.set(id, b); return b; };
    const chapter = (id, bookId, name) => { const c = { id, book_id: bookId, name, slug: name.toLowerCase().replace(/\W+/g, "-"), description: "", created_at: iso(1), updated_at: iso(2) }; chapters.set(id, c); return c; };

    // Book 1: Support runbooks (small, every kind of page)
    book(1, "Support Runbooks");
    chapter(11, 1, "Printing");
    chapter(12, 1, "Network");
    page(1, 11, "Fix a stuck print queue", { id: 1001, editor: "markdown", markdown: "# Fix a stuck print queue\n\n| Step | Command |\n| --- | --- |\n| 1 | `net stop spooler` |\n| 2 | `net start spooler` |\n\nSee {{@1002#bkmrk-top}} too.", html: "<h1>rendered</h1>", raw_html: "<h1>rendered</h1>", tags: [{ name: "Windows", value: "", order: 0 }, { name: "Severity", value: "Low", order: 1 }] });
    page(1, 11, "Printer feature matrix", { id: 1002, html: bookstackTableHtml(), raw_html: bookstackTableHtml(), tags: [{ name: "Hardware", value: "", order: 0 }] });
    page(1, 12, "VPN troubleshooting", { id: 1003, raw_html: `<h2>Symptoms</h2><p>Look at the <a href="/books/support-runbooks/page/vpn">log</a>.</p><ul><li>Slow</li><li>Drops</li></ul><pre><code class="language-powershell">Get-VpnConnection</code></pre><p><img src="${base}/uploads/images/gallery/2024-01/diagram.png" alt="Diagram"></p><p><img src="${base}/uploads/images/gallery/2024-01/vector.svg" alt="Vector"></p><p><img src="https://cdn.example.test/outside.png" alt="Outside"></p>`, html: "<p>x</p>", attachments: [{ id: 1, name: "config.zip" }] });
    page(1, 0, "Loose page in the book", { id: 1004, raw_html: "<p>Directly in the book, no chapter.</p><iframe src=\"https://video.example.test/x\"></iframe>", html: "<p>x</p>" });
    page(1, 0, "Unpublished idea", { id: 1005, draft: true });
    page(1, 12, "Enormous page", { id: 1006, editor: "markdown", markdown: "x".repeat(100_500) });
    page(1, 12, "Secure image page", { id: 1007, editor: "markdown", markdown: `![secret](${base}/uploads/images/secure/private.png)\n\n![jpg](${base}/uploads/images/gallery/2024-01/photo.jpg)` });

    // Book 2: Onboarding (two pages, and a chapter with two more)
    book(2, "Onboarding");
    chapter(21, 2, "Setup");
    page(2, 0, "First day", { id: 2001, editor: "markdown", markdown: "## Welcome\n\nHello." });
    page(2, 0, "Accounts", { id: 2002, raw_html: "<h2>Accounts</h2><p>Ask <b>IT</b>.</p>" });
    page(2, 21, "Install the agent", { id: 2003, editor: "markdown", markdown: "Run the installer." });
    page(2, 21, "Enroll a device", { id: 2004, editor: "markdown", markdown: "Paste the key." });

    // Book 3: Big archive, 230 pages in a chapter, to exercise pagination (count is capped at 500 by BookStack; the importer asks for 100)
    book(3, "Archive");
    chapter(31, 3, "Old notes");
    for (let i = 0; i < 230; i++) page(3, 31, `Archive note ${i}`, { id: 3000 + i, editor: "markdown", markdown: `Note number ${i}.` });

    shelves.set(1, { id: 1, name: "IT", slug: "it", description: "", created_at: iso(1), updated_at: iso(1), bookIds: [1, 2] });
    shelves.set(2, { id: 2, name: "Archive shelf", slug: "archive-shelf", description: "", created_at: iso(1), updated_at: iso(1), bookIds: [3] });
    return { pages, chapters, books, shelves };
}

const brief = (p) => ({ id: p.id, book_id: p.book_id, chapter_id: p.chapter_id, name: p.name, slug: p.slug, draft: p.draft, template: p.template, created_at: p.created_at, updated_at: p.updated_at });

/**
 * options.token: { id, secret }. Returns { base, state, setBase, close }.
 *  state.hits: every API path requested; state.auth: every Authorization header seen.
 *  state.rateLimitOnce: the next API call answers 429 with Retry-After 1.
 *  state.failPage: Set of page ids whose detail answers 500 every time. state.revokeAfter: after this many API calls, 401.
 *  state.redirectTo: when set, /api/* answers 302 to that address.
 */
function startFakeBookstack(options = {}) {
    const token = options.token ?? { id: "tokid1234", secret: "tok-secret-value" };
    const state = { hits: [], auth: [], calls: 0, rateLimitOnce: false, failPage: new Set(), revokeAfter: Infinity, redirectTo: null, data: null, imageHits: 0, delayMs: 0 };
    const srv = http.createServer((req, res) => {
        const url = new URL(req.url, "http://x");
        const send = (code, body, headers = {}) => { res.writeHead(code, { "content-type": "application/json", ...headers }); res.end(JSON.stringify(body)); };
        const err = (code, message) => send(code, { error: { message, code } });
        const base = state.base;

        if (url.pathname.startsWith("/uploads/images/")) {
            state.imageHits++;
            state.auth.push(req.headers.authorization || "");
            if (url.pathname.includes("/secure/")) { res.writeHead(403); return res.end("no"); }
            if (url.pathname.endsWith("vector.svg")) { res.writeHead(200, { "content-type": "image/svg+xml" }); return res.end(SVG); }
            if (url.pathname.endsWith(".png")) { res.writeHead(200, { "content-type": "image/png" }); return res.end(PNG); }
            if (url.pathname.endsWith(".jpg")) { res.writeHead(200, { "content-type": "image/jpeg" }); return res.end(JPEG); }
            res.writeHead(404); return res.end("missing");
        }
        if (!url.pathname.startsWith("/api/")) { res.writeHead(404); return res.end("not the api"); }

        state.hits.push(url.pathname);
        state.auth.push(req.headers.authorization || "");
        state.calls++;
        if (state.redirectTo) { res.writeHead(302, { location: state.redirectTo + url.pathname }); return res.end(); }
        const auth = req.headers.authorization || "";
        if (auth !== `Token ${token.id}:${token.secret}` || state.calls > state.revokeAfter) return err(401, auth ? "The credentials provided for the API request were not valid" : "No authorization token found on the request");
        if (state.rateLimitOnce) { state.rateLimitOnce = false; return send(429, { error: { message: "Too Many Requests", code: 429 } }, { "retry-after": "1" }); }
        const d = state.data;
        const reply = () => {
            const count = Math.min(Math.max(Number(url.searchParams.get("count")) || 20, 1), 500);
            const offset = Math.max(Number(url.searchParams.get("offset")) || 0, 0);
            const list = (items) => send(200, { data: items.slice(offset, offset + count), total: items.length });

            if (url.pathname === "/api/system") return send(200, { version: "v24.10.1", instance_id: "fake", app_name: "Fake BookStack", app_logo: null, base_url: base });
            if (url.pathname === "/api/books") return list([...d.books.values()].map((b) => ({ id: b.id, name: b.name, slug: b.slug, description: b.description, created_at: b.created_at, updated_at: b.updated_at })));
            if (url.pathname === "/api/shelves") return list([...d.shelves.values()].map((s) => ({ id: s.id, name: s.name, slug: s.slug, description: s.description, created_at: s.created_at, updated_at: s.updated_at })));
            if (url.pathname === "/api/chapters") return list([...d.chapters.values()]);
            if (url.pathname === "/api/pages") return list([...d.pages.values()].map(brief));
            let m;
            if ((m = /^\/api\/shelves\/(\d+)$/.exec(url.pathname))) { const s = d.shelves.get(Number(m[1])); return s ? send(200, { ...s, books: s.bookIds.map((i) => ({ id: i, name: d.books.get(i).name, slug: d.books.get(i).slug })), tags: [] }) : err(404, "Shelf not found"); }
            if ((m = /^\/api\/books\/(\d+)$/.exec(url.pathname))) {
                const b = d.books.get(Number(m[1]));
                if (!b) return err(404, "Book not found");
                const inBook = [...d.pages.values()].filter((p) => p.book_id === b.id);
                const contents = [];
                for (const c of [...d.chapters.values()].filter((c) => c.book_id === b.id)) contents.push({ ...c, type: "chapter", url: `${base}/books/${b.slug}/chapter/${c.slug}`, pages: inBook.filter((p) => p.chapter_id === c.id).map((p) => ({ ...brief(p), type: "page" })) });
                for (const p of inBook.filter((p) => !p.chapter_id)) contents.push({ ...brief(p), type: "page" });
                return send(200, { ...b, tags: [], contents, cover: null });
            }
            if ((m = /^\/api\/chapters\/(\d+)$/.exec(url.pathname))) { const c = d.chapters.get(Number(m[1])); return c ? send(200, { ...c, tags: [], pages: [...d.pages.values()].filter((p) => p.chapter_id === c.id).map(brief) }) : err(404, "Chapter not found"); }
            if ((m = /^\/api\/pages\/(\d+)$/.exec(url.pathname))) {
                const p = d.pages.get(Number(m[1]));
                if (!p) return err(404, "Page not found");
                if (state.failPage.has(p.id)) return err(500, "Something broke");
                return send(200, p);
            }
            return err(404, "Not found");
        };
        if (state.delayMs) setTimeout(reply, state.delayMs); else reply();
    });
    return new Promise((resolve) => srv.listen(options.port ?? 0, "127.0.0.1", () => {
        state.base = `http://127.0.0.1:${srv.address().port}`;
        state.data = dataset(state.base);
        resolve({ base: state.base, state, token, close: () => new Promise((r) => srv.close(() => r())), srv });
    }));
}

module.exports = { startFakeBookstack, bookstackTableHtml, PNG, JPEG };
