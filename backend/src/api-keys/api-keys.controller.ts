// backend/src/api-keys/api-keys.controller.ts
//
// Managing API keys from the console (cookie sign-in, like the rest of /api). Creating and rotating a key needs a real interactive session:
// an API key can never mint another key.
import { Body, Controller, Get, HttpCode, Param, Post, Req, UseGuards, UsePipes, ValidationPipe } from "@nestjs/common";
import { Type } from "class-transformer";
import { IsArray, IsInt, IsISO8601, IsOptional, IsString, Max, MaxLength, Min } from "class-validator";
import { RequirePerm } from "../auth/require-perm.decorator";
import { HumanSessionGuard } from "../auth/human-session.guard";
import { AuditService } from "../audit/audit.service";
import { ApiKeysService } from "./api-keys.service";

class CreateKeyDto {
    @IsString() @MaxLength(120) name!: string;
    @IsArray() @IsString({ each: true }) scopes!: string[];
    @IsOptional() @IsArray() @IsString({ each: true }) scriptIds?: string[];
    @IsOptional() @IsArray() @IsString({ each: true }) customerIds?: string[];
    @IsOptional() @IsArray() @IsString({ each: true }) deviceIds?: string[];
    @IsOptional() @IsArray() @IsString({ each: true }) ipAllow?: string[];
    @IsOptional() @IsISO8601() expiresAt?: string;
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(1000) rateLimitPerMin?: number;
}

class RotateDto {
    /** Keep the old key working this many minutes (0 to 1440) so a caller can switch over. 0 stops it now. */
    @IsOptional() @Type(() => Number) @IsInt() @Min(0) @Max(1440) graceMinutes?: number;
}

const userOf = (req: any): string => String(req?.user?.id ?? "");

@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller("api/users/me/api-keys")
export class MyApiKeysController {
    constructor(private readonly keys: ApiKeysService, private readonly audit: AuditService) { }

    @Get()
    @RequirePerm("apikeys.own")
    list(@Req() req: any) {
        return this.keys.listMine(userOf(req));
    }

    /** The only response that ever holds the key itself. */
    @Post()
    @UseGuards(HumanSessionGuard)
    @RequirePerm("apikeys.own")
    async create(@Req() req: any, @Body() body: CreateKeyDto) {
        const made = await this.keys.create(userOf(req), body);
        await this.record(req, "api_key.create", made.id, made.keyId, { name: made.name, scopes: made.scopes, expiresAt: made.expiresAt, ipRestricted: !!made.ipAllow?.length, scriptList: !!made.scriptIds, customerList: !!made.customerIds, deviceList: !!made.deviceIds });
        return made;
    }

    @Post(":id/rotate")
    @HttpCode(200)
    @UseGuards(HumanSessionGuard)
    @RequirePerm("apikeys.own")
    async rotate(@Req() req: any, @Param("id") id: string, @Body() body: RotateDto) {
        const made = await this.keys.rotate(id, userOf(req), body?.graceMinutes ?? 0);
        await this.record(req, "api_key.rotate", made.id, made.keyId, { name: made.name, rotatedFrom: made.rotatedFrom, oldKeyStopsAt: made.oldKeyStopsAt });
        return made;
    }

    @Post(":id/revoke")
    @HttpCode(200)
    @RequirePerm("apikeys.own")
    async revoke(@Req() req: any, @Param("id") id: string) {
        const done = await this.keys.revoke(id, userOf(req), { any: false });
        await this.record(req, "api_key.revoke", id, done.keyId, { name: done.name });
        return done;
    }

    private record(req: any, action: string, id: string, label: string, details: Record<string, unknown>) {
        return this.audit.record({ action, category: "api", outcome: "success", actorUserId: userOf(req), actorEmail: req?.user?.email ?? null, targetType: "api_key", targetId: id, targetLabel: label, req, details });
    }
}

@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller("api/admin/api-keys")
export class AdminApiKeysController {
    constructor(private readonly keys: ApiKeysService, private readonly audit: AuditService) { }

    @Get()
    @RequirePerm("apikeys.admin")
    list() {
        return this.keys.listAll();
    }

    @Post(":id/revoke")
    @HttpCode(200)
    @RequirePerm("apikeys.admin")
    async revoke(@Req() req: any, @Param("id") id: string) {
        const done = await this.keys.revoke(id, userOf(req), { any: true });
        await this.audit.record({ action: "api_key.revoke", category: "api", outcome: "success", actorUserId: userOf(req), actorEmail: req?.user?.email ?? null, targetType: "api_key", targetId: id, targetLabel: done.keyId, req, details: { name: done.name, ownerId: done.ownerId, byAdministrator: true } });
        return done;
    }
}
