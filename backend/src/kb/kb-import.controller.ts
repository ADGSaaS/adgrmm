import { BadRequestException, Body, Controller, Delete, Get, HttpCode, Param, ParseIntPipe, Post, Put, Req } from "@nestjs/common";
import { RequirePerm } from "../auth/require-perm.decorator";
import { SaveBookstackConnectionDto, StartBookstackImportDto, TestBookstackConnectionDto } from "./kb-import.dto";
import { KbImportService } from "./kb-import.service";

function who(req: any): { orgId: string; userId: string | null } {
    const u = req?.user ?? {};
    const org = u.organizationId ?? u.org ?? null;
    if (!org) throw new BadRequestException("Sign in first.");
    return { orgId: String(org), userId: u.id ? String(u.id) : null };
}

/**
 * Importing from BookStack into the knowledge base. It reads another system with an API token and brings in many articles, so
 * it has its own permission (kb.import) rather than riding on kb.write.
 */
@Controller("api/kb/import/bookstack")
export class KbImportController {
    constructor(private readonly svc: KbImportService) { }

    @Get("connection")
    @RequirePerm("kb.import")
    connection(@Req() req: any) {
        return this.svc.getConnection(who(req).orgId);
    }

    @Put("connection")
    @RequirePerm("kb.import")
    saveConnection(@Req() req: any, @Body() b: SaveBookstackConnectionDto) {
        const w = who(req);
        return this.svc.saveConnection(w.orgId, w.userId, b);
    }

    @Delete("connection")
    @RequirePerm("kb.import")
    deleteConnection(@Req() req: any) {
        return this.svc.deleteConnection(who(req).orgId);
    }

    @Post("connection/test")
    @HttpCode(200)
    @RequirePerm("kb.import")
    test(@Req() req: any, @Body() b: TestBookstackConnectionDto) {
        return this.svc.testConnection(who(req).orgId, b ?? {});
    }

    @Get("browse")
    @RequirePerm("kb.import")
    browse(@Req() req: any) {
        return this.svc.browse(who(req).orgId);
    }

    @Get("books/:bookId/contents")
    @RequirePerm("kb.import")
    contents(@Req() req: any, @Param("bookId", ParseIntPipe) bookId: number) {
        return this.svc.bookContents(who(req).orgId, bookId);
    }

    @Get("jobs")
    @RequirePerm("kb.import")
    async jobs(@Req() req: any) {
        return { items: await this.svc.list(who(req).orgId) };
    }

    @Get("jobs/:id")
    @RequirePerm("kb.import")
    job(@Req() req: any, @Param("id") id: string) {
        return this.svc.get(who(req).orgId, id);
    }

    @Post("jobs")
    @HttpCode(202)
    @RequirePerm("kb.import")
    start(@Req() req: any, @Body() b: StartBookstackImportDto) {
        const w = who(req);
        return this.svc.start(w.orgId, w.userId, b);
    }

    @Post("jobs/:id/cancel")
    @HttpCode(200)
    @RequirePerm("kb.import")
    cancel(@Req() req: any, @Param("id") id: string) {
        return this.svc.cancel(who(req).orgId, id);
    }

    @Post("jobs/:id/undo")
    @HttpCode(200)
    @RequirePerm("kb.import")
    undo(@Req() req: any, @Param("id") id: string) {
        const w = who(req);
        return this.svc.undo(w.orgId, w.userId, id);
    }
}
