# Knowledge base: Markdown rendering, editor, contents list and BookStack import

This change covers the ticketing knowledge base only (not customer documentation or passwords, which a separate product owns).
It answers a tester's report: pasting a BookStack table arrived mangled, there was no way to import from BookStack, and long
articles had no table of contents.

## What changed

**Rendering.** Article bodies were already stored as Markdown (the old viewer was a small hand-written renderer). Nothing is
migrated and no format column was added: every stored body is Markdown, and the new viewer is a superset of the old one.
It uses `react-markdown` 10.1.0, `remark-gfm` 4.0.1, `rehype-raw` 7.0.0 and `rehype-sanitize` 6.0.0 (exact pins, no CDN) and
renders GitHub-flavoured Markdown: tables, task lists, strikethrough, autolinks, headings, lists, quotes, rules, images, code
blocks with a copy button. A safe HTML subset is allowed (tables, details/summary, kbd, sub, sup, and similar). Scripts, styles,
iframes, forms, event handlers, ids, classes, styles, `javascript:`, `data:` and protocol-relative addresses are removed. Links to
other sites open in a new tab with `noopener noreferrer nofollow`. Text that only looks like a tag (`<your-server>`) is shown as
text. Tables scroll sideways on a phone. The customer portal uses the same viewer.

**Editor.** Formatting toolbar (headings, bold, italic, strikethrough, lists, task list, quote, code, link, image, table with
rows and columns, rule), live preview (beside the text on wide screens, a tab on phones). Pasting HTML (BookStack, Confluence, a
web page, Word, Outlook, Google Docs) converts to Markdown on the spot, tables included; a notice offers "Paste as plain text
instead". There is also a "Paste as plain text" button and "Convert HTML to Markdown", which converts raw HTML already in the
body (or in the selected text) and leaves Markdown and fenced code alone. The converter is `backend/src/kb/html-to-markdown.ts`;
`frontend/lib/kb/html-to-markdown.ts` is a byte-for-byte copy (a test fails if they differ).

**Table of contents.** Built from the headings, indented by level, with a "Levels" cap (H1 to H1..H6, default H4, remembered in
the browser). Unique stable anchors (duplicates get -1, -2; non-Latin letters are kept). Highlights the current section while
scrolling, sticky and collapsible beside the text on wide screens, a collapsible block above the text on phones, hidden with fewer
than three headings, a copy-link button on every heading, and it works in the editor preview.

**BookStack import** (Knowledge base, then "Import from BookStack"). Permission `kb.import` (administrators get it by migration;
the owner holds everything). Steps: save the address and API token (sealed at rest with the server's data key, never returned,
logged or audited), test, browse shelves, books, chapters and pages, choose the mapping, preview (a dry run: counts, titles, what
cannot be imported, warnings), import as a background job with progress and a log, undo.
- Mapping: book becomes a category (or one chosen category, or none); chapter becomes a tag (or a category "Book / Chapter", or
  nothing); BookStack tags become tags; new articles are drafts by default and never customer-visible.
- Pages: the page's Markdown is used when the page has it, otherwise its HTML is converted with the same converter as paste.
- Images from BookStack's own `/uploads/images/` (PNG, JPEG, GIF, WebP, up to 10 MB, checked by content) are copied to
  `public/uploads/kb/` and served from `/static/uploads/kb/`. SVG, other hosts and failures stay absolute links and are reported.
- Attachments are not imported (the knowledge base keeps no files); they are reported per page. Drafts and pages over
  100,000 characters are listed as "cannot import".
- Re-running is idempotent: each BookStack page id and `updated_at` is remembered (`kb_external_links`); unchanged pages are
  skipped without being fetched, changed pages update the article in place (one new version), and a page whose text did not
  really change is skipped. An article edited in ADG after the import is left alone and listed, unless "Replace articles that
  were edited here" is ticked (the old text stays in its history).
- Undo deletes articles the run created and puts updated ones back to their earlier text, leaving anything edited since.
- Network: all calls use `common/ssrf-guard.ts`. Private addresses are refused. Tick "BookStack is on my private network" for
  10.x, 172.16-31.x, 192.168.x, 100.64.x (loopback, link-local and cloud metadata are never allowed), or set the deployment-wide
  `ALLOW_PRIVATE_WEBHOOKS=true` used by webhooks. Redirects are never followed, so the token only goes to the address entered.
  A saved token is never sent to a different address (changing the address requires entering the token again).
- Rate limits (429 and Retry-After), 5xx and network errors are retried with backoff; lists are paged with count and offset.
- Audit events for connect, disconnect, start, cancel, undo and run completion. Demo mode: the page is visible, reads return an
  empty connection and no jobs, and everything else is refused so the demo never calls out.
- Additive migration `20261201000000_kbdocs_bookstack_import`: `kb_bookstack_connections`, `kb_external_links`, `kb_import_jobs`,
  the `kb.import` permission. One small additive change to `ssrf-guard.ts` (`safeGet` accepts `allowPrivate`, responses have `bytes()`).

## Testing it yourself

1. In BookStack: your user menu, Edit Profile, API Tokens, Create Token. The role needs "Access System API". Copy the Token ID
   and Token Secret (the secret is shown once). Use a user who can view the books to import.
2. In ADG: Knowledge base, Import from BookStack. Enter the address (for example `https://wiki.example.com`), the token ID and
   secret, tick the private network box if BookStack is on your LAN, Save connection, Test connection.
3. Load shelves and books, tick a book (or open it for chapters and pages), choose the mapping, press Preview, read the list,
   then Import. Open an article: tables, code blocks, images and the contents list should be there. Press Import again: everything
   reads "Unchanged". Change a page in BookStack and import again: it updates.
4. Paste test: copy a BookStack table (or any web page or Word text), paste into a new article: it becomes a Markdown table and
   the preview shows it. "Paste as plain text instead" undoes the conversion.
5. Contents: an article with three or more headings shows "On this page"; try the Levels selector and the copy-link icon.

## Tests

- `backend/test/kb-convert.cjs`: converter (the tester's BookStack table becomes a 2-column, 8-row GFM table with the exact cell
  text), Word, Google Docs, Confluence, hostile input, mixed bodies, copy-identity check.
- `backend/test/kb-import.cjs` and `kb-import-http.e2e.cjs`: importer against `test/fake-bookstack.cjs`, permissions, sealing,
  audit, SSRF, demo rules.
- `frontend/test/kb.test.mjs` (`node test/kb.test.mjs`, Node 22.18+): sanitiser attack strings, GFM rendering, slugs, contents
  logic, toolbar logic. All run in `.github/workflows/backend-tests.yml`.

## Not proven / limits

- **The importer has never been run against a real BookStack.** It follows BookStack's documented API and is tested against a
  stand-in. Unknown until tried: exact fields of every BookStack version (for example whether page detail lists attachments), image
  access on "secure" image storage (images then stay links), and BookStack-specific markup (callouts, drawings, includes), which
  converts as plain paragraphs or is left as written.
- The tester's exact pasted table was not available in full; the test uses a table of the same shape (header cells in the body,
  colgroup, `bkmrk` ids, blank lines inside cells).
- Chapter and book mapping is applied when a page is first imported or changes; changing the mapping alone does not move
  already-imported, unchanged pages.
- Existing bodies that contained raw HTML now render it (sanitised) instead of showing it as text.
- Pasting is covered by unit tests and one scripted paste in a browser; real clipboards from Word or Confluence were not tried.
