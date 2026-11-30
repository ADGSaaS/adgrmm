import { BadRequestException, Body, Controller, Get, HttpCode, Post, Put, Req } from "@nestjs/common";
import type { Request } from "express";
import { RequirePerm } from "../auth/require-perm.decorator";
import { AgentNetworkInput, AgentNetworkService } from "./agent-network.service";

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
const obj = (b: unknown): Record<string, unknown> => (b && typeof b === "object" ? (b as Record<string, unknown>) : {});

/** Administration > Security > Agent network. Staff sign-in has its own list (Security Policies); this one is for agents only. */
@Controller("api/admin/agent-network")
export class AgentNetworkController {
    constructor(private readonly svc: AgentNetworkService) { }

    @Get()
    @RequirePerm("settings.read")
    get(@Req() req: Request) {
        return this.svc.view(orgOf(req), req);
    }

    @Put()
    @RequirePerm("settings.write")
    save(@Req() req: Request, @Body() body: AgentNetworkInput) {
        return this.svc.save(orgOf(req), actorOf(req), obj(body), req);
    }

    /** Which recently seen agents a list would lock out, without saving anything. */
    @Post("preview")
    @HttpCode(200)
    @RequirePerm("settings.read")
    preview(@Body() body: { allowlist?: string }) {
        return this.svc.preview(String(obj(body).allowlist ?? ""));
    }

    @Post("test")
    @HttpCode(200)
    @RequirePerm("settings.read")
    test(@Req() req: Request, @Body() body: { address?: string }) {
        return this.svc.test(orgOf(req), obj(body).address);
    }

    @Post("allow")
    @HttpCode(200)
    @RequirePerm("settings.write")
    allow(@Req() req: Request, @Body() body: { address?: string }) {
        return this.svc.addAddress(orgOf(req), actorOf(req), obj(body).address, req);
    }
}
