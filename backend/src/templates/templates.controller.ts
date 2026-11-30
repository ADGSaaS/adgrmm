import { BadRequestException, Body, Controller, Delete, Get, Param, Patch, Post, Put, Query, Req } from "@nestjs/common";
import type { Request } from "express";
import { RequirePerm } from "../auth/require-perm.decorator";
import { EmailTemplatesService, type FrameInput } from "./email-templates.service";
import { TicketMailService } from "./ticket-mail.service";
import { TicketTemplatesService } from "./ticket-templates.service";

const orgOf = (req: Request): string => {
    const u = (req as any)?.user;
    const org = u?.organizationId ?? u?.org ?? null;
    if (!org) throw new BadRequestException("No organization in the session.");
    return String(org);
};
const userOf = (req: Request): string | null => {
    const id = (req as any)?.user?.id;
    return id ? String(id) : null;
};

/** Ticket templates. Anyone who can read tickets can use them (the new-ticket form lists them); changing them needs the settings right. */
@Controller("api/ticket-templates")
export class TicketTemplatesController {
    constructor(private readonly templates: TicketTemplatesService) { }

    @Get()
    @RequirePerm("tickets.read")
    async list(@Req() req: Request) {
        return { items: await this.templates.list(orgOf(req)) };
    }

    @Post()
    @RequirePerm("settings.write")
    create(@Req() req: Request, @Body() body: any) {
        return this.templates.create(orgOf(req), body ?? {}, userOf(req));
    }

    @Patch(":id")
    @RequirePerm("settings.write")
    update(@Req() req: Request, @Param("id") id: string, @Body() body: any) {
        return this.templates.update(orgOf(req), id, body ?? {});
    }

    @Delete(":id")
    @RequirePerm("settings.write")
    remove(@Req() req: Request, @Param("id") id: string) {
        return this.templates.remove(orgOf(req), id);
    }
}

/** The wording of the system emails. */
@Controller("api/admin/email-templates")
export class EmailTemplatesController {
    constructor(private readonly emails: EmailTemplatesService) { }

    @Get()
    @RequirePerm("settings.read")
    async list(@Req() req: Request) {
        return { items: await this.emails.list(orgOf(req)) };
    }

    @Put(":key")
    @RequirePerm("settings.write")
    save(@Req() req: Request, @Param("key") key: string, @Body() body: { subject?: string; body?: string; format?: string; restoredFrom?: string }) {
        return this.emails.save(orgOf(req), key, body ?? {}, userOf(req));
    }

    /** Who changed the wording, when, and to what. */
    @Get(":key/history")
    @RequirePerm("settings.read")
    history(@Req() req: Request, @Param("key") key: string) {
        return this.emails.history(orgOf(req), key);
    }

    /** Back to the built-in wording. */
    @Delete(":key")
    @RequirePerm("settings.write")
    reset(@Req() req: Request, @Param("key") key: string) {
        return this.emails.reset(orgOf(req), key, userOf(req));
    }

    @Post(":key/preview")
    @RequirePerm("settings.read")
    preview(@Req() req: Request, @Param("key") key: string, @Body() body: { subject?: string; body?: string; format?: string }) {
        return this.emails.preview(key, body ?? {}, orgOf(req));
    }

    @Post(":key/test")
    @RequirePerm("settings.write")
    test(@Req() req: Request, @Param("key") key: string, @Body() body: { to?: string; subject?: string; body?: string; format?: string }) {
        return this.emails.test(orgOf(req), key, body ?? {});
    }
}

/** The frame every system email is wrapped in: logo, colour, header, signature and footer, set once. */
@Controller("api/admin/email-frame")
export class EmailFrameController {
    constructor(private readonly emails: EmailTemplatesService) { }

    @Get()
    @RequirePerm("settings.read")
    get(@Req() req: Request) {
        return this.emails.frameSettings(orgOf(req));
    }

    @Put()
    @RequirePerm("settings.write")
    save(@Req() req: Request, @Body() body: FrameInput) {
        return this.emails.saveFrame(orgOf(req), body ?? {}, userOf(req));
    }

    /** Back to Branding and the company profile for everything. */
    @Delete()
    @RequirePerm("settings.write")
    reset(@Req() req: Request) {
        return this.emails.resetFrame(orgOf(req));
    }

    @Post("preview")
    @RequirePerm("settings.read")
    preview(@Req() req: Request, @Body() body: FrameInput) {
        return this.emails.framePreview(orgOf(req), body ?? {});
    }
}

/** Which ticket emails are sent, to whom and with which template. */
@Controller("api/admin/ticket-emails")
export class TicketEmailsController {
    constructor(private readonly mail: TicketMailService) { }

    @Get()
    @RequirePerm("settings.read")
    matrix(@Req() req: Request, @Query("scope") scope?: string) {
        return this.mail.matrix(orgOf(req), scope || "all");
    }

    @Put(":event")
    @RequirePerm("settings.write")
    save(@Req() req: Request, @Param("event") event: string, @Body() body: Record<string, unknown>) {
        return this.mail.save(orgOf(req), event, body?.scope, body ?? {}, userOf(req));
    }

    /** Back to the default for this event (for a customer: to whatever applies to everyone). */
    @Delete(":event")
    @RequirePerm("settings.write")
    reset(@Req() req: Request, @Param("event") event: string, @Query("scope") scope?: string) {
        return this.mail.reset(orgOf(req), event, scope);
    }
}
