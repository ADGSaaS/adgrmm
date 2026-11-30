// Building a mail as raw MIME, so it can carry Message-ID, In-Reply-To and References. No database, no network.
import MailComposer from "nodemailer/lib/mail-composer";

export type MimeMail = {
    from: string;
    to: string;
    cc?: string[];
    subject: string;
    text: string;
    /** Without angle brackets. */
    messageId?: string;
    inReplyTo?: string;
    references?: string[];
};

const bracket = (id: string) => `<${id.replace(/^<|>$/g, "")}>`;

export function buildMime(m: MimeMail): Promise<Buffer> {
    const composer = new MailComposer({
        ...(m.from ? { from: m.from } : {}),
        to: m.to,
        ...(m.cc?.length ? { cc: m.cc } : {}),
        subject: m.subject,
        text: m.text,
        ...(m.messageId ? { messageId: bracket(m.messageId) } : {}),
        ...(m.inReplyTo ? { inReplyTo: bracket(m.inReplyTo) } : {}),
        ...(m.references?.length ? { references: m.references.map(bracket) } : {}),
    });
    return new Promise((resolve, reject) => composer.compile().build((err, message) => (err ? reject(err) : resolve(message))));
}

/** Graph takes a MIME message as base64 text with the content type text/plain. */
export const mimeBase64 = (mime: Buffer): string => mime.toString("base64");
