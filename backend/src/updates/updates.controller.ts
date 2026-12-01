// backend/src/updates/updates.controller.ts
//
// Administration > Updates.
//   GET  /api/admin/updates            what is installed, what is new, the upgrade in progress     settings.environment.read
//   GET  /api/admin/updates/banner     whether to show the "upgrade available" banner to me        settings.environment.read
//   POST /api/admin/updates/dismiss    hide the banner for me for one version                      settings.environment.read
//   POST /api/admin/updates/check      check now                                                   settings.write
//   PUT  /api/admin/updates/settings   the check and the automatic upgrade                         settings.write (+ system.upgrade for the automatic upgrade)
//   POST /api/admin/updates/upgrade    start an upgrade                                            system.upgrade
// Sign-in sessions only (no API keys), never cached.
import { Body, Controller, ForbiddenException, Get, HttpCode, Post, Put, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { HumanSessionGuard } from "../auth/human-session.guard";
import { RequirePerm } from "../auth/require-perm.decorator";
import { DismissDto, UpdateSettingsDto, UpgradeDto } from "./updates.dto";
import { Actor, UpdatesService } from "./updates.service";

const noStore = (res: Response) => {
    res.setHeader("Cache-Control", "private, no-store, max-age=0");
    res.setHeader("Pragma", "no-cache");
    res.setHeader("Vary", "Cookie, Authorization");
};
const actorOf = (req: any): Actor => ({ id: req?.user?.id ? String(req.user.id) : null, email: req?.user?.email ? String(req.user.email) : null });
const can = (req: any, perm: string) => !!(req?.effectivePermissions as Set<string> | undefined)?.has(perm);

@Controller("/api/admin/updates")
@UseGuards(HumanSessionGuard)
export class UpdatesController {
    constructor(private readonly updates: UpdatesService) { }

    @Get()
    @RequirePerm("settings.environment.read")
    status(@Req() req: any, @Res({ passthrough: true }) res: Response, @Query("log") log?: string) {
        noStore(res);
        return this.updates.status({ canUpgrade: can(req, "system.upgrade"), log: log === "0" ? false : undefined });
    }

    @Get("banner")
    @RequirePerm("settings.environment.read")
    banner(@Req() req: any, @Res({ passthrough: true }) res: Response) {
        noStore(res);
        return this.updates.banner(actorOf(req).id, can(req, "system.upgrade"));
    }

    @Post("dismiss")
    @HttpCode(200)
    @RequirePerm("settings.environment.read")
    dismiss(@Req() req: any, @Body() body: DismissDto) {
        const id = actorOf(req).id;
        if (!id) throw new ForbiddenException("A signed-in person is required.");
        return this.updates.dismiss(id, body.version);
    }

    @Post("check")
    @HttpCode(200)
    @RequirePerm("settings.write")
    async check(@Req() req: any, @Res({ passthrough: true }) res: Response) {
        noStore(res);
        const r = await this.updates.checkNow();
        return { ...r, status: await this.updates.status({ canUpgrade: can(req, "system.upgrade") }) };
    }

    @Put("settings")
    @RequirePerm("settings.write")
    async settings(@Req() req: any, @Body() body: UpdateSettingsDto) {
        const touchesAuto = ["autoUpgrade", "autoScope", "windowStartHour", "windowEndHour", "windowDays"].some((k) => (body as any)[k] !== undefined);
        if (touchesAuto && !can(req, "system.upgrade")) throw new ForbiddenException("Changing the automatic upgrade needs the right to upgrade the server.");
        await this.updates.saveSettings({ ...body }, actorOf(req), req);
        return this.updates.status({ canUpgrade: can(req, "system.upgrade") });
    }

    @Post("upgrade")
    @HttpCode(202)
    @RequirePerm("system.upgrade")
    async upgrade(@Req() req: any, @Body() body: UpgradeDto) {
        const r = await this.updates.requestUpgrade(body.version, "manual", actorOf(req), req);
        return { requested: true, runId: r.runId, fromVersion: r.fromVersion, toVersion: r.toVersion, status: await this.updates.status({ canUpgrade: true }) };
    }
}
