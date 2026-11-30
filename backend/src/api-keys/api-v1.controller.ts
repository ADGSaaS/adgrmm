// backend/src/api-keys/api-v1.controller.ts
//
// The public, versioned API for callers outside the console. Authenticated by API key only (see api-v1.http.ts); marked @Public() so the
// console's cookie guards step aside and ApiKeyGuard is the only door.
import { Body, Controller, Get, Headers, HttpCode, Param, Post, Query, Req, Res, UseFilters, UseGuards, UseInterceptors, UsePipes, ValidationPipe } from "@nestjs/common";
import { ApiBearerAuth, ApiHeader, ApiOperation, ApiResponse, ApiSecurity, ApiTags } from "@nestjs/swagger";
import { Type } from "class-transformer";
import { IsBoolean, IsInt, IsObject, IsOptional, IsString, IsUUID, Matches, Max, MaxLength, Min } from "class-validator";
import { createHash } from "node:crypto";
import { Public } from "../auth/public.decorator";
import { isCanonicalUuid } from "../common/agent-lookup.util";
import { PrismaService } from "../storage/prisma.service";
import { OrganizationContextService } from "../storage/organization-context.service";
import { ScriptsService } from "../automation/scripts.service";
import { ApiKeysService, type ApiPrincipal } from "./api-keys.service";
import { API_SCOPES, type ApiScope } from "./api-key.util";
import { ApiError, ApiKeyGuard, ApiV1AuditInterceptor, ApiV1ExceptionFilter, describe } from "./api-v1.http";

const OUTPUT_CAP = 200_000;
const MAX_PARAMETER_BYTES = 8_192;
const DEFAULT_WAIT_SECONDS = 30;
const MAX_WAIT_SECONDS = 60;
const FINISHED = new Set(["succeeded", "failed", "timeout", "canceled"]);
const ONLINE_WINDOW_MS = 5 * 60_000;

class RunBody {
    /** The device to run on (its id in the console). Give this or agentId. */
    @IsOptional() @IsUUID("all") deviceId?: string;
    /** The agent's id or agent uuid, as an alternative to deviceId. */
    @IsOptional() @IsString() @MaxLength(64) agentId?: string;
    /** Values for the script's declared parameters. They reach the script as environment variables (ADG_<NAME>), never as code. */
    @IsOptional() @IsObject() parameters?: Record<string, string | number | boolean>;
    /** Time limit for the script on the device, in seconds (10 to 3600). Defaults to the script's own. */
    @IsOptional() @Type(() => Number) @IsInt() @Min(10) @Max(3600) timeoutSeconds?: number;
    /** Wait for the result instead of returning at once. The wait is capped (see waitSeconds). */
    @IsOptional() @IsBoolean() wait?: boolean;
    /** With wait: how long to wait, 1 to 60 seconds (default 30). If the run is not finished by then you get 202 and can poll the run. */
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(MAX_WAIT_SECONDS) waitSeconds?: number;
}

class PageQuery {
    @IsOptional() @Type(() => Number) @IsInt() @Min(1) @Max(200) limit?: number;
    @IsOptional() @IsUUID("all") cursor?: string;
    @IsOptional() @IsString() @MaxLength(100) q?: string;
}

class DeviceQuery extends PageQuery {
    @IsOptional() @IsUUID("all") customerId?: string;
    @IsOptional() @Matches(/^(true|false)$/) online?: string;
}

const principalOf = (req: any): ApiPrincipal => req.apiKey as ApiPrincipal;

const statusOf = (raw: string | null | undefined): "queued" | "running" | "succeeded" | "failed" | "timeout" | "canceled" => {
    const s = String(raw ?? "");
    if (s === "succeeded" || s === "failed" || s === "timeout" || s === "canceled") return s;
    if (s === "queued" || s === "dispatched") return "queued";
    return "running";
};

const capped = (text: string | null | undefined) => {
    const t = text ?? "";
    return t.length > OUTPUT_CAP ? { text: t.slice(0, OUTPUT_CAP), truncated: true } : { text: t, truncated: false };
};

@ApiTags("api-v1")
@ApiBearerAuth("apikey")
@ApiSecurity("x-api-key")
@Public()
@UseGuards(ApiKeyGuard)
@UseFilters(ApiV1ExceptionFilter)
@UseInterceptors(ApiV1AuditInterceptor)
@UsePipes(new ValidationPipe({ whitelist: true, transform: true, forbidNonWhitelisted: true }))
@Controller("api/v1")
export class ApiV1Controller {
    constructor(
        private readonly prisma: PrismaService,
        private readonly orgs: OrganizationContextService,
        private readonly keys: ApiKeysService,
        private readonly scripts: ScriptsService,
    ) { }

    private need(p: ApiPrincipal, scope: ApiScope) {
        if (!this.keys.can(p, scope)) {
            const held = p.scopes.includes(scope);
            throw new ApiError(403, "insufficient_scope", held ? `The owner of this key no longer holds the right behind the scope ${scope}.` : `This key does not have the scope ${scope}.`, { required: scope, requiredPermission: API_SCOPES[scope].permission });
        }
    }

    /* -------------------------------- scripts -------------------------------- */

    @Get("scripts")
    @ApiOperation({ summary: "List saved scripts (id, name, platform, parameters; never the script text)", description: "Scope: scripts:read. Paginated: pass the cursor from the last page." })
    async listScripts(@Req() req: any, @Query() q: PageQuery) {
        const p = principalOf(req);
        this.need(p, "scripts:read");
        describe(req, { action: "api.v1.scripts.list", details: { count: undefined } });
        const limit = q.limit ?? 50;
        const organizationId = await this.orgs.getDefaultOrganizationId();
        const rows = await this.prisma.automations.findMany({
            where: {
                organization_id: organizationId,
                type: "script",
                ...(p.scriptIds ? { id: { in: p.scriptIds } } : {}),
                ...(q.q ? { name: { contains: q.q, mode: "insensitive" as const } } : {}),
            },
            orderBy: { id: "asc" },
            take: limit + 1,
            ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
            select: { id: true, name: true, description: true, configuration: true, updated_at: true },
        });
        const page = rows.slice(0, limit);
        return {
            data: page.map((r) => {
                const c = (r.configuration ?? {}) as any;
                const platform = c.platform === "both" || c.platform === "all" || c.platform === "windows" || c.platform === "linux" ? c.platform : c.language === "bash" ? "linux" : "windows";
                return {
                    id: r.id,
                    name: r.name,
                    description: r.description,
                    platform,
                    language: c.language === "bash" ? "bash" : "powershell",
                    category: typeof c.category === "string" ? c.category : null,
                    timeoutSeconds: Number(c.timeoutSec) || 300,
                    parameters: (Array.isArray(c.parameters) ? c.parameters : []).map((x: any) => ({ name: String(x.name), label: x.label ?? null, required: x.required === true, defaultValue: x.defaultValue ?? null })),
                    updatedAt: r.updated_at,
                };
            }),
            page: { limit, hasMore: rows.length > limit, nextCursor: rows.length > limit ? page[page.length - 1].id : null },
        };
    }

    @Post("scripts/:scriptId/run")
    @HttpCode(202)
    @ApiOperation({
        summary: "Run a saved script on one device",
        description: "Scope: scripts:run. Returns 202 with a run id to poll at GET /api/v1/runs/{runId}, or 200 with the finished result when `wait` is true and the run ends within the wait. Send an Idempotency-Key header to make retries safe.",
    })
    @ApiHeader({ name: "Idempotency-Key", required: false, description: "Up to 128 characters. The same key with the same body returns the same run; the same key with a different body is a 409." })
    @ApiResponse({ status: 202, description: "Accepted: the run is queued or running." })
    @ApiResponse({ status: 200, description: "Finished within the wait (wait: true)." })
    async runScript(
        @Req() req: any,
        @Res() res: any,
        @Param("scriptId") scriptId: string,
        @Body() body: RunBody,
        @Headers("idempotency-key") idemRaw?: string,
    ) {
        const p = principalOf(req);
        this.need(p, "scripts:run");
        if (!isCanonicalUuid(scriptId)) throw new ApiError(404, "script_not_found", "No such script.");
        describe(req, { action: "api.v1.script.run", targetType: "script", targetId: scriptId });

        if (p.scriptIds && !p.scriptIds.includes(scriptId)) throw new ApiError(403, "script_not_allowed", "This key may not run that script.");
        if (!!body.deviceId === !!body.agentId) throw new ApiError(400, "invalid_request", "Give exactly one of deviceId or agentId.");

        const organizationId = await this.orgs.getDefaultOrganizationId();
        const script = await this.prisma.automations.findFirst({ where: { id: scriptId, organization_id: organizationId, type: "script" }, select: { id: true, name: true, configuration: true } });
        if (!script) throw new ApiError(404, "script_not_found", "No such script.");

        const device = await this.resolveDevice(p, body);
        describe(req, { targetLabel: script.name, details: { deviceId: device.id, device: device.hostname, wait: body.wait === true } });

        // parameters: declared names only, plain values only
        const declared = new Set((((script.configuration ?? {}) as any).parameters ?? []).map((x: any) => String(x.name)));
        const supplied: Record<string, string> = {};
        for (const [name, value] of Object.entries(body.parameters ?? {})) {
            if (!declared.has(name)) throw new ApiError(400, "unknown_parameter", `The script has no parameter named "${name}".`, { declared: [...declared] });
            if (!["string", "number", "boolean"].includes(typeof value)) throw new ApiError(400, "invalid_parameter", `Parameter "${name}" must be a string, number or true/false.`);
            const text = String(value);
            if (new TextEncoder().encode(text).length > MAX_PARAMETER_BYTES || text.includes("\u0000")) throw new ApiError(400, "invalid_parameter", `Parameter "${name}" is too long or holds a NUL character.`);
            supplied[name] = text;
        }

        // idempotency: claim the key first, so two calls at once cannot both run
        const idem = this.idempotencyKey(idemRaw);
        let claimed = false;
        if (idem) {
            const requestHash = createHash("sha256").update(JSON.stringify({ scriptId, deviceId: device.id, parameters: Object.fromEntries(Object.entries(supplied).sort()), timeoutSeconds: body.timeoutSeconds ?? null })).digest("hex");
            await this.prisma.$executeRaw`DELETE FROM public.api_idempotency WHERE created_at < now() - interval '24 hours'`;
            const got = await this.prisma.$executeRaw`INSERT INTO public.api_idempotency (api_key_id, idem_key, request_hash) VALUES (${p.keyRowId}::uuid, ${idem}, ${requestHash}) ON CONFLICT DO NOTHING`;
            if (got === 0) {
                const prev = (await this.prisma.$queryRaw<Array<{ request_hash: string; run_ids: string[] }>>`SELECT request_hash, run_ids FROM public.api_idempotency WHERE api_key_id = ${p.keyRowId}::uuid AND idem_key = ${idem}`)[0];
                if (!prev) throw new ApiError(409, "request_in_progress", "A call with this Idempotency-Key is still being handled. Try again.");
                if (prev.request_hash !== requestHash) throw new ApiError(409, "idempotency_key_reused", "That Idempotency-Key was used with a different request.");
                if (!prev.run_ids?.length) throw new ApiError(409, "request_in_progress", "A call with this Idempotency-Key is still being handled. Try again.");
                res.setHeader("Idempotent-Replay", "true");
                describe(req, { details: { replay: true, runId: prev.run_ids[0] } });
                const again = await this.runView(prev.run_ids[0], p);
                res.status(body.wait && FINISHED.has(again.status) ? 200 : 202).json(again);
                return;
            }
            claimed = true;
        }

        let runId: string;
        try {
            const out = await this.scripts.runForApi(scriptId, [device.id], supplied, p.userId, p.keyRowId, body.timeoutSeconds);
            if (!out.started.length) {
                const reason = out.skipped[0]?.reason ?? "The script could not be started on that device.";
                throw new ApiError(422, "device_cannot_run_script", reason);
            }
            runId = out.started[0].runId;
        } catch (e) {
            // a call that did not run must not keep the key: the caller fixes the problem and retries with it
            if (claimed) await this.prisma.$executeRaw`DELETE FROM public.api_idempotency WHERE api_key_id = ${p.keyRowId}::uuid AND idem_key = ${idem}`.catch(() => { });
            throw e;
        }
        if (claimed) await this.prisma.$executeRaw`UPDATE public.api_idempotency SET run_ids = ARRAY[${runId}]::uuid[] WHERE api_key_id = ${p.keyRowId}::uuid AND idem_key = ${idem}`;
        describe(req, { details: { runId } });

        if (body.wait) {
            const deadline = Date.now() + Math.min(body.waitSeconds ?? DEFAULT_WAIT_SECONDS, MAX_WAIT_SECONDS) * 1000;
            for (;;) {
                const view = await this.runView(runId, p);
                if (FINISHED.has(view.status)) { res.status(200).json(view); return; }
                if (Date.now() >= deadline) { res.status(202).json(view); return; }
                await new Promise((r) => setTimeout(r, 1000));
            }
        }
        res.status(202).json(await this.runView(runId, p));
    }

    private idempotencyKey(raw: string | undefined): string | null {
        if (raw === undefined) return null;
        const key = String(raw).trim();
        if (!key) return null;
        if (key.length > 128 || !/^[A-Za-z0-9._:-]+$/.test(key)) throw new ApiError(400, "invalid_request", "Idempotency-Key may hold up to 128 letters, digits and . _ : - only.");
        return key;
    }

    /** The device a call names, or 404 when this key (or its owner) may not see it: a device outside the key's reach does not exist for it. */
    private async resolveDevice(p: ApiPrincipal, body: RunBody): Promise<{ id: string; hostname: string }> {
        let deviceId = body.deviceId ?? null;
        if (!deviceId && body.agentId) {
            const agent = await this.prisma.agents.findFirst({ where: isCanonicalUuid(body.agentId) ? { OR: [{ id: body.agentId }, { agent_uuid: body.agentId }] } : { agent_uuid: body.agentId }, select: { device_id: true } });
            deviceId = agent?.device_id ?? null;
        }
        const device = deviceId ? await this.prisma.devices.findFirst({ where: { id: deviceId, ...this.keys.deviceWhere(p) }, select: { id: true, hostname: true } }) : null;
        if (!device) throw new ApiError(404, "device_not_found", "No such device, or this key may not use it.");
        return device;
    }

    /* --------------------------------- runs --------------------------------- */

    private async runView(runId: string, p: ApiPrincipal) {
        const r = await this.prisma.script_runs.findUnique({
            where: { id: runId },
            include: { jobs: { select: { status: true, started_at: true, finished_at: true, job_results: { select: { exit_code: true, stdout: true, stderr: true } } } } },
        });
        if (!r) throw new ApiError(404, "run_not_found", "No such run.");
        // a run on a device or script outside this key's reach does not exist for it
        if (p.scriptIds && (!r.automation_id || !p.scriptIds.includes(r.automation_id))) throw new ApiError(404, "run_not_found", "No such run.");
        const visible = await this.prisma.devices.findFirst({ where: { id: r.device_id, ...this.keys.deviceWhere(p) }, select: { id: true } });
        if (!visible) throw new ApiError(404, "run_not_found", "No such run.");
        const out = capped(r.jobs.job_results?.stdout);
        const err = capped(r.jobs.job_results?.stderr);
        return {
            id: r.id,
            status: statusOf(r.jobs.status),
            scriptId: r.automation_id,
            deviceId: r.device_id,
            exitCode: r.jobs.job_results?.exit_code ?? null,
            stdout: out.text,
            stderr: err.text,
            truncated: out.truncated || err.truncated,
            createdAt: r.created_at,
            startedAt: r.jobs.started_at,
            finishedAt: r.jobs.finished_at,
        };
    }

    @Get("runs/:runId")
    @ApiOperation({ summary: "Read a run: status, exit code and output", description: "Scope: runs:read. status is queued, running, succeeded, failed, timeout or canceled. Output appears when the run ends." })
    async getRun(@Req() req: any, @Param("runId") runId: string) {
        const p = principalOf(req);
        this.need(p, "runs:read");
        describe(req, { action: "api.v1.run.read", targetType: "script_run", targetId: runId });
        if (!isCanonicalUuid(runId)) throw new ApiError(404, "run_not_found", "No such run.");
        return this.runView(runId, p);
    }

    /* -------------------------------- devices -------------------------------- */

    @Get("devices")
    @ApiOperation({ summary: "List devices (id, hostname, customer, site, online)", description: "Scope: devices:read. Only the devices this key may use. `online` means the agent checked in within five minutes." })
    async listDevices(@Req() req: any, @Query() q: DeviceQuery) {
        const p = principalOf(req);
        this.need(p, "devices:read");
        describe(req, { action: "api.v1.devices.list" });
        const limit = q.limit ?? 50;
        const cutoff = new Date(Date.now() - ONLINE_WINDOW_MS);
        const onlineWhere = { OR: [{ agents: { is: { last_check_in_at: { gt: cutoff } } } }, { agents: { is: null }, last_seen_at: { gt: cutoff } }] };
        const rows = await this.prisma.devices.findMany({
            where: {
                AND: [
                    this.keys.deviceWhere(p),
                    ...(q.customerId ? [{ sites: { client_id: q.customerId } }] : []),
                    ...(q.q ? [{ OR: [{ hostname: { contains: q.q, mode: "insensitive" as const } }, { alias: { contains: q.q, mode: "insensitive" as const } }] }] : []),
                    ...(q.online === "true" ? [onlineWhere] : q.online === "false" ? [{ NOT: onlineWhere }] : []),
                ],
            },
            orderBy: { id: "asc" },
            take: limit + 1,
            ...(q.cursor ? { cursor: { id: q.cursor }, skip: 1 } : {}),
            select: {
                id: true, hostname: true, alias: true, operating_system: true, last_seen_at: true,
                sites: { select: { id: true, name: true, clients: { select: { id: true, name: true } } } },
                agents: { select: { id: true, agent_uuid: true, last_check_in_at: true, version: true } },
            },
        });
        const page = rows.slice(0, limit);
        return {
            data: page.map((d) => {
                const seen = d.agents?.last_check_in_at ?? d.last_seen_at;
                return {
                    id: d.id,
                    hostname: d.hostname,
                    name: d.alias || d.hostname,
                    customer: d.sites?.clients ? { id: d.sites.clients.id, name: d.sites.clients.name } : null,
                    site: d.sites ? { id: d.sites.id, name: d.sites.name } : null,
                    online: !!seen && Date.now() - new Date(seen).getTime() < ONLINE_WINDOW_MS,
                    lastSeenAt: seen ?? null,
                    os: d.operating_system,
                    agentId: d.agents?.id ?? null,
                };
            }),
            page: { limit, hasMore: rows.length > limit, nextCursor: rows.length > limit ? page[page.length - 1].id : null },
        };
    }
}
