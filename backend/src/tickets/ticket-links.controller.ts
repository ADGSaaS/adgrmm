import { Body, Controller, Delete, Get, HttpCode, Param, Post, Query, Req, UseGuards, UsePipes, ValidationPipe } from "@nestjs/common";
import { RequirePerm } from "../auth/require-perm.decorator";
import { DeviceAccessGuard } from "../access/device-access.guard";
import { TicketDevicesService } from "./ticket-devices";
import { TicketContactsService } from "./ticket-contacts";
import { PeopleService } from "./people.service";

/** Devices on a ticket, a device's tickets, and a customer's contacts for the ticket form. */
@Controller("/api")
@UsePipes(new ValidationPipe({ whitelist: false, transform: false }))
export class TicketLinksController {
    constructor(private readonly devices: TicketDevicesService, private readonly contacts: TicketContactsService, private readonly people: PeopleService) { }

    @Get("tickets/:id/devices")
    @RequirePerm("tickets.read")
    listDevices(@Param("id") id: string, @Req() req: any) {
        return this.devices.list(id, req);
    }

    @Post("tickets/:id/devices")
    @HttpCode(201)
    @RequirePerm("tickets.write")
    addDevice(@Param("id") id: string, @Body() body: { deviceId?: string }, @Req() req: any) {
        return this.devices.add(id, body?.deviceId, req);
    }

    @Delete("tickets/:id/devices/:deviceId")
    @RequirePerm("tickets.write")
    removeDevice(@Param("id") id: string, @Param("deviceId") deviceId: string, @Req() req: any) {
        return this.devices.remove(id, deviceId, req);
    }

    /** The device page's tickets: open ones first, then the most recent. */
    @Get("devices/:id/tickets")
    @UseGuards(DeviceAccessGuard)
    @RequirePerm("tickets.read")
    deviceTickets(@Param("id") id: string, @Query("limit") limit: string | undefined, @Req() req: any) {
        return this.devices.forDevice(id, req, Number(limit) || 25);
    }

    /**
     * The customer's contacts for the ticket form. With known=1 the requesters its tickets already have are listed too
     * (id null: not on the contact list yet), so typing an email finds everyone who ever asked.
     */
    @Get("ticket-contacts")
    @RequirePerm("tickets.read")
    async searchContacts(@Query("clientId") clientId: string, @Query("q") q: string | undefined, @Query("known") known: string | undefined, @Req() req: any) {
        if (known !== "1") return this.contacts.search(String(clientId ?? ""), q, req);
        const r = await this.people.list(String(clientId ?? ""), q, req);
        return {
            items: r.items.slice(0, 50).map((p) => ({ id: p.id, clientId: r.clientId, name: p.name, jobTitle: p.jobTitle, email: p.email, phone: p.phone, mobile: p.mobile, role: p.role, isPrimary: p.isPrimary, source: p.source, ticketCount: p.ticketCount })),
        };
    }

    @Post("ticket-contacts")
    @RequirePerm("tickets.write")
    createContact(@Body() body: any, @Req() req: any) {
        return this.contacts.create(body ?? {}, req);
    }
}
