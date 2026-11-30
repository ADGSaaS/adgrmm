// Queues a removal by the program's own registry entry as a signed agent task (software_install, action "uninstall", method "registry").
// The target is named by the stable id the device reported for one of its own Uninstall keys; nothing in the request is a command.
import { BadRequestException, ConflictException, Injectable, NotFoundException } from "@nestjs/common";
import { PrismaService } from "../storage/prisma.service";
import { OrganizationContextService } from "../storage/organization-context.service";
import { ClientAccessService } from "../reports/client-access.service";
import { buildRegistryPayload, cleanRegId, cleanUninstallInfo, UninstallRefusal } from "./registry-uninstall.core";

const ONLINE_WITHIN_MS = 5 * 60_000;
const DUPLICATE_WINDOW_MS = 30 * 60_000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

@Injectable()
export class RegistryUninstallService {
    constructor(
        private readonly prisma: PrismaService,
        private readonly orgs: OrganizationContextService,
        private readonly access: ClientAccessService,
    ) { }

    async queue(deviceId: string, body: unknown, userId: string | null, organizationId?: string | null) {
        if (!UUID.test(deviceId)) throw new BadRequestException("That device is not valid.");
        if (!body || typeof body !== "object") throw new BadRequestException("Nothing was sent.");
        const input = body as Record<string, unknown>;
        const regId = cleanRegId(input.regId);
        if (!regId) throw new BadRequestException("Choose a program from this device's software list.");

        const orgId = organizationId || (await this.orgs.getDefaultOrganizationId());
        const scope = await this.access.scopeFor(userId);
        if (!(await this.access.canSeeDevice(scope, deviceId))) throw new NotFoundException("Device not found");
        const agent = await this.prisma.agents.findFirst({
            where: { device_id: deviceId, devices: { sites: { clients: { organization_id: orgId } } } },
            select: { id: true, last_check_in_at: true, facts: true, devices: { select: { operating_system: true } } },
        });
        if (!agent) throw new NotFoundException("That device has no agent.");
        const os = String((agent.facts as any)?.os ?? agent.devices?.operating_system ?? "").toLowerCase();
        if (os && !os.includes("windows")) throw new BadRequestException("Removing a program by its registry entry is for Windows devices.");

        // The target must be one of THIS device's own reported programs.
        const row = await this.prisma.agent_software.findFirst({
            where: { agent_id: agent.id, reg_id: regId },
            select: { name: true, scope: true, installed_user: true, uninstall_info: true },
        });
        if (!row) throw new ConflictException("That program is not in this device's last software report. Wait for its next report (or refresh the list), then try again.");

        if (!agent.last_check_in_at || Date.now() - agent.last_check_in_at.getTime() > ONLINE_WITHIN_MS) {
            throw new ConflictException("This device is offline right now. A removal is not queued for later, because the list may have changed by then.");
        }

        let payload: Record<string, unknown>;
        try {
            payload = buildRegistryPayload(input, {
                name: row.name,
                regId,
                scope: row.scope === "user" ? "user" : "machine",
                user: row.installed_user,
                info: cleanUninstallInfo(row.uninstall_info),
            });
        } catch (e) {
            if (e instanceof UninstallRefusal) throw e.status === 400 ? new BadRequestException(e.message) : new ConflictException(e.message);
            throw e;
        }

        // The same program is not queued twice while the first is waiting or running.
        const open = await this.prisma.agent_tasks.findMany({
            where: { agent_id: agent.id, type: "software_install", status: { in: ["pending", "queued", "running"] }, created_at: { gte: new Date(Date.now() - DUPLICATE_WINDOW_MS) } },
            select: { payload: true },
        });
        if (open.some((t) => (t.payload as any)?.regId === regId)) throw new ConflictException("A removal of this program is already waiting or running on this device.");

        const now = new Date();
        const { id } = await this.prisma.agent_tasks.create({
            data: { agent_id: agent.id, type: "software_install", payload: payload as any, status: "queued", queued_at: now, created_by: userId, created_at: now, updated_at: now },
            select: { id: true },
        });
        return { accepted: true as const, taskId: id };
    }
}
