// backend/src/automation/script-test.controller.ts
//
// "Test on device" in the script editor, and the output window's data.
//
// A test run executes the editor's UNSAVED text for real, so it may only ever land on a device somebody flagged as a test device. That rule is
// checked here, on the server, from the database: the picker in the editor is a convenience, not the protection. The text goes the same way
// a saved script does (a job the server creates and signs for the agent; the agent runs nothing it was not signed for), so a browser cannot
// hand an agent anything: it can only ask this endpoint, which re-checks the right, the flag, the customer access and the limits.
import { Body, Controller, Get, HttpCode, HttpException, HttpStatus, NotFoundException, Param, ParseUUIDPipe, Post, Req, UsePipes, ValidationPipe, BadRequestException, ForbiddenException, UnprocessableEntityException } from "@nestjs/common";
import { Type } from "class-transformer";
import { ArrayMaxSize, ArrayMinSize, IsArray, IsBoolean, IsIn, IsInt, IsObject, IsOptional, IsString, IsUUID, Max, MaxLength, Min, ValidateNested } from "class-validator";
import { RequirePerm } from "../auth/require-perm.decorator";
import { AuditService } from "../audit/audit.service";
import { PrismaService } from "../storage/prisma.service";
import { ClientAccessService } from "../reports/client-access.service";
import { ScriptsService } from "./scripts.service";

/** A test run is for trying a script, not for doing a job: short, and few at a time. */
export const TEST_MAX_TIMEOUT_SEC = 600;
export const TEST_RUNS_PER_WINDOW = 10;
export const TEST_WINDOW_MINUTES = 10;
const ONLINE_WINDOW_MS = 5 * 60_000;
const OUTPUT_CAP = 5_000_000;

class DraftParameterDto {
    @IsString() @MaxLength(64) name!: string;
    @IsOptional() @IsString() @MaxLength(200) label?: string;
    @IsOptional() @IsBoolean() required?: boolean;
    @IsOptional() @IsString() @MaxLength(2000) defaultValue?: string;
}

class TestRunDto {
    @IsUUID("all") deviceId!: string;
    @IsOptional() @IsString() @MaxLength(200) name?: string;
    @IsIn(["powershell", "bash"]) language!: "powershell" | "bash";
    @IsOptional() @IsIn(["windows", "linux", "both", "all"]) platform?: "windows" | "linux" | "both" | "all";
    @IsString() script!: string;
    @IsOptional() @IsString() linuxScript?: string | null;
    @IsOptional() @IsString() macosScript?: string | null;
    @IsOptional() @IsInt() @Min(10) @Max(TEST_MAX_TIMEOUT_SEC) timeoutSec?: number;
    @IsOptional() @IsArray() @ValidateNested({ each: true }) @Type(() => DraftParameterDto) parameters?: DraftParameterDto[];
    /** The values to run with, by parameter name. */
    @IsOptional() @IsObject() values?: Record<string, string>;
}

/** The script as one device would be sent it. Nothing is run or saved. */
class PreviewDto {
    @IsUUID("all") deviceId!: string;
    @IsIn(["powershell", "bash"]) language!: "powershell" | "bash";
    @IsOptional() @IsIn(["windows", "linux", "both", "all"]) platform?: "windows" | "linux" | "both" | "all";
    @IsString() script!: string;
    @IsOptional() @IsString() linuxScript?: string | null;
    @IsOptional() @IsString() macosScript?: string | null;
}

class FlagDto {
    @IsArray() @ArrayMinSize(1) @ArrayMaxSize(500) @IsUUID("all", { each: true }) deviceIds!: string[];
    @IsBoolean() enabled!: boolean;
}

const userOf = (req: any): string | null => (req?.user?.id ? String(req.user.id) : null);

@UsePipes(new ValidationPipe({ whitelist: true, transform: true }))
@Controller("api/scripts")
export class ScriptTestController {
    constructor(
        private readonly prisma: PrismaService,
        private readonly access: ClientAccessService,
        private readonly scripts: ScriptsService,
        private readonly audit: AuditService,
    ) { }

    /** The variables a script can use ({{agent.*}} and the customer custom fields), for the editor's variables panel. */
    @Get("variables")
    @RequirePerm("automation.read")
    variables() {
        return this.scripts.variables();
    }

    /**
     * "Preview for a device": the script exactly as that device would be sent it, with variables filled in by the same function a real run uses
     * (or the stop message a real run would get for an unknown or unsafe value). Read-only: no job, no run, nothing saved. Viewing scripts is
     * the right it needs, and the device must be one the person may see.
     */
    @Post("preview")
    @HttpCode(200)
    @RequirePerm("automation.read")
    async preview(@Req() req: any, @Body() body: PreviewDto) {
        const scope = await this.access.scopeFor(userOf(req));
        if (!(await this.access.canSeeDevice(scope, body.deviceId))) throw new NotFoundException("Device not found");
        return this.scripts.previewForDevice({ name: "preview", language: body.language, platform: body.platform, script: body.script, linuxScript: body.linuxScript, macosScript: body.macosScript }, body.deviceId);
    }

    /** The devices a test run may target (flagged ones the person may see), and the limits a test run is held to. */
    @Get("test-devices")
    @RequirePerm("automation.read")
    async testDevices(@Req() req: any) {
        const scope = await this.access.scopeFor(userOf(req));
        const rows = await this.prisma.devices.findMany({
            where: { is_test_device: true, ...(scope ? this.access.deviceWhere(scope) : {}) },
            orderBy: { hostname: "asc" },
            take: 500,
            select: {
                id: true, hostname: true, alias: true, operating_system: true, last_seen_at: true,
                sites: { select: { name: true, clients: { select: { name: true } } } },
                agents: { select: { last_check_in_at: true, facts: true } },
            },
        });
        return {
            items: rows.map((d) => {
                const seen = d.agents?.last_check_in_at ?? d.last_seen_at;
                return {
                    id: d.id,
                    name: d.alias || d.hostname,
                    hostname: d.hostname,
                    customer: d.sites?.clients?.name ?? null,
                    site: d.sites?.name ?? null,
                    os: String((d.agents?.facts as any)?.os || d.operating_system || ""),
                    online: !!seen && Date.now() - new Date(seen).getTime() < ONLINE_WINDOW_MS,
                    hasAgent: !!d.agents,
                };
            }),
            limits: { maxTimeoutSec: TEST_MAX_TIMEOUT_SEC, runsPerWindow: TEST_RUNS_PER_WINDOW, windowMinutes: TEST_WINDOW_MINUTES },
        };
    }

    /** Flags devices as test devices, or takes the flag off. One call for one device or many; every device is checked and audited on its own. */
    @Post("test-devices")
    @RequirePerm("scripts.test.manage")
    async flag(@Req() req: any, @Body() body: FlagDto) {
        const scope = await this.access.scopeFor(userOf(req));
        const ids = [...new Set(body.deviceIds)];
        const found = await this.prisma.devices.findMany({
            where: { id: { in: ids }, ...(scope ? this.access.deviceWhere(scope) : {}) },
            select: { id: true, hostname: true, alias: true, is_test_device: true },
        });
        const changing = found.filter((d) => d.is_test_device !== body.enabled);
        if (changing.length) {
            await this.prisma.devices.updateMany({
                where: { id: { in: changing.map((d) => d.id) } },
                data: { is_test_device: body.enabled, test_device_set_at: body.enabled ? new Date() : null },
            });
        }
        for (const d of changing) {
            await this.audit.record({
                action: body.enabled ? "device.test_device.set" : "device.test_device.clear",
                category: "device",
                outcome: "success",
                actorUserId: userOf(req),
                actorEmail: req?.user?.email ?? null,
                targetType: "device",
                targetId: d.id,
                targetLabel: d.alias || d.hostname,
                req,
                details: { enabled: body.enabled },
            });
        }
        const foundIds = new Set(found.map((d) => d.id));
        return { enabled: body.enabled, updated: changing.length, unchanged: found.length - changing.length, notFound: ids.filter((i) => !foundIds.has(i)) };
    }

    /** Runs the editor's unsaved script once on one test device. Nothing is saved as a script; the run is kept in history, labelled "test run". */
    @Post("test-run")
    @RequirePerm("scripts.test")
    async testRun(@Req() req: any, @Body() body: TestRunDto) {
        const userId = userOf(req);

        // the limit counts what was really started, so it holds across restarts and across servers
        const recent = (await this.prisma.$queryRaw<Array<{ n: number }>>`
            SELECT count(*)::int AS n FROM public.script_runs
             WHERE kind = 'test' AND triggered_by = ${userId}::uuid AND created_at > now() - make_interval(mins => ${TEST_WINDOW_MINUTES}::int)`)[0]?.n ?? 0;
        if (recent >= TEST_RUNS_PER_WINDOW) {
            throw new HttpException(`You can start ${TEST_RUNS_PER_WINDOW} test runs every ${TEST_WINDOW_MINUTES} minutes. Try again in a few minutes.`, HttpStatus.TOO_MANY_REQUESTS);
        }

        // the target: it must exist, be one the person may see, and be flagged. This read is the enforcement.
        const scope = await this.access.scopeFor(userId);
        if (!(await this.access.canSeeDevice(scope, body.deviceId))) throw new NotFoundException("Device not found");
        const device = await this.prisma.devices.findUnique({ where: { id: body.deviceId }, select: { id: true, hostname: true, alias: true, is_test_device: true } });
        if (!device) throw new NotFoundException("Device not found");
        if (!device.is_test_device) {
            throw new ForbiddenException("That device is not flagged as a test device, so an unsaved script cannot run on it. Flag it first (Devices, Flag as test device), or save the script and run it normally.");
        }

        const timeoutSec = Math.min(Math.max(body.timeoutSec ?? 120, 10), TEST_MAX_TIMEOUT_SEC);
        const draft = { name: body.name?.trim() || "unsaved script", language: body.language, platform: body.platform, script: body.script, linuxScript: body.linuxScript, macosScript: body.macosScript, parameters: body.parameters ?? [] };
        const out = await this.scripts.runDraft(draft, device.id, body.values ?? {}, userId, timeoutSec);
        const started = out.started[0];
        if (!started) throw new UnprocessableEntityException(out.skipped[0]?.reason ?? "The script could not be started on that device.");

        await this.audit.record({
            action: "script.test_run",
            category: "script",
            outcome: "success",
            actorUserId: userId,
            actorEmail: req?.user?.email ?? null,
            targetType: "device",
            targetId: device.id,
            targetLabel: device.alias || device.hostname,
            req,
            details: { draftHash: started.draftHash, timeoutSec, language: body.language, platform: body.platform ?? null, bytes: new TextEncoder().encode(body.script).length, runId: started.runId },
        });
        return { runId: started.runId, jobId: started.jobId, deviceId: device.id, device: device.alias || device.hostname, draftHash: started.draftHash, timeoutSec };
    }

    /** One run's whole output, for the output window. Polled while the run is still going. */
    @Get("runs/:runId/output")
    @RequirePerm("automation.read")
    async output(@Req() req: any, @Param("runId", new ParseUUIDPipe()) runId: string) {
        const r = await this.prisma.script_runs.findUnique({
            where: { id: runId },
            include: {
                devices: { select: { id: true, hostname: true, alias: true } },
                jobs: { select: { status: true, started_at: true, finished_at: true, job_results: { select: { exit_code: true, stdout: true, stderr: true } } } },
            },
        });
        if (!r) throw new NotFoundException("Run not found");
        const scope = await this.access.scopeFor(userOf(req));
        if (!(await this.access.canSeeDevice(scope, r.device_id))) throw new NotFoundException("Run not found");
        const cut = (t: string | null | undefined) => (t ?? "").slice(0, OUTPUT_CAP);
        const status = r.jobs.status;
        return {
            id: r.id,
            title: r.script_name,
            kind: r.kind === "test" ? "test" : r.api_key_id ? "api" : r.schedule_id ? "scheduled" : "manual",
            draftHash: r.draft_hash ?? null,
            device: { id: r.devices.id, name: r.devices.alias || r.devices.hostname },
            status,
            running: !["succeeded", "failed", "timeout", "canceled"].includes(status),
            exitCode: r.jobs.job_results?.exit_code ?? null,
            stdout: cut(r.jobs.job_results?.stdout),
            stderr: cut(r.jobs.job_results?.stderr),
            createdAt: r.created_at,
            finishedAt: r.jobs.finished_at,
        };
    }
}
