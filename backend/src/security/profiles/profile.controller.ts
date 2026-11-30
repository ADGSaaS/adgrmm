// backend/src/security/profiles/profile.controller.ts
// Security baseline profiles. Reading needs devices.read (the device endpoints also pass the customer limit, DeviceAccessGuard).
// Choosing, importing and removing profiles is an administration change: settings.write. A scan needs devices.actions, like the normal scan.
import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Req, UseGuards } from "@nestjs/common";
import { RequirePerm } from "../../auth/require-perm.decorator";
import { DeviceAccessGuard } from "../../access/device-access.guard";
import { AuditService } from "../../audit/audit.service";
import { SecurityService } from "../security.service";
import { SecurityProfileService } from "./profile.service";

const orgOf = (req: any): string => {
    const u = req?.user;
    const org = u?.organizationId ?? u?.org ?? null;
    if (!org) throw new BadRequestException("No organization in the session.");
    return String(org);
};
const actorOf = (req: any) => ({ id: String(req.user.id), email: req.user.email ? String(req.user.email) : null });

@Controller("api/security/profiles")
export class SecurityProfilesController {
    constructor(private readonly profiles: SecurityProfileService) { }

    @Get()
    @RequirePerm("devices.read")
    list(@Req() req: any) { return this.profiles.list(orgOf(req)); }

    @Post("import")
    @HttpCode(200)
    @RequirePerm("settings.write")
    import(@Req() req: any, @Body() body: unknown) { return this.profiles.importProfile(orgOf(req), actorOf(req), body, req); }

    @Get(":key")
    @RequirePerm("devices.read")
    one(@Req() req: any, @Param("key") key: string) { return this.profiles.describe(orgOf(req), key); }

    @Delete(":key")
    @RequirePerm("settings.write")
    remove(@Req() req: any, @Param("key") key: string) { return this.profiles.deleteProfile(orgOf(req), actorOf(req), key, req); }
}

@Controller("api/security/profile-assignments")
export class SecurityProfileAssignmentsController {
    constructor(private readonly profiles: SecurityProfileService) { }

    @Get()
    @RequirePerm("settings.read")
    get(@Req() req: any) { return this.profiles.assignments(orgOf(req)); }

    /** { scope: "global" | "customer", customerId?, profile: key | null } (null clears: a customer then follows the global choice). */
    @Put()
    @RequirePerm("settings.write")
    set(@Req() req: any, @Body() body: { scope?: string; customerId?: string; profile?: string | null }) {
        const b = body && typeof body === "object" ? body : {};
        if (b.scope !== "global" && b.scope !== "customer") throw new BadRequestException("scope must be global or customer.");
        if (b.profile !== null && typeof b.profile !== "string") throw new BadRequestException("profile must be a profile key or null.");
        return this.profiles.assign(orgOf(req), actorOf(req), b.scope, b.scope === "customer" ? String(b.customerId ?? "") : null, b.profile ?? null, req);
    }
}

@UseGuards(DeviceAccessGuard)
@Controller("api/devices/:id/security/profile")
export class DeviceSecurityProfileController {
    constructor(private readonly profiles: SecurityProfileService, private readonly security: SecurityService, private readonly audit: AuditService) { }

    @Get()
    @RequirePerm("devices.read")
    async view(@Req() req: any, @Param("id") id: string) {
        return this.profiles.view(orgOf(req), await this.security.device(id));
    }

    @Post("scan")
    @HttpCode(200)
    @RequirePerm(["devices.read", "devices.actions"])
    async scan(@Req() req: any, @Param("id") id: string) {
        const d = await this.security.device(id);
        try {
            const r = await this.profiles.scan(orgOf(req), d);
            void this.audit.record({ action: "device.security.profile_scan", category: "device", outcome: "success", actorUserId: String(req.user.id), actorEmail: req.user.email ?? null, req, targetType: "device", targetId: d.id, targetLabel: d.name, details: { profile: r.profile, pending: r.pending } });
            return r;
        } catch (e: any) {
            void this.audit.record({ action: "device.security.profile_scan", category: "device", outcome: "failure", actorUserId: String(req.user.id), actorEmail: req.user.email ?? null, req, targetType: "device", targetId: d.id, targetLabel: d.name, details: { error: String(e?.message ?? "").slice(0, 200) } });
            throw e;
        }
    }
}
