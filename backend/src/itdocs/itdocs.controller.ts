// backend/src/itdocs/itdocs.controller.ts
import { Body, Controller, Delete, Get, HttpCode, Param, ParseUUIDPipe, Post, Put, Query, Req, Res, UsePipes, ValidationPipe } from "@nestjs/common";
import type { Response } from "express";
import { AuditService } from "../audit/audit.service";
import { IsBoolean, IsIn, IsOptional, IsString, IsUUID, Matches, MaxLength } from "class-validator";
import { RequirePerm } from "../auth/require-perm.decorator";
import { ASSET_KINDS, ItDocsService, LINK_TYPES } from "./itdocs.service";

class AssetDto {
    @IsUUID("all") clientId!: string;
    @IsString() @MaxLength(200) name!: string;
    @IsIn(ASSET_KINDS as unknown as string[]) kind!: string;
    @IsOptional() @IsString() @MaxLength(200) manufacturer?: string;
    @IsOptional() @IsString() @MaxLength(200) model?: string;
    @IsOptional() @IsString() @MaxLength(200) serialNumber?: string;
    @IsOptional() @IsString() @MaxLength(200) location?: string;
    /** One of the customer's sites; null clears it. Left out on a change, the site stays. */
    @IsOptional() @IsUUID("all") siteId?: string | null;
    @IsOptional() @IsString() @MaxLength(64) ipAddress?: string | null;
    @IsOptional() @IsString() @MaxLength(64) macAddress?: string | null;
    @IsOptional() @IsString() @MaxLength(100) firmware?: string | null;
    @IsOptional() @IsString() purchaseDate?: string;
    @IsOptional() @IsString() expiresAt?: string;
    @IsOptional() @IsString() @MaxLength(10_000) notes?: string;
}

class LinkDto {
    @IsIn(LINK_TYPES as unknown as string[]) fromType!: string;
    @IsUUID("all") fromId!: string;
    @IsIn(LINK_TYPES as unknown as string[]) toType!: string;
    @IsUUID("all") toId!: string;
}

class ListQuery {
    @IsOptional() @IsUUID("all") clientId?: string;
    /** A site id, or "none" for assets at no site. */
    @IsOptional() @Matches(/^(none|[0-9a-fA-F-]{36})$/) siteId?: string;
    @IsOptional() @IsString() @MaxLength(200) q?: string;
    @IsOptional() @IsString() kind?: string;
    /** "true": only assets with no agent (firewalls, printers, switches ...). */
    @IsOptional() @IsIn(["true", "false"]) agentless?: string;
    @IsOptional() @IsString() templates?: string;
}

const userOf = (req: any): string | null => req?.user?.id ?? null;

@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller("api/docs")
export class ItDocsController {
    constructor(private readonly docs: ItDocsService, private readonly audit: AuditService) { }

    /* assets */

    @Get("assets")
    @RequirePerm("assets.read")
    assets(@Req() req: any, @Query() query: ListQuery) {
        return this.docs.listAssets(query, req?.user?.id ? String(req.user.id) : null);
    }

    /** The list the page shows (same filters) as a CSV, with the site. Audited, like the other exports. */
    @Get("assets/export")
    @RequirePerm("assets.read")
    async exportAssets(@Req() req: any, @Query() query: ListQuery, @Res() res: Response) {
        const out = await this.docs.exportAssets(query, req?.user?.id ? String(req.user.id) : null);
        void this.audit.record({ action: "assets.export", category: "documentation", outcome: "success", actorUserId: userOf(req), actorEmail: req?.user?.email ? String(req.user.email) : null, req, targetType: "assets", details: { format: "csv", count: out.count } });
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="${out.filename}"`);
        res.setHeader("Cache-Control", "no-store");
        if (out.truncated) res.setHeader("X-Export-Truncated", "true");
        res.send(out.body);
    }

    @Post("assets/sync")
    @HttpCode(200)
    @RequirePerm("assets.write")
    sync() {
        return this.docs.syncFromAgents();
    }

    @Post("assets")
    @RequirePerm("assets.write")
    createAsset(@Req() req: any, @Body() body: AssetDto) {
        return this.docs.createAsset(body, req?.user?.id ? String(req.user.id) : null);
    }

    @Put("assets/:id")
    @RequirePerm("assets.write")
    updateAsset(@Req() req: any, @Param("id", new ParseUUIDPipe()) id: string, @Body() body: AssetDto) {
        return this.docs.updateAsset(id, body, req?.user?.id ? String(req.user.id) : null);
    }

    @Delete("assets/:id")
    @RequirePerm("assets.write")
    deleteAsset(@Req() req: any, @Param("id", new ParseUUIDPipe()) id: string) {
        return this.docs.deleteAsset(id, req?.user?.id ? String(req.user.id) : null);
    }

    @Get("expiring")
    @RequirePerm("assets.read")
    expiring(@Req() req: any, @Query("days") days?: string) {
        return this.docs.expiring(Math.min(Math.max(Number(days) || 90, 1), 730), req?.user?.id ? String(req.user.id) : null);
    }

    /* links */

    @Get("links")
    @RequirePerm("tickets.read")
    links(@Query("type") type: string, @Query("id", new ParseUUIDPipe()) id: string) {
        return this.docs.listLinks(type, id);
    }

    @Get("link-targets")
    @RequirePerm("tickets.read")
    linkTargets(@Query("type") type: string, @Query("q") q?: string) {
        return this.docs.linkTargets(type, q ?? "");
    }

    @Post("links")
    @RequirePerm("tickets.write")
    addLink(@Body() body: LinkDto, @Req() req: any) {
        return this.docs.addLink(body, userOf(req));
    }

    @Delete("links/:id")
    @RequirePerm("tickets.write")
    removeLink(@Param("id", new ParseUUIDPipe()) id: string) {
        return this.docs.removeLink(id);
    }
}
