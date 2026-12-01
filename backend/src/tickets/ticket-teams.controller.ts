import { Body, Controller, Get, Post, Put, Query, Req } from "@nestjs/common";
import { RequirePerm } from "../auth/require-perm.decorator";
import { isCanonicalUuid } from "../common/agent-lookup.util";
import { BadRequestException } from "@nestjs/common";
import { TicketGroupsService } from "./ticket-groups.service";
import { TicketTagsService } from "./ticket-tags.service";

const orgOf = (req: any): string => {
    const u = req?.user ?? null;
    const org = u?.organizationId ?? u?.organization_id ?? u?.orgId ?? u?.org ?? null;
    if (!org || !isCanonicalUuid(String(org))) throw new BadRequestException("No organization in the session.");
    return String(org);
};

/**
 * User groups as assignment teams. The groups themselves are managed in Administration > Groups; this is what the ticket screens
 * need: the teams with what is waiting in each, how a team is told about a ticket, and a person's own "My tickets" choice.
 */
@Controller("/api")
export class TicketTeamsController {
    constructor(private readonly teams: TicketGroupsService) { }

    @Get("ticket-groups")
    @RequirePerm("tickets.read")
    list(@Req() req: any) {
        return this.teams.list(req);
    }

    @Get("ticket-prefs")
    @RequirePerm("tickets.read")
    prefs(@Req() req: any) {
        return this.teams.prefs(req);
    }

    /** A personal setting (like a saved view), so reading tickets is enough. */
    @Put("ticket-prefs")
    @RequirePerm("tickets.read")
    savePrefs(@Body() body: any, @Req() req: any) {
        return this.teams.savePrefs(req, body ?? {});
    }

    @Get("admin/ticket-group-settings")
    @RequirePerm("settings.read")
    settings(@Req() req: any) {
        return this.teams.settings(orgOf(req));
    }

    @Put("admin/ticket-group-settings")
    @RequirePerm("settings.write")
    saveSettings(@Body() body: any, @Req() req: any) {
        return this.teams.saveSettings(orgOf(req), req?.user?.id && isCanonicalUuid(String(req.user.id)) ? String(req.user.id) : null, body?.mode);
    }
}

/** The organization's ticket tags: the list for pickers and the filter, and administration (colour, rename, merge, delete). */
@Controller("/api/ticket-tags")
export class TicketTagsController {
    constructor(private readonly tags: TicketTagsService) { }

    @Get()
    @RequirePerm("tickets.read")
    list(@Query("q") q: string | undefined, @Query("limit") limit: string | undefined, @Req() req: any) {
        const n = Number(limit);
        return this.tags.list(req, typeof q === "string" ? q.slice(0, 60) : undefined, Number.isFinite(n) && n > 0 ? n : 500);
    }

    /** Adds a tag to the list or sets its colour. */
    @Post()
    @RequirePerm("settings.write")
    save(@Body() body: any, @Req() req: any) {
        return this.tags.save(req, body ?? {});
    }

    /** Renaming is merging one tag into a new name; merging takes several tags into one. */
    @Post("merge")
    @RequirePerm("settings.write")
    merge(@Body() body: any, @Req() req: any) {
        return this.tags.merge(req, body ?? {});
    }

    @Post("rename")
    @RequirePerm("settings.write")
    rename(@Body() body: any, @Req() req: any) {
        return this.tags.merge(req, { from: [body?.tag], to: body?.to });
    }

    @Post("delete")
    @RequirePerm("settings.write")
    remove(@Body() body: any, @Req() req: any) {
        return this.tags.remove(req, body ?? {});
    }
}
