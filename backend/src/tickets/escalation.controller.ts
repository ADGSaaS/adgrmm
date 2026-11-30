import { Body, Controller, Delete, Get, HttpCode, Param, Post, Put, Req } from "@nestjs/common";
import { RequirePerm } from "../auth/require-perm.decorator";
import { EscalationService } from "./escalation.service";

/**
 * Escalation with levels. Moving a ticket up needs tickets.escalate and moving it back down needs tickets.deescalate,
 * so which roles may do which is decided in the Roles screen. The setup is the service desk's settings.
 */
@Controller("/api")
export class EscalationController {
    constructor(private readonly escalation: EscalationService) { }

    /** Whether escalation is on and what the levels are called: what the ticket screens need to draw the badge and the button. */
    @Get("ticket-escalation")
    @RequirePerm("tickets.read")
    summary(@Req() req: any) {
        return this.escalation.summary(req);
    }

    @Get("ticket-escalation/settings")
    @RequirePerm("settings.read")
    settings(@Req() req: any) {
        return this.escalation.settings(req);
    }

    @Put("ticket-escalation/settings")
    @RequirePerm("settings.write")
    saveSettings(@Body() body: any, @Req() req: any) {
        return this.escalation.saveSettings(req, body ?? {});
    }

    /** One customer's own targets for some levels. */
    @Put("ticket-escalation/customers/:clientId")
    @RequirePerm("settings.write")
    saveCustomer(@Param("clientId") clientId: string, @Body() body: any, @Req() req: any) {
        return this.escalation.saveCustomer(req, clientId, body ?? {});
    }

    @Delete("ticket-escalation/customers/:clientId")
    @RequirePerm("settings.write")
    removeCustomer(@Param("clientId") clientId: string, @Req() req: any) {
        return this.escalation.saveCustomer(req, clientId, { levels: [] });
    }

    @Post("tickets/:id/escalate")
    @HttpCode(200)
    @RequirePerm("tickets.escalate")
    escalate(@Param("id") id: string, @Body() body: { reason?: string }, @Req() req: any) {
        return this.escalation.move(id, req, "up", body ?? {});
    }

    @Post("tickets/:id/deescalate")
    @HttpCode(200)
    @RequirePerm("tickets.deescalate")
    deescalate(@Param("id") id: string, @Body() body: { reason?: string }, @Req() req: any) {
        return this.escalation.move(id, req, "down", body ?? {});
    }

    @Get("tickets/:id/escalations")
    @RequirePerm("tickets.read")
    history(@Param("id") id: string, @Req() req: any) {
        return this.escalation.history(id, req);
    }
}
