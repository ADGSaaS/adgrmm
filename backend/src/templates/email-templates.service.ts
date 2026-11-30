import { BadRequestException, Injectable, Logger } from "@nestjs/common";
import { PrismaService } from "../storage/prisma.service";
import { OrganizationContextService } from "../storage/organization-context.service";
import { SmtpService } from "../smtp/smtp.service";
import {
    EMAIL_AREAS,
    EMAIL_TEMPLATES,
    areaOf,
    checkWordingAs,
    recipientOf,
    renderSubject,
    renderText,
    sampleValues,
    templateDef,
    unknownVariables,
    variablesIn,
    type BodyFormat,
    type EmailTemplateDef,
} from "./email-template-registry";
import {
    DEFAULT_ACCENT,
    STOCK_FOOTER_PREFIX,
    STOCK_HEADER,
    escapeHtml,
    htmlToText,
    renderFrame,
    safeUrl,
    sanitizeHtml,
    textToHtml,
    valueToHtml,
    type FrameSettings,
} from "./email-html";
import { looksLikeEmail } from "../common/text-util";

const VAR = /\{\{\s*([a-z_][a-z0-9_]*)\s*\}\}/gi;

export type RenderedEmail = { subject: string; body: string; html: string | null };

type Saved = { subject: string; body: string; body_format: string; version: number; updated_at: Date; updated_by: string | null };

/** What an administrator may set about the frame (the rest comes from Branding and the company profile). */
export type FrameInput = {
    enabled?: unknown; accentColor?: unknown; logoUrl?: unknown; headerHtml?: unknown; footerHtml?: unknown;
    signature?: unknown; companyDetails?: unknown; footerNote?: unknown;
};

const FRAME_TEXT_MAX = 1000;
const FRAME_HTML_MAX = 5000;

const NO_FRAME: FrameSettings = { enabled: false, accent: DEFAULT_ACCENT, logoUrl: null, orgName: "", headerHtml: null, footerHtml: null, signature: "", companyDetails: "", footerNote: "" };

/** Fills the variables of an HTML body: values are escaped, so a name with markup in it stays text. Unknown variables become empty. */
export function fillHtml(html: string, values: Record<string, string>): string {
    return html.replace(VAR, (_m, name: string) => valueToHtml(String(values[name.toLowerCase()] ?? "")));
}

/**
 * One message from a wording: plain text and HTML. The wording is either plain text (HTML is made from it) or HTML (the text is made
 * from it). The HTML is sanitised after the values are in, so a link made from a value is checked too. `html` is null when the frame
 * is off and the wording is plain text: the message then goes out as plain text, as it did before frames existed.
 */
export function composeMessage(wording: { subject: string; body: string; format: BodyFormat }, values: Record<string, string>, frame: FrameSettings): RenderedEmail {
    const subject = renderSubject(wording.subject, values);
    let text: string;
    let content: string;
    if (wording.format === "html") {
        content = sanitizeHtml(fillHtml(wording.body, values));
        text = htmlToText(content);
    } else {
        text = renderText(wording.body, values);
        content = textToHtml(text);
    }
    // The text part is the message as it was before there was an HTML part, plus the signature and the footer note when they were written.
    if (frame.enabled) {
        if (frame.signature.trim()) text += `\n\n${frame.signature.trim()}`;
        if (frame.footerNote.trim()) text += `\n\n${frame.footerNote.trim()}`;
    }
    const html = wording.format === "html" || frame.enabled ? renderFrame(frame, { subject, contentHtml: content }) : null;
    return { subject, body: text, html };
}

/** The wording of the system emails: the built-in text, or what an administrator changed it to, in one frame. */
@Injectable()
export class EmailTemplatesService {
    private readonly log = new Logger("EmailTemplates");

    constructor(
        private readonly prisma: PrismaService,
        private readonly orgs: OrganizationContextService,
        private readonly smtp: SmtpService,
    ) { }

    private present(def: EmailTemplateDef, row: Saved | undefined) {
        const area = areaOf(def);
        return {
            key: def.key,
            label: def.label,
            description: def.description,
            purpose: def.purpose,
            area,
            areaLabel: EMAIL_AREAS.find((a) => a.key === area)?.label ?? area,
            recipient: recipientOf(def),
            variables: def.variables,
            required: def.required,
            subject: row?.subject ?? def.subject,
            body: row?.body ?? def.body,
            format: (row?.body_format === "html" ? "html" : "text") as BodyFormat,
            defaultSubject: def.subject,
            defaultBody: def.body,
            customized: !!row,
            version: row?.version ?? 0,
            updatedAt: row ? row.updated_at.toISOString() : null,
        };
    }

    async list(orgId: string) {
        const rows = await this.prisma.email_templates.findMany({ where: { organization_id: orgId } });
        const by = new Map(rows.map((r) => [r.key, r]));
        return EMAIL_TEMPLATES.map((d) => this.present(d, by.get(d.key)));
    }

    private async actorName(userId: string | null): Promise<string | null> {
        if (!userId) return null;
        const u = await this.prisma.users.findUnique({ where: { id: userId }, select: { first_name: true, last_name: true, email: true } }).catch(() => null);
        if (!u) return null;
        return ([u.first_name, u.last_name].filter(Boolean).join(" ") || String(u.email)).slice(0, 200);
    }

    async save(orgId: string, key: string, input: { subject?: unknown; body?: unknown; format?: unknown; restoredFrom?: unknown }, userId: string | null) {
        const def = templateDef(key);
        const format: BodyFormat = input.format === "html" ? "html" : "text";
        const w = checkWordingAs(def, input.subject, input.body, format);
        const who = await this.actorName(userId);
        const existing = await this.prisma.email_templates.findUnique({ where: { organization_id_key: { organization_id: orgId, key } } });
        const version = (existing?.version ?? 0) + 1;
        const row = await this.prisma.$transaction(async (tx) => {
            // A wording saved before versions existed is kept as the first version (the migration does this for the ones it found).
            if (existing && (await tx.email_template_versions.count({ where: { organization_id: orgId, key } })) === 0) {
                await tx.email_template_versions.create({ data: { organization_id: orgId, key, version: existing.version, subject: existing.subject, body: existing.body, body_format: existing.body_format, action: "baseline", changed_by: existing.updated_by, created_at: existing.updated_at } });
            }
            const saved = await tx.email_templates.upsert({
                where: { organization_id_key: { organization_id: orgId, key } },
                create: { organization_id: orgId, key, subject: w.subject, body: w.body, body_format: w.format, version, updated_by: userId },
                update: { subject: w.subject, body: w.body, body_format: w.format, version, updated_by: userId, updated_at: new Date() },
            });
            await tx.email_template_versions.create({ data: { organization_id: orgId, key, version, subject: w.subject, body: w.body, body_format: w.format, action: input.restoredFrom ? "restore" : "save", changed_by: userId, changed_by_name: who } });
            return saved;
        });
        return { ...this.present(def, row), sanitised: w.sanitised };
    }

    /** Back to the built-in wording. The history keeps what it was. */
    async reset(orgId: string, key: string, userId: string | null = null) {
        const def = templateDef(key);
        const existing = await this.prisma.email_templates.findUnique({ where: { organization_id_key: { organization_id: orgId, key } } });
        if (existing) {
            const who = await this.actorName(userId);
            await this.prisma.$transaction(async (tx) => {
                if ((await tx.email_template_versions.count({ where: { organization_id: orgId, key } })) === 0) {
                    await tx.email_template_versions.create({ data: { organization_id: orgId, key, version: existing.version, subject: existing.subject, body: existing.body, body_format: existing.body_format, action: "baseline", changed_by: existing.updated_by, created_at: existing.updated_at } });
                }
                await tx.email_template_versions.create({ data: { organization_id: orgId, key, version: existing.version + 1, subject: def.subject, body: def.body, body_format: "text", action: "reset", changed_by: userId, changed_by_name: who } });
                await tx.email_templates.deleteMany({ where: { organization_id: orgId, key } });
            });
        }
        return this.present(def, undefined);
    }

    /** The saved versions of one template, newest first. */
    async history(orgId: string, key: string) {
        const def = templateDef(key);
        const rows = await this.prisma.email_template_versions.findMany({ where: { organization_id: orgId, key }, orderBy: [{ version: "desc" }, { created_at: "desc" }], take: 50 });
        const ids = [...new Set(rows.map((r) => r.changed_by).filter((v): v is string => !!v))];
        const users = ids.length ? await this.prisma.users.findMany({ where: { id: { in: ids } }, select: { id: true, first_name: true, last_name: true, email: true } }) : [];
        const names = new Map(users.map((u) => [u.id, [u.first_name, u.last_name].filter(Boolean).join(" ") || String(u.email)]));
        return {
            key: def.key,
            items: rows.map((r) => ({
                id: r.id,
                version: r.version,
                action: r.action,
                subject: r.subject,
                body: r.body,
                format: r.body_format,
                changedBy: r.changed_by_name ?? (r.changed_by ? names.get(r.changed_by) ?? null : null),
                at: r.created_at.toISOString(),
            })),
        };
    }

    /* ------------------------------ the frame ------------------------------ */

    private async orgName(orgId: string): Promise<string> {
        const o = await this.prisma.organizations.findUnique({ where: { id: orgId }, select: { name: true } }).catch(() => null);
        if (o?.name?.trim()) return o.name.trim();
        const c = await this.prisma.company_profile.findUnique({ where: { id: 1 } }).catch(() => null);
        return c?.name?.trim() ?? "";
    }

    private async companyLines(): Promise<string> {
        const c = await this.prisma.company_profile.findUnique({ where: { id: 1 } }).catch(() => null);
        if (!c) return "";
        const city = [c.postal, c.city].filter(Boolean).join(" ");
        return [
            c.legal_name || c.name,
            [c.address1, c.address2].filter(Boolean).join(", "),
            [city, c.state, c.country].filter(Boolean).join(", "),
            [c.phone, c.email, c.website].filter(Boolean).join(" | "),
        ].filter((l) => l && l.trim()).join("\n");
    }

    /** What the administrator saved about the frame, and what the message really uses (saved values, else Branding and the company profile). */
    async frameSettings(orgId: string): Promise<{ saved: Record<string, unknown>; effective: FrameSettings }> {
        const row = await this.prisma.email_frame.findUnique({ where: { organization_id: orgId } }).catch(() => null);
        const branding = await this.prisma.branding_settings.findFirst({ orderBy: { id: "desc" } }).catch(() => null);
        const hex = (v: string | null | undefined) => (v && /^#[0-9a-f]{6}$/i.test(v.trim()) ? v.trim() : null);
        const url = (v: string | null | undefined) => (v && /^https?:\/\//i.test(v.trim()) && safeUrl(v) ? v.trim() : null);
        // The stock header and footer the Branding page shows before anyone has written their own are not used: the built-in layout is better.
        const custom = (v: string | null | undefined, stock: (s: string) => boolean) => (v && v.trim() && !stock(v.trim()) ? v : null);
        const effective: FrameSettings = {
            enabled: row?.enabled ?? true,
            accent: hex(row?.accent_color) ?? hex(branding?.primary_color) ?? DEFAULT_ACCENT,
            logoUrl: url(row?.logo_url) ?? url(branding?.logo_light_url) ?? null,
            orgName: await this.orgName(orgId),
            headerHtml: row?.header_html?.trim() ? row.header_html : custom(branding?.email_header, (s) => s === STOCK_HEADER),
            footerHtml: row?.footer_html?.trim() ? row.footer_html : custom(branding?.email_footer, (s) => s.startsWith(STOCK_FOOTER_PREFIX)),
            signature: row?.signature ?? "",
            companyDetails: row?.company_details ?? (await this.companyLines()),
            footerNote: row?.footer_note ?? "",
        };
        return {
            saved: {
                enabled: row?.enabled ?? true,
                accentColor: row?.accent_color ?? null,
                logoUrl: row?.logo_url ?? null,
                headerHtml: row?.header_html ?? null,
                footerHtml: row?.footer_html ?? null,
                signature: row?.signature ?? "",
                companyDetails: row?.company_details ?? null,
                footerNote: row?.footer_note ?? "",
                updatedAt: row?.updated_at?.toISOString() ?? null,
            },
            effective,
        };
    }

    private checkFrame(input: FrameInput) {
        const text = (v: unknown, label: string, max = FRAME_TEXT_MAX) => {
            const s = String(v ?? "").replace(/\r\n?/g, "\n").trim();
            if (s.length > max) throw new BadRequestException(`${label} is too long (${max} characters at most).`);
            return s;
        };
        const accent = String(input.accentColor ?? "").trim();
        if (accent && !/^#[0-9a-f]{6}$/i.test(accent)) throw new BadRequestException("The accent colour must look like #2563eb.");
        const logo = String(input.logoUrl ?? "").trim();
        if (logo && (!/^https?:\/\//i.test(logo) || !safeUrl(logo) || logo.length > 500)) throw new BadRequestException("The logo must be an http or https address.");
        const html = (v: unknown, label: string) => {
            const s = text(v, label, FRAME_HTML_MAX);
            return s ? sanitizeHtml(s) : null;
        };
        const details = input.companyDetails === null || input.companyDetails === undefined || String(input.companyDetails).trim() === "" ? null : text(input.companyDetails, "The company details");
        return {
            enabled: input.enabled !== false,
            accent_color: accent || null,
            logo_url: logo || null,
            header_html: html(input.headerHtml, "The header"),
            footer_html: html(input.footerHtml, "The footer"),
            signature: text(input.signature, "The signature"),
            company_details: details,
            footer_note: text(input.footerNote, "The footer note"),
        };
    }

    async saveFrame(orgId: string, input: FrameInput, userId: string | null) {
        const v = this.checkFrame(input ?? {});
        await this.prisma.email_frame.upsert({
            where: { organization_id: orgId },
            create: { organization_id: orgId, ...v, updated_by: userId },
            update: { ...v, updated_by: userId, updated_at: new Date() },
        });
        return this.frameSettings(orgId);
    }

    /** Back to Branding and the company profile for everything, and the frame on. */
    async resetFrame(orgId: string) {
        await this.prisma.email_frame.deleteMany({ where: { organization_id: orgId } });
        return this.frameSettings(orgId);
    }

    /** An example message in the frame, for an unsaved draft of the settings (or the saved ones when no draft is given). */
    async framePreview(orgId: string, draft: FrameInput | undefined) {
        const base = (await this.frameSettings(orgId)).effective;
        let frame = base;
        if (draft && Object.keys(draft).length) {
            const v = this.checkFrame(draft);
            frame = {
                ...base,
                enabled: v.enabled,
                accent: v.accent_color ?? base.accent,
                logoUrl: v.logo_url ?? base.logoUrl,
                headerHtml: v.header_html ?? base.headerHtml,
                footerHtml: v.footer_html ?? base.footerHtml,
                signature: v.signature,
                companyDetails: v.company_details ?? base.companyDetails,
                footerNote: v.footer_note,
            };
        }
        const content = textToHtml("Hello Jordan,\n\nThis is how an email from your system looks: the logo and colour from Branding, your wording, the signature and the footer.\n\nExample link: https://console.example.com/tickets/1042");
        return { html: renderFrame({ ...frame, enabled: true }, { subject: "Example email", contentHtml: content }), effective: frame };
    }

    /* ------------------------------ preview, test, render ------------------------------ */

    private async savedWording(orgId: string, def: EmailTemplateDef): Promise<{ subject: string; body: string; format: BodyFormat }> {
        const saved = await this.prisma.email_templates.findUnique({ where: { organization_id_key: { organization_id: orgId, key: def.key } } });
        return saved ? { subject: saved.subject, body: saved.body, format: saved.body_format === "html" ? "html" : "text" } : { subject: def.subject, body: def.body, format: "text" };
    }

    /**
     * What an edited (not yet saved) wording looks like, with sample values. A variable the email does not have is not an error here:
     * it renders empty, as it would in a sent email, and is listed in `unknown` so the editor can flag it.
     */
    async preview(key: string, input: { subject?: unknown; body?: unknown; format?: unknown }, orgId?: string) {
        const def = templateDef(key);
        const org = orgId ?? (await this.orgs.getDefaultOrganizationId());
        const format: BodyFormat = input.format === "html" ? "html" : "text";
        const subject = String(input.subject ?? "").replace(/\s+/g, " ").trim();
        const body = String(input.body ?? "").replace(/\r\n?/g, "\n").trim();
        if (!subject) throw new BadRequestException("Give the email a subject.");
        if (!body) throw new BadRequestException("Write the email's text.");
        const clean = format === "html" ? sanitizeHtml(body) : body;
        const frame = (await this.frameSettings(org)).effective;
        const mail = composeMessage({ subject, body: clean, format }, sampleValues(def), frame);
        const used = new Set([...variablesIn(subject), ...variablesIn(clean)]);
        return {
            subject: mail.subject,
            body: mail.body,
            html: mail.html,
            unknown: unknownVariables(def, subject, clean),
            missing: def.required.filter((n) => !used.has(n)),
            sanitised: format === "html" && clean.replace(/\s+/g, "") !== body.replace(/\s+/g, ""),
        };
    }

    /** Sends the wording (as typed, or as saved) with sample values to one address, through the mailbox set up for it. */
    async test(orgId: string, key: string, input: { to?: unknown; subject?: unknown; body?: unknown; format?: unknown }) {
        const def = templateDef(key);
        const to = String(input.to ?? "").trim();
        if (!looksLikeEmail(to)) throw new BadRequestException("Enter the email address to send the test to.");
        let wording: { subject: string; body: string; format: BodyFormat };
        if (input.subject !== undefined || input.body !== undefined) {
            const w = checkWordingAs(def, input.subject, input.body, input.format === "html" ? "html" : "text");
            wording = { subject: w.subject, body: w.body, format: w.format };
        } else {
            wording = await this.savedWording(orgId, def);
        }
        const frame = (await this.frameSettings(orgId)).effective;
        const mail = composeMessage(wording, sampleValues(def), frame);
        const note = "This is a test with sample values. Nothing was sent to a customer.";
        const html = mail.html ? mail.html.replace("</body>", `<p style="font-family:sans-serif;font-size:12px;color:#6b7280;text-align:center">${escapeHtml(note)}</p></body>`) : undefined;
        const res = await this.smtp.sendPlain(def.purpose, to, `[Test] ${mail.subject}`, `${mail.body}\n\n--\n${note}`, html);
        return { ok: res.ok, message: res.ok ? `Sent to ${to}.` : res.result };
    }

    /**
     * The subject, text and HTML to send for one email: the saved wording, or the built-in, with the values filled in and the frame
     * around it. Without an organization (alerts have no session) it is the default organization's.
     */
    async render(key: string, values: Record<string, string>, orgId?: string): Promise<RenderedEmail> {
        const def = templateDef(key);
        let wording: { subject: string; body: string; format: BodyFormat } = { subject: def.subject, body: def.body, format: "text" };
        let frame: FrameSettings = NO_FRAME;
        try {
            const org = orgId ?? (await this.orgs.getDefaultOrganizationId());
            wording = await this.savedWording(org, def);
            frame = (await this.frameSettings(org)).effective;
        } catch (e) {
            // A problem reading the saved wording must not stop the email: the built-in text is used, with no frame.
            this.log.warn(`Using the built-in wording for ${key}: ${(e as Error).message}`);
        }
        return composeMessage(wording, values, frame);
    }
}
