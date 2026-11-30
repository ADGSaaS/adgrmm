import { Body, Controller, Delete, Get, Param, Patch, Post, Req } from "@nestjs/common";
import { RequirePerm } from "../auth/require-perm.decorator";
import { TicketViewsService } from "./ticket-views.service";

/** Saved views of the Tickets list. A view is only settings, so anyone who can open the tickets can keep views. */
@Controller("/api/ticket-views")
export class TicketViewsController {
    constructor(private readonly views: TicketViewsService) { }

    @Get()
    @RequirePerm("tickets.read")
    list(@Req() req: any) {
        return this.views.list(req);
    }

    @Post()
    @RequirePerm("tickets.read")
    create(@Body() body: any, @Req() req: any) {
        return this.views.create(req, body ?? {});
    }

    @Patch(":id")
    @RequirePerm("tickets.read")
    update(@Param("id") id: string, @Body() body: any, @Req() req: any) {
        return this.views.update(req, id, body ?? {});
    }

    @Delete(":id")
    @RequirePerm("tickets.read")
    remove(@Param("id") id: string, @Req() req: any) {
        return this.views.remove(req, id);
    }
}
