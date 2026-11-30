// A stand-in for Microsoft's token endpoint and the part of Microsoft Graph the support mailbox uses (mail folders, delta
// queries, MIME download, mark read, move, drafts and send). It follows Microsoft's documented behaviour, but it is NOT Microsoft:
// nothing here was compared with a real tenant. Used by support-mailbox-graph.cjs.
"use strict";
const http = require("node:http");
const { randomBytes } = require("node:crypto");

const WELL_KNOWN = new Set(["inbox", "sentitems", "drafts", "deleteditems", "junkemail", "archive"]);
const b64u = (o) => Buffer.from(JSON.stringify(o)).toString("base64url");

function start() {
    const state = {
        // application registrations the token endpoint knows: client id -> { tenant, secret, roles }
        apps: new Map(),
        // mailboxes: address -> { folders: Map(id -> { id, displayName, parent }), messages: Map(id -> msg), seq }
        mailboxes: new Map(),
        // per app: the mailboxes it may open (undefined = all, like an app with no access policy)
        scope: new Map(),
        tokens: new Map(), // token -> { appId, exp }
        tokenLifetime: 3600,
        throttle: { remaining: 0, retryAfter: 1, only: null },
        users: null, // null = listing users is forbidden
        log: [], // every Graph request: { method, path }
        sent: [], // messages sent through the send endpoints: { mailbox, raw, headers, viaDraft }
        draftSendFails: null,
        tokenCalls: 0,
        snaps: new Map(),
    };
    let seq = 0;

    const addMailbox = (address) => {
        const mb = { folders: new Map(), messages: new Map() };
        mb.folders.set("AAMkInbox", { id: "AAMkInbox", displayName: "Inbox", wk: "inbox" });
        mb.folders.set("AAMkSent", { id: "AAMkSent", displayName: "Sent Items", wk: "sentitems" });
        mb.folders.set("AAMkProcessed", { id: "AAMkProcessed", displayName: "Processed", wk: null });
        state.mailboxes.set(address.toLowerCase(), mb);
        return mb;
    };
    const folderOf = (mb, name) => {
        const key = decodeURIComponent(name);
        for (const f of mb.folders.values()) if (f.id === key || f.wk === key.toLowerCase()) return f;
        return null;
    };

    const api = {
        state,
        addApp(clientId, { tenant, secret, roles = ["Mail.ReadWrite", "Mail.Send"], scope } = {}) {
            state.apps.set(clientId, { tenant, secret, roles });
            if (scope) state.scope.set(clientId, new Set(scope.map((a) => a.toLowerCase())));
        },
        addMailbox,
        /** Puts a raw MIME message in a mailbox folder (the inbox by default). Returns its Graph id. */
        deliver(address, mime, { folder = "AAMkInbox", receivedAt = new Date(), isRead = false } = {}) {
            const mb = state.mailboxes.get(address.toLowerCase());
            const text = Buffer.isBuffer(mime) ? mime.toString("utf8") : String(mime);
            const idm = /^Message-ID:\s*<([^>]+)>/im.exec(text);
            const id = `AAMk${randomBytes(8).toString("hex")}`;
            mb.messages.set(id, { id, folder, mime: Buffer.from(text), internetMessageId: idm ? `<${idm[1]}>` : undefined, receivedDateTime: receivedAt.toISOString(), isRead, isDraft: false, seq: ++seq, removedAt: null });
            return id;
        },
        revokeAllTokens() { state.tokens.clear(); },
        throttleNext(n, retryAfter = 1, only = null) { state.throttle = { remaining: n, retryAfter, only }; },
        requests(filter) { return state.log.filter((r) => !filter || filter.test(`${r.method} ${r.path}`)); },
        close: () => new Promise((r) => server.close(r)),
        url: "",
        loginUrl: "",
    };

    const json = (res, status, body, headers = {}) => {
        const text = JSON.stringify(body);
        res.writeHead(status, { "content-type": "application/json", ...headers });
        res.end(text);
    };
    const gerr = (res, status, code, message) => json(res, status, { error: { code, message } });

    function handleToken(req, body, res, tenant) {
        const f = new URLSearchParams(body);
        if (f.get("grant_type") !== "client_credentials") return json(res, 400, { error: "unsupported_grant_type", error_description: "AADSTS70003: only client_credentials is supported here." });
        if (f.get("scope") !== "https://graph.microsoft.com/.default") return json(res, 400, { error: "invalid_scope", error_description: "AADSTS70011: The provided request must include a 'scope' input parameter." });
        const app = state.apps.get(f.get("client_id") || "");
        if (!app) return json(res, 400, { error: "unauthorized_client", error_description: "AADSTS700016: Application with identifier was not found in the directory.\r\nTrace ID: x" });
        if (app.tenant !== tenant) return json(res, 400, { error: "invalid_request", error_description: "AADSTS90002: Tenant not found." });
        if (app.secret !== f.get("client_secret")) return json(res, 401, { error: "invalid_client", error_description: "AADSTS7000215: Invalid client secret provided.\r\nTrace ID: y" });
        const token = `${b64u({ alg: "none" })}.${b64u({ aud: "https://graph.microsoft.com", roles: app.roles, appid: f.get("client_id"), jti: randomBytes(6).toString("hex") })}.sig`;
        state.tokenCalls++;
        state.tokens.set(token, { appId: f.get("client_id"), exp: Date.now() + state.tokenLifetime * 1000 });
        json(res, 200, { token_type: "Bearer", expires_in: state.tokenLifetime, access_token: token });
    }

    function handleGraph(req, body, res, url) {
        const path = url.pathname.replace(/^\/v1\.0/, "");
        state.log.push({ method: req.method, path: path + url.search });
        const auth = /^Bearer (.+)$/.exec(req.headers.authorization || "");
        const tok = auth && state.tokens.get(auth[1]);
        if (!tok || tok.exp < Date.now()) return gerr(res, 401, "InvalidAuthenticationToken", "Access token has expired or is not yet valid.");
        if (state.throttle.remaining > 0 && (!state.throttle.only || state.throttle.only.test(`${req.method} ${path}`))) {
            state.throttle.remaining--;
            res.setHeader("retry-after", String(state.throttle.retryAfter));
            return gerr(res, 429, "TooManyRequests", "Application is over its MailboxConcurrency limit.");
        }

        if (req.method === "GET" && path === "/users") {
            if (!state.users) return gerr(res, 403, "Authorization_RequestDenied", "Insufficient privileges to complete the operation.");
            return json(res, 200, { value: state.users.map((a) => ({ mail: a, userPrincipalName: a })) });
        }
        const m = /^\/users\/([^/]+)(\/.*)?$/.exec(path);
        if (!m) return gerr(res, 404, "ResourceNotFound", "Resource not found for the segment.");
        const address = decodeURIComponent(m[1]).toLowerCase();
        const rest = m[2] || "";
        const allowed = state.scope.get(tok.appId);
        if (allowed && !allowed.has(address)) return gerr(res, 403, "ErrorAccessDenied", "Access is denied. Check credentials and try again.");
        const mb = state.mailboxes.get(address);
        if (!mb) return gerr(res, 404, "ErrorInvalidUser", "The requested user is invalid.");
        const roles = state.apps.get(tok.appId).roles;

        // Folders
        let r = /^\/mailFolders\/([^/]+)\/messages\/delta$/.exec(rest);
        if (r && req.method === "GET") return delta(req, res, url, mb, r[1]);
        r = /^\/mailFolders\/inbox\/childFolders$/.exec(rest);
        if (r && req.method === "GET") return json(res, 200, { value: [] });
        r = /^\/mailFolders\/([^/]+)$/.exec(rest);
        if (r && req.method === "GET") {
            const f = folderOf(mb, r[1]);
            if (!f) return gerr(res, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
            const total = [...mb.messages.values()].filter((x) => x.folder === f.id).length;
            return json(res, 200, { id: f.id, displayName: f.displayName, totalItemCount: total });
        }
        if (rest === "/mailFolders" && req.method === "GET") {
            const filter = decodeURIComponent(url.searchParams.get("$filter") || "");
            const nm = /displayName eq '(.*)'/.exec(filter);
            const list = [...mb.folders.values()].filter((f) => !nm || f.displayName.toLowerCase() === nm[1].replace(/''/g, "'").toLowerCase());
            return json(res, 200, { value: list.map((f) => ({ id: f.id, displayName: f.displayName })) });
        }
        // Messages
        r = /^\/messages\/([^/]+)\/\$value$/.exec(rest);
        if (r && req.method === "GET") {
            if (!roles.includes("Mail.ReadWrite") && !roles.includes("Mail.Read")) return gerr(res, 403, "ErrorAccessDenied", "Access is denied.");
            const msg = mb.messages.get(decodeURIComponent(r[1]));
            if (!msg) return gerr(res, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
            res.writeHead(200, { "content-type": "message/rfc822" });
            return res.end(msg.mime);
        }
        r = /^\/messages\/([^/]+)\/move$/.exec(rest);
        if (r && req.method === "POST") {
            const msg = mb.messages.get(decodeURIComponent(r[1]));
            const dest = JSON.parse(body || "{}").destinationId;
            if (!msg || ![...mb.folders.values()].some((f) => f.id === dest)) return gerr(res, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
            msg.wasIn = [...(msg.wasIn || []), msg.folder];
            msg.folder = dest;
            msg.seq = ++seq;
            return json(res, 201, { id: msg.id });
        }
        r = /^\/messages\/([^/]+)\/send$/.exec(rest);
        if (r && req.method === "POST") {
            if (!roles.includes("Mail.Send")) return gerr(res, 403, "ErrorAccessDenied", "Access is denied.");
            const msg = mb.messages.get(decodeURIComponent(r[1]));
            if (!msg || !msg.isDraft) return gerr(res, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
            if (state.draftSendFails) return gerr(res, state.draftSendFails.status, state.draftSendFails.code, "The send failed.");
            mb.messages.delete(msg.id);
            state.sent.push({ mailbox: address, raw: msg.mime.toString("utf8"), viaDraft: true });
            res.writeHead(202);
            return res.end();
        }
        r = /^\/messages\/([^/]+)$/.exec(rest);
        if (r && req.method === "PATCH") {
            if (!roles.includes("Mail.ReadWrite")) return gerr(res, 403, "ErrorAccessDenied", "Access is denied.");
            const msg = mb.messages.get(decodeURIComponent(r[1]));
            if (!msg) return gerr(res, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
            const patch = JSON.parse(body || "{}");
            if (typeof patch.isRead === "boolean") msg.isRead = patch.isRead;
            msg.seq = ++seq;
            return json(res, 200, { id: msg.id, isRead: msg.isRead });
        }
        if (rest === "/messages" && req.method === "POST") {
            if (!roles.includes("Mail.ReadWrite")) return gerr(res, 403, "ErrorAccessDenied", "Access is denied.");
            if (!/^text\/plain/i.test(req.headers["content-type"] || "")) return gerr(res, 400, "ErrorInvalidRequest", "Send MIME as text/plain base64.");
            const mime = Buffer.from(body.trim(), "base64");
            if (!/^[A-Za-z-]+:/m.test(mime.toString("utf8"))) return gerr(res, 400, "ErrorMimeContentInvalid", "Invalid MIME content.");
            const id = `AAMkDraft${randomBytes(6).toString("hex")}`;
            const idm = /^Message-ID:\s*(<[^>]+>)/im.exec(mime.toString("utf8"));
            mb.messages.set(id, { id, folder: "drafts", mime, internetMessageId: idm ? idm[1] : `<${randomBytes(8).toString("hex")}@exchange.fake>`, receivedDateTime: new Date().toISOString(), isDraft: true, isRead: true, seq: ++seq });
            return json(res, 201, { id, internetMessageId: mb.messages.get(id).internetMessageId, isDraft: true });
        }
        return gerr(res, 404, "ResourceNotFound", `Not handled by the fake: ${req.method} ${path}`);
    }

    function delta(req, res, url, mb, folderName) {
        const f = folderOf(mb, folderName);
        if (!f) return gerr(res, 404, "ErrorItemNotFound", "The specified object was not found in the store.");
        const pageSize = Number(/odata\.maxpagesize=(\d+)/.exec(req.headers.prefer || "")?.[1] || 10);
        // A paging link points into a snapshot taken at the first page, so marking mail as read while paging does not shift the pages (Graph pages are stable too).
        const [snapId, skipText] = String(url.searchParams.get("$skiptoken") || "").split(":");
        const skip = Number(skipText || 0);
        const dt = url.searchParams.get("$deltatoken");
        if (dt && !/^d\d+$/.test(dt)) return gerr(res, 410, "syncStateNotFound", "The sync state generation is not found.");
        const base = dt ? Number(dt.slice(1)) : 0;
        const filter = decodeURIComponent(url.searchParams.get("$filter") || "");
        const ge = /receivedDateTime ge (\S+)/.exec(filter)?.[1];
        // What changed in this folder since the token: present items, and items that left it.
        let items = [];
        for (const msg of [...mb.messages.values()].sort((a, b) => a.seq - b.seq)) {
            if (msg.seq <= base) continue;
            if (msg.folder === f.id) {
                if (ge && new Date(msg.receivedDateTime) < new Date(ge)) continue;
                items.push({ id: msg.id, internetMessageId: msg.internetMessageId, receivedDateTime: msg.receivedDateTime, isDraft: msg.isDraft, isRead: msg.isRead });
            } else if (base > 0 && msg.wasIn?.includes(f.id)) {
                items.push({ id: msg.id, "@removed": { reason: "changed" } });
            }
        }
        let head = seq;
        if (snapId && state.snaps.has(snapId)) ({ items, head } = state.snaps.get(snapId));
        const snap = snapId || randomBytes(4).toString("hex");
        state.snaps.set(snap, { items, head });
        const page = items.slice(skip, skip + pageSize);
        const origin = `${api.url}/users/${encodeURIComponent([...state.mailboxes.entries()].find(([, v]) => v === mb)[0])}/mailFolders/${encodeURIComponent(folderName)}/messages/delta`;
        if (skip + pageSize < items.length) {
            const q = new URLSearchParams({ $skiptoken: `${snap}:${skip + pageSize}` });
            if (dt) q.set("$deltatoken", dt);
            if (ge) q.set("$filter", filter);
            return json(res, 200, { "@odata.nextLink": `${origin}?${q.toString()}`, value: page });
        }
        return json(res, 200, { "@odata.deltaLink": `${origin}?$deltatoken=d${head}`, value: page });
    }

    const server = http.createServer((req, res) => {
        const chunks = [];
        req.on("data", (c) => chunks.push(c));
        req.on("end", () => {
            const body = Buffer.concat(chunks).toString("utf8");
            const url = new URL(req.url, "http://fake");
            try {
                const tm = /^\/([^/]+)\/oauth2\/v2\.0\/token$/.exec(url.pathname);
                if (tm && req.method === "POST") return handleToken(req, body, res, decodeURIComponent(tm[1]));
                if (url.pathname.startsWith("/v1.0/") && req.method) {
                    // The delegated send endpoint: /me/sendMail takes MIME as text/plain base64 or a JSON message.
                    if (url.pathname === "/v1.0/me/sendMail" && req.method === "POST") {
                        state.log.push({ method: "POST", path: "/me/sendMail" });
                        const auth = /^Bearer (.+)$/.exec(req.headers.authorization || "");
                        if (!auth || auth[1] !== api.delegatedToken) return gerr(res, 401, "InvalidAuthenticationToken", "Access token is empty.");
                        if (/^text\/plain/i.test(req.headers["content-type"] || "")) {
                            if (api.rejectMime) return gerr(res, 400, "ErrorMimeContentInvalid", "Invalid MIME content.");
                            state.sent.push({ mailbox: "me", raw: Buffer.from(body.trim(), "base64").toString("utf8"), viaDraft: false });
                        } else {
                            state.sent.push({ mailbox: "me", json: JSON.parse(body), viaDraft: false });
                        }
                        res.writeHead(202);
                        return res.end();
                    }
                    return handleGraph(req, body, res, url);
                }
                res.writeHead(404);
                res.end();
            } catch (e) {
                res.writeHead(500, { "content-type": "text/plain" });
                res.end(String(e && e.stack));
            }
        });
    });

    return new Promise((resolve) => {
        server.listen(0, "127.0.0.1", () => {
            api.url = `http://127.0.0.1:${server.address().port}/v1.0`;
            api.loginUrl = `http://127.0.0.1:${server.address().port}`;
            resolve(api);
        });
    });
}

module.exports = { start };
