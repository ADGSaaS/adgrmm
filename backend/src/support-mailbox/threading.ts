// How the emails for one ticket form a conversation in the customer's mail program. No database, no network, so the
// rules can be tested on their own.

/** "tickets@x.com" -> "x.com". A fallback is used for an address that has no domain. */
export function messageIdDomain(address: string | null | undefined): string {
    const m = /@([A-Za-z0-9][A-Za-z0-9.-]{0,200})\s*>?\s*$/.exec(String(address ?? "").trim());
    return m ? m[1].toLowerCase() : "adg-rmm.invalid";
}

/** A new Message-ID (no angle brackets). It is saved with the ticket, so every later reply can point to it. */
export function newMessageId(domain: string, ticketNumber: number | string, random: string): string {
    return `adg.t${ticketNumber}.${random}@${domain}`;
}

export type ThreadMessage = { messageId: string | null; at: Date | null };

/**
 * The headers for the next mail of a ticket: In-Reply-To is the newest message of the conversation, References is the first
 * message (the root of the thread) and the newest few after it, oldest first. A ticket with no mail yet has no thread, so
 * its first mail becomes the root.
 */
export function threadHeaders(messages: ThreadMessage[], keep = 9): { inReplyTo?: string; references: string[] } {
    const ids = [...messages]
        .filter((m) => !!m.messageId)
        .sort((a, b) => (a.at?.getTime() ?? 0) - (b.at?.getTime() ?? 0))
        .map((m) => m.messageId as string);
    if (ids.length === 0) return { references: [] };
    const unique: string[] = [];
    for (const id of ids) {
        const at = unique.indexOf(id);
        if (at >= 0) unique.splice(at, 1);
        unique.push(id);
    }
    const root = ids[0];
    const tail = unique.filter((i) => i !== root).slice(-keep);
    return { inReplyTo: unique[unique.length - 1], references: [root, ...tail] };
}

const ADDRESS = /^[^\s@<>,;]+@[^\s@<>,;]+$/;

/**
 * Who else to copy on a reply: the people who were on the customer's email, without the person it goes to, the mailbox itself,
 * anything that is not an address, and without listing anyone twice.
 */
export function copyList(p: { to: string; mailbox: string; candidates: string[]; max?: number }): string[] {
    const seen = new Set([p.to.trim().toLowerCase(), p.mailbox.trim().toLowerCase()]);
    const out: string[] = [];
    for (const raw of p.candidates) {
        const a = String(raw ?? "").trim().toLowerCase();
        if (!a || !ADDRESS.test(a) || seen.has(a)) continue;
        seen.add(a);
        out.push(a);
        if (out.length >= (p.max ?? 20)) break;
    }
    return out;
}
