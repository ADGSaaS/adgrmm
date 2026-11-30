// backend/src/itdocs/itdocs.service.ts
import { EmailTemplatesService } from "../templates/email-templates.service";
import { AssetsService } from "../assets/assets.service";
import { ClientAccessService, deviceWhereOf, type AccessScope } from "../reports/client-access.service";
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { Prisma } from "@prisma/client";
import { isIP } from "node:net";
import { PrismaService } from "../storage/prisma.service";
import { OrganizationContextService } from "../storage/organization-context.service";
import { SmtpService } from "../smtp/smtp.service";
import { csvCell } from "../assets/assets.service";

/**
 * What an asset can be. The first group can run an agent; everything after "mobile" is a thing that cannot (a firewall, a printer, a UPS ...)
 * and is recorded by hand or from Network discovery and SNMP. "network" stays for assets saved before the specific types existed.
 */
export const ASSET_KINDS = ["computer", "server", "firewall", "router", "switch", "access_point", "network", "printer", "ups", "storage", "camera", "phone", "mobile", "licence", "domain", "certificate", "other"] as const;
/** The types that never run an agent, so the list can filter on "no agent". */
export const AGENTLESS_KINDS = ["firewall", "router", "switch", "access_point", "network", "printer", "ups", "storage", "camera", "phone"] as const;
export const LINK_TYPES = ["ticket", "device", "asset"] as const;
export type LinkType = (typeof LINK_TYPES)[number];

export type AssetInput = {
    clientId: string;
    name: string;
    kind: string;
    manufacturer?: string | null;
    model?: string | null;
    serialNumber?: string | null;
    location?: string | null;
    /** The site of the customer the asset is at. Left out on a change, the site stays (unless the customer changes). null or "" clears it. */
    siteId?: string | null;
    ipAddress?: string | null;
    macAddress?: string | null;
    firmware?: string | null;
    purchaseDate?: string | null;
    expiresAt?: string | null;
    notes?: string | null;
};

const SYNC_EVERY_MS = 60 * 60_000;
const NOTICE_DAYS = [30, 7, 1];

const asRecord = (v: unknown): Record<string, unknown> => (v && typeof v === "object" && !Array.isArray(v) ? (v as Record<string, unknown>) : {});
const dateOnly = (value: Date | null | undefined) => (value ? value.toISOString().slice(0, 10) : null);

function toDate(value: string | null | undefined): Date | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === "") return null;
    const date = new Date(`${value}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(date.getTime())) throw new BadRequestException("Dates must look like 2026-12-31.");
    return date;
}

@Injectable()
export class ItDocsService {
    private readonly logger = new Logger(ItDocsService.name);
    private syncing = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly orgs: OrganizationContextService,
        private readonly smtp: SmtpService,
        private readonly assets: AssetsService,
        private readonly access: ClientAccessService,
        private readonly templates?: EmailTemplatesService,
    ) { }

    private orgId() {
        return this.orgs.getDefaultOrganizationId();
    }

    private async requireClient(clientId: string, organizationId: string) {
        const client = await this.prisma.clients.findFirst({ where: { id: clientId, organization_id: organizationId }, select: { id: true } });
        if (!client) throw new BadRequestException("That customer does not exist.");
    }

    /* ------------------------------ assets ------------------------------ */

    presentAsset(row: any) {
        const details = (row.details && typeof row.details === "object" && !Array.isArray(row.details) ? row.details : {}) as Record<string, any>;
        return {
            id: row.id,
            client: row.clients ? { id: row.clients.id, name: row.clients.name } : { id: row.client_id, name: "" },
            site: row.sites ? { id: row.sites.id, name: row.sites.name } : null,
            deviceId: row.device_id,
            name: row.name,
            kind: row.kind,
            manufacturer: row.manufacturer,
            model: row.model,
            serialNumber: row.serial_number,
            location: row.location,
            ipAddress: typeof details.ip === "string" ? details.ip : null,
            macAddress: typeof details.mac === "string" ? details.mac : null,
            firmware: typeof details.firmware === "string" ? details.firmware : null,
            purchaseDate: dateOnly(row.purchase_date),
            expiresAt: dateOnly(row.expires_at),
            notes: row.notes,
            details,
            source: row.source,
            lastSyncedAt: row.last_synced_at,
        };
    }

    /**
     * What a person limited to some customers may reach: the assets of their customers, and the assets of devices they can see. Anyone else
     * (no limit) reaches everything. An asset of another customer does not exist for a limited person.
     */
    private async assetScope(userId: string | null | undefined): Promise<{ scope: AccessScope | null; where: Prisma.assetsWhereInput }> {
        const scope = await this.access.scopeFor(userId);
        if (!scope) return { scope, where: {} };
        return { scope, where: { OR: [{ client_id: { in: scope.clients } }, { devices: { is: deviceWhereOf(scope) } }] } };
    }

    /** A limited person can only put an asset on one of their own customers. */
    private assertClientAllowed(scope: AccessScope | null, clientId: string) {
        if (scope && !scope.clients.includes(clientId)) throw new BadRequestException("That customer does not exist.");
    }

    /** The site an asset is to sit at: none, or one of THIS customer's sites. A site of another customer is refused. */
    private async resolveSite(clientId: string, siteId: string | null | undefined): Promise<string | null> {
        if (siteId === null || siteId === undefined || siteId === "") return null;
        const site = await this.prisma.sites.findFirst({ where: { id: siteId, client_id: clientId }, select: { id: true } });
        if (!site) throw new BadRequestException("That site does not belong to that customer.");
        return site.id;
    }

    async listAssets(params: { clientId?: string; siteId?: string; kind?: string; q?: string; agentless?: string }, userId?: string | null) {
        await this.assets.assertBuiltin();
        const q = params.q?.trim();
        const limit = await this.assetScope(userId);
        const contains = (field: string) => ({ [field]: { contains: q, mode: "insensitive" as const } });
        const rows = await this.prisma.assets.findMany({
            where: {
                AND: [limit.where],
                organization_id: await this.orgId(),
                ...(params.clientId ? { client_id: params.clientId } : {}),
                // "none" is the assets that are at no site
                ...(params.siteId === "none" ? { site_id: null } : params.siteId ? { site_id: params.siteId } : {}),
                ...(params.kind ? { kind: params.kind } : {}),
                ...(params.agentless === "true" ? { device_id: null } : {}),
                ...(q ? { OR: [contains("name"), contains("serial_number"), contains("model"), contains("manufacturer"), contains("location"), { details: { path: ["ip"], string_contains: q } }, { details: { path: ["mac"], string_contains: q.toUpperCase() } }] } : {}),
            },
            orderBy: [{ kind: "asc" }, { name: "asc" }],
            take: 2000,
            include: { clients: { select: { id: true, name: true } }, sites: { select: { id: true, name: true } } },
        });
        return { items: rows.map((r) => this.presentAsset(r)) };
    }

    /** The fields of an asset that live in its details: the address, the hardware address and the firmware. null means "remove it". */
    private detailPatch(input: AssetInput): Record<string, string | null> {
        const patch: Record<string, string | null> = {};
        if (input.ipAddress !== undefined) {
            const ip = (input.ipAddress ?? "").trim();
            if (ip && !isIP(ip)) throw new BadRequestException("The IP address must look like 192.168.1.10 or fe80::1.");
            patch.ip = ip || null;
        }
        if (input.macAddress !== undefined) {
            const raw = (input.macAddress ?? "").trim();
            if (raw) {
                const hex = raw.replace(/[-:.]/g, "");
                if (!/^[0-9a-fA-F]{12}$/.test(hex)) throw new BadRequestException("The MAC address must look like AA:BB:CC:DD:EE:FF.");
                patch.mac = hex.toUpperCase().replace(/(..)(?=.)/g, "$1:");
            } else patch.mac = null;
        }
        if (input.firmware !== undefined) {
            const fw = (input.firmware ?? "").trim();
            if (fw.length > 100) throw new BadRequestException("The firmware version is too long (100 characters at most).");
            patch.firmware = fw || null;
        }
        return patch;
    }

    private mergeDetails(existing: unknown, patch: Record<string, string | null>): Prisma.InputJsonValue {
        const out: Record<string, unknown> = existing && typeof existing === "object" && !Array.isArray(existing) ? { ...(existing as Record<string, unknown>) } : {};
        for (const [k, v] of Object.entries(patch)) { if (v === null) delete out[k]; else out[k] = v; }
        return out as Prisma.InputJsonValue;
    }

    private assetData(input: AssetInput) {
        if (!input.name?.trim()) throw new BadRequestException("Give it a name.");
        if (!(ASSET_KINDS as readonly string[]).includes(input.kind)) throw new BadRequestException("Choose a type.");
        return {
            name: input.name.trim(),
            kind: input.kind,
            manufacturer: input.manufacturer || null,
            model: input.model || null,
            serial_number: input.serialNumber || null,
            location: input.location || null,
            purchase_date: toDate(input.purchaseDate) ?? null,
            expires_at: toDate(input.expiresAt) ?? null,
            notes: input.notes || null,
            updated_at: new Date(),
        };
    }

    async createAsset(input: AssetInput, userId?: string | null) {
        await this.assets.assertBuiltin();
        const organizationId = await this.orgId();
        this.assertClientAllowed((await this.assetScope(userId)).scope, input.clientId);
        await this.requireClient(input.clientId, organizationId);
        const siteId = await this.resolveSite(input.clientId, input.siteId);
        const details = this.mergeDetails({}, this.detailPatch(input));
        const row = await this.prisma.assets.create({ data: { ...this.assetData(input), details, organization_id: organizationId, client_id: input.clientId, site_id: siteId }, select: { id: true } });
        return { id: row.id, siteId };
    }

    async updateAsset(id: string, input: AssetInput, userId?: string | null) {
        await this.assets.assertBuiltin();
        const limit = await this.assetScope(userId);
        const existing = await this.prisma.assets.findFirst({ where: { id, organization_id: await this.orgId(), AND: [limit.where] } });
        if (!existing) throw new NotFoundException("Not found");
        this.assertClientAllowed(limit.scope, input.clientId);
        await this.requireClient(input.clientId, existing.organization_id);
        const clientChanged = input.clientId !== existing.client_id;
        // An asset that comes from a device sits where the device sits: move the device to change its customer or site.
        if (existing.device_id && (clientChanged || (input.siteId !== undefined && (input.siteId || null) !== existing.site_id))) {
            throw new ConflictException("This record comes from a device with an agent. Move the device to change its customer or site.");
        }
        // Not sent: the site stays, unless the customer changed (then the old customer's site cannot stay). Sent: it must be this customer's.
        const siteId = input.siteId === undefined ? (clientChanged ? null : existing.site_id) : await this.resolveSite(input.clientId, input.siteId);
        const data = this.assetData(input);
        const moved = dateOnly(existing.expires_at) !== dateOnly(data.expires_at);
        await this.prisma.assets.update({
            where: { id },
            data: {
                ...data,
                client_id: input.clientId,
                site_id: siteId,
                details: this.mergeDetails(existing.details, this.detailPatch(input)),
                // A new expiry date earns its notices again.
                ...(moved ? { expiry_notice_days: null } : {}),
            },
        });
        return { id, siteId };
    }

    async deleteAsset(id: string, userId?: string | null) {
        await this.assets.assertBuiltin();
        const existing = await this.prisma.assets.findFirst({ where: { id, organization_id: await this.orgId(), AND: [(await this.assetScope(userId)).where] } });
        if (!existing) throw new NotFoundException("Not found");
        if (existing.device_id) throw new ConflictException("This record comes from a device with an agent. Remove the device instead.");
        await this.prisma.$transaction([
            this.prisma.entity_links.deleteMany({ where: { OR: [{ a_type: "asset", a_id: id }, { b_type: "asset", b_id: id }] } }),
            this.prisma.assets.delete({ where: { id } }),
        ]);
        return { id, deleted: true };
    }

    /** The asset list (with the same filters) as a CSV, for a spreadsheet. A person limited to some customers gets only theirs. */
    async exportAssets(params: { clientId?: string; siteId?: string; kind?: string; q?: string; agentless?: string }, userId?: string | null) {
        const { items } = await this.listAssets(params, userId);
        const cols: Array<[string, (a: ReturnType<ItDocsService["presentAsset"]>) => unknown]> = [
            ["Customer", (a) => a.client.name], ["Site", (a) => a.site?.name ?? ""], ["Name", (a) => a.name], ["Type", (a) => a.kind], ["Manufacturer", (a) => a.manufacturer], ["Model", (a) => a.model],
            ["Serial number", (a) => a.serialNumber], ["IP address", (a) => a.ipAddress], ["MAC address", (a) => a.macAddress], ["Firmware", (a) => a.firmware], ["Location", (a) => a.location],
            ["Purchased", (a) => a.purchaseDate], ["Warranty or licence ends", (a) => a.expiresAt], ["Has an agent", (a) => (a.deviceId ? "yes" : "no")], ["Source", (a) => a.source], ["Notes", (a) => a.notes],
        ];
        const body = [cols.map((c) => csvCell(c[0])).join(","), ...items.map((a) => cols.map((c) => csvCell(c[1](a))).join(","))].join("\r\n") + "\r\n";
        return { filename: `assets-${new Date().toISOString().slice(0, 10)}.csv`, body, count: items.length, truncated: items.length >= 2000 };
    }

    /**
     * Keeps one asset record per device with an agent. Only what the agent reports is overwritten, so
     * a technician's location, warranty date and notes survive every sync.
     */
    async syncFromAgents(): Promise<{ created: number; updated: number }> {
        await this.assets.assertBuiltin();
        const devices = await this.prisma.devices.findMany({
            where: { agents: { isNot: null }, sites: { isNot: null } },
            select: {
                id: true,
                hostname: true,
                alias: true,
                serial_number: true,
                operating_system: true,
                site_id: true,
                sites: { select: { client_id: true, clients: { select: { organization_id: true } } } },
                agents: { select: { facts: true } },
            },
        });
        const existing = await this.prisma.assets.findMany({ where: { device_id: { in: devices.map((d) => d.id) } }, select: { id: true, device_id: true, details: true } });
        const byDevice = new Map(existing.map((a) => [a.device_id, a]));

        let created = 0;
        let updated = 0;
        for (const device of devices) {
            const facts = (device.agents?.facts ?? {}) as Record<string, any>;
            const hw = (facts.device ?? {}) as Record<string, any>;
            const os = String(device.operating_system ?? facts.os ?? "");
            const data = {
                name: device.alias || device.hostname,
                client_id: device.sites!.client_id,
                // the asset sits where the device sits
                site_id: device.site_id,
                model: hw.model ?? hw.Model ?? null,
                serial_number: device.serial_number ?? hw.serial ?? hw.Serial ?? null,
                // what the agent reports is overwritten; what a person added (address, firmware ...) is kept
                details: { ...asRecord(byDevice.get(device.id)?.details), os: os || null, cpu: hw.cpu ?? hw.Cpu ?? null, ram: hw.ram ?? hw.Ram ?? null } as Prisma.InputJsonValue,
                last_synced_at: new Date(),
                updated_at: new Date(),
            };
            const id = byDevice.get(device.id)?.id;
            if (id) {
                await this.prisma.assets.update({ where: { id }, data });
                updated++;
            } else {
                await this.prisma.assets.create({
                    data: {
                        ...data,
                        organization_id: device.sites!.clients.organization_id,
                        device_id: device.id,
                        kind: /server/i.test(os) ? "server" : "computer",
                        source: "agent",
                    },
                });
                created++;
            }
        }
        return { created, updated };
    }

    /* ------------------------------ expiry ------------------------------ */

    /** Everything with a date that runs out: warranties, licences, domains and certificates. */
    async expiring(days = 90, userId?: string | null) {
        const organizationId = await this.orgId();
        const limit = await this.assetScope(userId);
        const until = new Date(Date.now() + days * 86_400_000);
        const builtin = await this.assets.isBuiltin();
        const assets = !builtin ? [] : await this.prisma.assets.findMany({
            where: { organization_id: organizationId, expires_at: { not: null, lte: until }, AND: [limit.where] },
            orderBy: { expires_at: "asc" },
            take: 500,
            include: { clients: { select: { id: true, name: true } } },
        });
        const items = assets
            .map((a) => ({ type: "asset" as const, id: a.id, name: a.name, kind: a.kind, client: a.clients.name, expiresAt: dateOnly(a.expires_at)! }))
            .sort((x, y) => x.expiresAt.localeCompare(y.expiresAt));
        return { items };
    }

    /** Emails the alert recipients when something crosses 30, 7 or 1 days, once per threshold. */
    async sendExpiryNotices(now = new Date()): Promise<{ notified: number; sent: boolean }> {
        // when another system owns assets, it owns the expiry notices too
        if (!(await this.assets.isBuiltin())) return { notified: 0, sent: false };
        const horizon = new Date(now.getTime() + 30 * 86_400_000);
        const due = await this.prisma.assets.findMany({
            where: { expires_at: { not: null, lte: horizon } },
            include: { clients: { select: { name: true } } },
        });

        const toNotify = due
            .map((asset) => {
                const daysLeft = Math.ceil((asset.expires_at!.getTime() - now.getTime()) / 86_400_000);
                const threshold = NOTICE_DAYS.filter((d) => daysLeft <= d).pop() ?? 30;
                return { asset, daysLeft, threshold };
            })
            .filter(({ asset, threshold }) => asset.expiry_notice_days === null || threshold < asset.expiry_notice_days);
        if (toNotify.length === 0) return { notified: 0, sent: false };

        const channels = await this.prisma.notification_channels.findMany({ where: { kind: "email", enabled: true } });
        const recipients = Array.from(new Set(channels.flatMap((c) => ((c.config as any)?.recipients ?? []) as string[])));
        if (recipients.length === 0) return { notified: 0, sent: false };

        const lines = toNotify
            .sort((a, b) => a.daysLeft - b.daysLeft)
            .map(({ asset, daysLeft }) => `${asset.clients.name}: ${asset.name} (${asset.kind}) ${daysLeft < 0 ? `expired ${-daysLeft} days ago` : daysLeft === 0 ? "expires today" : `expires in ${daysLeft} days`}, on ${dateOnly(asset.expires_at)}`);

        let subject = `${toNotify.length} item${toNotify.length === 1 ? "" : "s"} expiring soon`;
        let text = lines.join("\n");
        let html: string | undefined;
        if (this.templates) {
            const mail = await this.templates.render("expiry_notice", { count: String(toNotify.length), items: toNotify.length === 1 ? "item" : "items", lines: text });
            subject = mail.subject; text = mail.body; html = mail.html ?? undefined;
        }
        const result = await this.smtp.sendWithAttachment("alerts", recipients.join(", "), subject, text, undefined, html);
        // Marked only once sent, so a mail problem means it tries again rather than staying silent.
        if (!result.ok) {
            this.logger.warn(`Could not send expiry notices: ${result.result}`);
            return { notified: 0, sent: false };
        }
        for (const { asset, threshold } of toNotify) {
            await this.prisma.assets.update({ where: { id: asset.id }, data: { expiry_notice_days: threshold } });
        }
        return { notified: toNotify.length, sent: true };
    }

    @Interval(SYNC_EVERY_MS)
    async hourly(): Promise<void> {
        if (this.syncing) return;
        this.syncing = true;
        try {
            if (!(await this.assets.isBuiltin())) return;
            await this.syncFromAgents();
            await this.sendExpiryNotices();
        } catch (err) {
            this.logger.error(`Asset sync failed: ${(err as Error).message}`);
        } finally {
            this.syncing = false;
        }
    }

    /* ------------------------------ links ------------------------------ */

    private ordered(aType: string, aId: string, bType: string, bId: string) {
        return `${aType}:${aId}` < `${bType}:${bId}`
            ? { a_type: aType, a_id: aId, b_type: bType, b_id: bId }
            : { a_type: bType, a_id: bId, b_type: aType, b_id: aId };
    }

    /** The other side has to exist, in this organization, so a link can never expose or point at nothing. */
    private async describe(type: string, id: string, organizationId: string): Promise<{ type: string; id: string; label: string } | null> {
        if (type === "ticket") {
            const t = await this.prisma.tickets.findUnique({ where: { id }, select: { ticket_number: true, subject: true } });
            return t && { type, id, label: `#${t.ticket_number} ${t.subject}` };
        }
        if (type === "device") {
            const d = await this.prisma.devices.findUnique({ where: { id }, select: { hostname: true, alias: true } });
            return d && { type, id, label: d.alias || d.hostname };
        }
        if (type === "asset") {
            const a = await this.prisma.assets.findFirst({ where: { id, organization_id: organizationId }, select: { name: true } });
            return a && { type, id, label: a.name };
        }
        return null;
    }

    async listLinks(type: string, id: string) {
        const organizationId = await this.orgId();
        const rows = await this.prisma.entity_links.findMany({
            where: { organization_id: organizationId, OR: [{ a_type: type, a_id: id }, { b_type: type, b_id: id }] },
            orderBy: { created_at: "asc" },
        });
        const items: Array<{ linkId: string; type: string; id: string; label: string }> = [];
        for (const row of rows) {
            const other = row.a_type === type && row.a_id === id ? { type: row.b_type, id: row.b_id } : { type: row.a_type, id: row.a_id };
            const described = await this.describe(other.type, other.id, organizationId);
            if (described) items.push({ linkId: row.id, ...described });
        }
        return { items };
    }

    async addLink(input: { fromType: string; fromId: string; toType: string; toId: string }, userId: string | null) {
        const organizationId = await this.orgId();
        if (input.fromType === input.toType && input.fromId === input.toId) throw new BadRequestException("Something cannot link to itself.");
        const [from, to] = await Promise.all([this.describe(input.fromType, input.fromId, organizationId), this.describe(input.toType, input.toId, organizationId)]);
        if (!from || !to) throw new BadRequestException("One of those no longer exists.");

        try {
            const row = await this.prisma.entity_links.create({
                data: { ...this.ordered(input.fromType, input.fromId, input.toType, input.toId), organization_id: organizationId, created_by: userId },
                select: { id: true },
            });
            return { id: row.id };
        } catch (err) {
            if ((err as Prisma.PrismaClientKnownRequestError)?.code === "P2002") throw new ConflictException("These are already linked.");
            throw err;
        }
    }

    async removeLink(linkId: string) {
        const { count } = await this.prisma.entity_links.deleteMany({ where: { id: linkId, organization_id: await this.orgId() } });
        if (!count) throw new NotFoundException("Not found");
        return { id: linkId, deleted: true };
    }

    /** What can be picked when adding a link. Never includes secrets. */
    async linkTargets(type: string, q: string) {
        const organizationId = await this.orgId();
        const term = q.trim();
        const contains = { contains: term, mode: "insensitive" as const };
        if (type === "ticket") {
            const rows = await this.prisma.tickets.findMany({ where: term ? { subject: contains } : {}, orderBy: { created_at: "desc" }, take: 20, select: { id: true, ticket_number: true, subject: true } });
            return { items: rows.map((r) => ({ id: r.id, label: `#${r.ticket_number} ${r.subject}` })) };
        }
        if (type === "device") {
            const rows = await this.prisma.devices.findMany({ where: term ? { hostname: contains } : {}, orderBy: { hostname: "asc" }, take: 20, select: { id: true, hostname: true, alias: true } });
            return { items: rows.map((r) => ({ id: r.id, label: r.alias || r.hostname })) };
        }
        if (type === "asset") {
            const rows = await this.prisma.assets.findMany({ where: { organization_id: organizationId, ...(term ? { name: contains } : {}) }, orderBy: { name: "asc" }, take: 20, select: { id: true, name: true } });
            return { items: rows.map((r) => ({ id: r.id, label: r.name })) };
        }
        throw new BadRequestException("Unknown type.");
    }
}
