// Microsoft Graph for a shared mailbox, with application permissions (client credentials). Only what the support mailbox
// needs: read a folder with delta queries, fetch a message as raw MIME, mark or move it, and send mail.
// Tokens and secrets are never put in an error message or a log line.
import { graphBase } from "./microsoft";

export const graphRuntime = {
    sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    /** A throttled call is retried after Retry-After only when that is short; a longer wait is left to the next check. */
    maxWaitSeconds: 20,
    maxRetries: 2,
};

export class GraphError extends Error {
    constructor(message: string, readonly status: number, readonly code: string, readonly retryAfterSeconds?: number) {
        super(message);
    }
}

/** Graph's own words, kept short and on one line. */
function serverText(json: any, status: number): { code: string; message: string } {
    const code = String(json?.error?.code ?? `HTTP${status}`);
    const message = String(json?.error?.message ?? `Microsoft Graph returned HTTP ${status}`).split(/\r?\n/)[0].slice(0, 250);
    return { code, message };
}

/** A Graph error in words a person can act on. */
export function explainGraphError(e: GraphError, mailbox: string): string {
    const { status, code } = e;
    if (status === 429 || code === "TooManyRequests" || code === "ApplicationThrottled" || code === "MailboxConcurrency") {
        return `Microsoft is limiting how fast this mailbox can be read (HTTP 429). The next check tries again${e.retryAfterSeconds ? ` after about ${e.retryAfterSeconds} seconds` : ""}.`;
    }
    if (status === 401) return "Microsoft rejected the access token. The app's permissions or secret may have changed. It signs in again on the next check.";
    if (status === 403 || code === "ErrorAccessDenied" || code === "Authorization_RequestDenied") {
        return `The app is not allowed to use the mailbox ${mailbox}. Either admin consent is missing for Mail.ReadWrite and Mail.Send (application permissions), or an access policy limits the app to other mailboxes. Policy changes can take up to an hour.`;
    }
    if (status === 404 || ["ErrorInvalidUser", "MailboxNotFound", "ResourceNotFound", "ErrorItemNotFound"].includes(code)) {
        if (code === "ErrorItemNotFound") return `Microsoft could not find that folder or message in ${mailbox}.`;
        return `Microsoft says the mailbox ${mailbox} was not found. Check the address (the primary SMTP address of the shared mailbox) and that the mailbox is in Exchange Online.`;
    }
    if (code === "MailboxNotEnabledForRESTAPI" || code === "MailboxNotSupportedForRESTAPI") {
        return `The mailbox ${mailbox} cannot be used through Graph (it may be on-premises, inactive or newly created). Try again later.`;
    }
    if (status === 410) return "The saved position in the mailbox expired. The mailbox is read again from the start of the connection; mail already turned into tickets is not repeated.";
    if (status >= 500) return `Microsoft Graph is having trouble (HTTP ${status}). The next check tries again.`;
    return `Microsoft Graph said: ${e.message}`;
}

/** Every address the app follows (next page, delta position) must still be Graph, or the access token would be sent elsewhere. */
export function checkedGraphUrl(target: string): string {
    const base = graphBase();
    if (!target.startsWith("http")) return `${base}${target}`;
    if (target !== base && !target.startsWith(`${base}/`)) throw new GraphError("Microsoft Graph sent a link that does not point to Graph, so it was not followed.", 0, "BadLink");
    return target;
}

function retryAfter(h: string | null): number {
    const n = Number(h);
    return Number.isFinite(n) && n > 0 ? Math.ceil(n) : 5;
}

export type GraphReply<T> = { status: number; json: T };

export async function graphCall<T = any>(
    token: string,
    method: "GET" | "POST" | "PATCH",
    target: string,
    o: { json?: unknown; text?: string; headers?: Record<string, string> } = {},
): Promise<GraphReply<T>> {
    const url = checkedGraphUrl(target);
    for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, {
            method,
            headers: {
                authorization: `Bearer ${token}`,
                accept: "application/json",
                ...(o.json !== undefined ? { "content-type": "application/json" } : o.text !== undefined ? { "content-type": "text/plain" } : {}),
                ...(o.headers ?? {}),
            },
            body: o.json !== undefined ? JSON.stringify(o.json) : o.text,
            signal: AbortSignal.timeout(30_000),
        });
        if (res.ok) {
            if (res.status === 204 || res.status === 202) return { status: res.status, json: {} as T };
            return { status: res.status, json: (await res.json().catch(() => ({}))) as T };
        }
        const json: any = await res.json().catch(() => ({}));
        const { code, message } = serverText(json, res.status);
        if (res.status === 429 || res.status === 503) {
            const wait = retryAfter(res.headers.get("retry-after"));
            if (attempt < graphRuntime.maxRetries && wait <= graphRuntime.maxWaitSeconds) {
                await graphRuntime.sleep(wait * 1000);
                continue;
            }
            throw new GraphError(message, 429, code === `HTTP${res.status}` ? "TooManyRequests" : code, wait);
        }
        throw new GraphError(message, res.status, code);
    }
}

/** The raw bytes of a message (MIME). */
async function graphBytes(token: string, target: string): Promise<Buffer> {
    const url = checkedGraphUrl(target);
    for (let attempt = 0; ; attempt++) {
        const res = await fetch(url, { headers: { authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(60_000) });
        if (res.ok) return Buffer.from(await res.arrayBuffer());
        const json: any = await res.json().catch(() => ({}));
        const { code, message } = serverText(json, res.status);
        if (res.status === 429 || res.status === 503) {
            const wait = retryAfter(res.headers.get("retry-after"));
            if (attempt < graphRuntime.maxRetries && wait <= graphRuntime.maxWaitSeconds) {
                await graphRuntime.sleep(wait * 1000);
                continue;
            }
            throw new GraphError(message, 429, "TooManyRequests", wait);
        }
        throw new GraphError(message, res.status, code);
    }
}

const WELL_KNOWN = new Set(["inbox", "archive", "drafts", "deleteditems", "junkemail", "sentitems", "outbox", "clutter", "msgfolderroot"]);

const userPath = (mailbox: string) => `/users/${encodeURIComponent(mailbox)}`;

export type GraphFolder = { id: string; displayName: string; totalItemCount?: number };

export async function getFolder(token: string, mailbox: string, folder: string): Promise<GraphFolder> {
    const r = await graphCall<GraphFolder>(token, "GET", `${userPath(mailbox)}/mailFolders/${encodeURIComponent(folder)}?$select=id,displayName,totalItemCount`);
    return r.json;
}

/** A well-known name (inbox) is used as it is. Any other name is looked up among the top level folders and the inbox's sub-folders. */
export async function resolveFolder(token: string, mailbox: string, name: string): Promise<string> {
    const wanted = name.trim();
    if (!wanted || WELL_KNOWN.has(wanted.toLowerCase())) return (wanted || "inbox").toLowerCase();
    const esc = wanted.replace(/'/g, "''");
    for (const parent of ["", "/inbox/childFolders"]) {
        const base = parent ? `${userPath(mailbox)}/mailFolders${parent}` : `${userPath(mailbox)}/mailFolders`;
        const r = await graphCall<{ value?: GraphFolder[] }>(token, "GET", `${base}?$top=100&$select=id,displayName&$filter=${encodeURIComponent(`displayName eq '${esc}'`)}`);
        const hit = r.json.value?.find((f) => f.displayName.toLowerCase() === wanted.toLowerCase());
        if (hit) return hit.id;
    }
    throw new GraphError(`The folder "${wanted}" does not exist in ${mailbox}.`, 404, "ErrorItemNotFound");
}

export type DeltaItem = {
    id: string;
    internetMessageId?: string;
    receivedDateTime?: string;
    isDraft?: boolean;
    "@removed"?: unknown;
};
export type DeltaPage = { items: DeltaItem[]; nextLink: string | null; deltaLink: string | null };

/** The first delta page of a folder: only mail received since the given time. */
export function initialDeltaUrl(mailbox: string, folderId: string, since: Date): string {
    const filter = `receivedDateTime ge ${since.toISOString().replace(/\.\d{3}Z$/, "Z")}`;
    return `${userPath(mailbox)}/mailFolders/${encodeURIComponent(folderId)}/messages/delta?$select=id,internetMessageId,receivedDateTime,isDraft&$filter=${encodeURIComponent(filter)}`;
}

export async function deltaPage(token: string, target: string, pageSize = 25): Promise<DeltaPage> {
    const r = await graphCall<any>(token, "GET", target, { headers: { Prefer: `odata.maxpagesize=${pageSize}` } });
    return {
        items: Array.isArray(r.json.value) ? r.json.value : [],
        nextLink: r.json["@odata.nextLink"] ? String(r.json["@odata.nextLink"]) : null,
        deltaLink: r.json["@odata.deltaLink"] ? String(r.json["@odata.deltaLink"]) : null,
    };
}

/** The whole message as it came over the wire, attachments and inline images included. */
export function fetchMime(token: string, mailbox: string, id: string): Promise<Buffer> {
    return graphBytes(token, `${userPath(mailbox)}/messages/${encodeURIComponent(id)}/$value`);
}

export async function markRead(token: string, mailbox: string, id: string): Promise<void> {
    await graphCall(token, "PATCH", `${userPath(mailbox)}/messages/${encodeURIComponent(id)}`, { json: { isRead: true } });
}

export async function moveMessage(token: string, mailbox: string, id: string, destinationId: string): Promise<void> {
    await graphCall(token, "POST", `${userPath(mailbox)}/messages/${encodeURIComponent(id)}/move`, { json: { destinationId } });
}

/**
 * Sends a MIME message as the mailbox. The message is first saved as a draft (which gives back the Message-ID Exchange will use),
 * then sent. The JSON form of sendMail cannot carry In-Reply-To or References, which is why the MIME form is used.
 */
export async function sendMimeAsMailbox(token: string, mailbox: string, mimeBase64: string): Promise<{ messageId: string | null }> {
    const draft = await graphCall<{ id?: string; internetMessageId?: string }>(token, "POST", `${userPath(mailbox)}/messages`, { text: mimeBase64 });
    if (!draft.json.id) throw new GraphError("Microsoft Graph did not return the saved draft.", 502, "NoDraft");
    await graphCall(token, "POST", `${userPath(mailbox)}/messages/${encodeURIComponent(draft.json.id)}/send`, { json: undefined });
    const id = String(draft.json.internetMessageId ?? "").replace(/^<|>$/g, "").trim();
    return { messageId: id || null };
}

export type MailboxProbe = { ok: boolean; status: number; code: string };

/** Whether the app can open another mailbox's inbox. Never throws. */
export async function probeMailbox(token: string, mailbox: string): Promise<MailboxProbe> {
    try {
        await graphCall(token, "GET", `${userPath(mailbox)}/mailFolders/inbox?$select=id`);
        return { ok: true, status: 200, code: "" };
    } catch (e: any) {
        return { ok: false, status: e instanceof GraphError ? e.status : 0, code: e instanceof GraphError ? e.code : "" };
    }
}

/** Other people in the directory, if the app may list them (it usually may not). */
export async function listOtherUsers(token: string, not: string): Promise<string[]> {
    try {
        const r = await graphCall<{ value?: { mail?: string | null; userPrincipalName?: string }[] }>(token, "GET", "/users?$top=10&$select=mail,userPrincipalName");
        return (r.json.value ?? [])
            .map((u) => String(u.mail ?? u.userPrincipalName ?? "").toLowerCase())
            .filter((a) => a.includes("@") && a !== not.toLowerCase())
            .slice(0, 3);
    } catch {
        return [];
    }
}
