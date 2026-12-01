import { BadRequestException, Body, Controller, Get, Header, HttpCode, NotFoundException, Post, Put, Req } from "@nestjs/common";
import { IsArray, IsBoolean, IsObject, IsOptional, IsString, MaxLength } from "class-validator";
import type { Request } from "express";
import { Public } from "../auth/public.decorator";
import { RequirePerm } from "../auth/require-perm.decorator";
import { isPrivateAddress, peerAddress } from "../common/client-ip";
import { NetworkAccessService } from "./network-access.service";
import { isLoopback } from "./network-access.policy";

const orgOf = (req: Request): string => {
    const u = (req as any)?.user;
    const org = u?.organizationId ?? u?.org ?? null;
    if (!org) throw new BadRequestException("No organization in the session.");
    return String(org);
};
const actorOf = (req: Request) => {
    const u = (req as any).user;
    return { id: String(u.id), email: u.email };
};

/** Every field the screen can send. Production rejects fields that are not declared here. */
export class NetworkAccessDto {
    @IsOptional() @IsString() @MaxLength(20) mode?: string;
    @IsOptional() @IsObject() scopes?: Record<string, boolean>;
    @IsOptional() @IsArray() entries?: unknown[];
    @IsOptional() @IsString() @MaxLength(60_000) emergencyList?: string;
    @IsOptional() @IsString() @MaxLength(60_000) monitoringList?: string;
    @IsOptional() @IsString() @MaxLength(20) proxyMode?: string;
    @IsOptional() @IsString() @MaxLength(20_000) trustedProxies?: string;
    @IsOptional() @IsBoolean() cloudflareHeader?: boolean;
    /** "I accept that the agents and staff addresses listed would be refused." */
    @IsOptional() @IsBoolean() confirmLockout?: boolean;
    /** "I understand I will lose access from this address." */
    @IsOptional() @IsBoolean() confirmSelfLockout?: boolean;
}

export class NetworkAccessTestDto {
    @IsString() @MaxLength(100) address!: string;
    @IsOptional() @IsString() @MaxLength(300) path?: string;
}

export class NetworkAccessAllowDto {
    @IsString() @MaxLength(100) address!: string;
    @IsOptional() @IsString() @MaxLength(20) to?: string;
    @IsOptional() @IsString() @MaxLength(200) label?: string;
    @IsOptional() @IsString() @MaxLength(100) group?: string;
}

export class NetworkAccessParseDto {
    @IsString() @MaxLength(60_000) text!: string;
    @IsOptional() @IsString() @MaxLength(100) group?: string;
}

/** Administration > Security > Network access. */
@Controller("api/admin/network-access")
export class NetworkAccessController {
    constructor(private readonly svc: NetworkAccessService) { }

    @Get()
    @RequirePerm("settings.read")
    get(@Req() req: Request) {
        return this.svc.view(orgOf(req), req);
    }

    @Put()
    @RequirePerm("settings.write")
    save(@Req() req: Request, @Body() body: NetworkAccessDto) {
        return this.svc.save(orgOf(req), actorOf(req), { ...body }, req);
    }

    /** What a draft would lock out (your own address, agents, staff addresses seen recently), without saving anything. */
    @Post("preview")
    @HttpCode(200)
    @RequirePerm("settings.read")
    preview(@Req() req: Request, @Body() body: NetworkAccessDto) {
        return this.svc.preview(orgOf(req), { ...body }, req);
    }

    @Post("test")
    @HttpCode(200)
    @RequirePerm("settings.read")
    test(@Req() req: Request, @Body() body: NetworkAccessTestDto) {
        return this.svc.test(orgOf(req), body.address, body.path);
    }

    @Post("allow")
    @HttpCode(200)
    @RequirePerm("settings.write")
    allow(@Req() req: Request, @Body() body: NetworkAccessAllowDto) {
        return this.svc.addAddress(orgOf(req), actorOf(req), body.address, req, { to: body.to, label: body.label, group: body.group });
    }

    /** Pasted text turned into rows (nothing is saved until the list is saved). */
    @Post("parse")
    @HttpCode(200)
    @RequirePerm("settings.read")
    parse(@Body() body: NetworkAccessParseDto) {
        return this.svc.parse(body.text, body.group);
    }

    @Post("import-staff-list")
    @HttpCode(200)
    @RequirePerm("settings.write")
    importStaff(@Req() req: Request) {
        return this.svc.importStaffList(orgOf(req), actorOf(req), req);
    }

    @Get("refusals.csv")
    @RequirePerm("settings.read")
    @Header("Content-Type", "text/csv; charset=utf-8")
    @Header("Content-Disposition", "attachment; filename=\"network-access-refusals.csv\"")
    @Header("Cache-Control", "no-store")
    csv(@Req() req: Request) {
        return this.svc.refusalsCsv(orgOf(req));
    }
}

export class WebCheckDto {
    @IsOptional() @IsString() @MaxLength(20) scope?: string;
    @IsOptional() @IsString() @MaxLength(400) path?: string;
    @IsOptional() @IsString() @MaxLength(10) method?: string;
}

/**
 * The web app's proxy asks this about each page it is about to serve. It is not under /api, so the web app's rewrite to the API never
 * exposes it, and it answers only callers on this machine or network (the web app), whatever the proxy setting says.
 */
@Public()
@Controller("internal/netaccess")
export class InternalNetworkAccessController {
    constructor(private readonly svc: NetworkAccessService) { }

    @Post("web-check")
    @HttpCode(200)
    async webCheck(@Req() req: Request, @Body() body: WebCheckDto) {
        const peer = peerAddress(req as any);
        if (!peer || !(isLoopback(peer) || isPrivateAddress(peer))) throw new NotFoundException();
        return this.svc.checkPage(req, body.scope, body.path, body.method);
    }
}
