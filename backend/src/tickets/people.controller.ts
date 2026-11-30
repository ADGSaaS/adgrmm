import { Body, Controller, Delete, Get, HttpCode, Param, Patch, Post, Query, Req } from "@nestjs/common";
import { RequirePerm } from "../auth/require-perm.decorator";
import { PeopleService } from "./people.service";

/** The People of one customer: its contact list and the requesters its tickets already have. */
@Controller("/api/customers/:client/people")
export class PeopleController {
    constructor(private readonly people: PeopleService) { }

    @Get()
    @RequirePerm("customers.read")
    list(@Param("client") client: string, @Query("q") q: string | undefined, @Req() req: any) {
        return this.people.list(client, q, req);
    }

    @Post()
    @HttpCode(201)
    @RequirePerm("customers.write")
    create(@Param("client") client: string, @Body() body: any, @Req() req: any) {
        return this.people.create(client, body ?? {}, req);
    }

    @Patch(":person")
    @RequirePerm("customers.write")
    update(@Param("client") client: string, @Param("person") person: string, @Body() body: any, @Req() req: any) {
        return this.people.update(client, person, body ?? {}, req);
    }

    @Delete(":person")
    @RequirePerm("customers.write")
    remove(@Param("client") client: string, @Param("person") person: string, @Req() req: any) {
        return this.people.remove(client, person, req);
    }
}
