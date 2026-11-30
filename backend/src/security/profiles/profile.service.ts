// backend/src/security/profiles/profile.service.ts
//
// Selectable security baseline profiles: which profile applies to a device (a customer's choice, else the global one, else the default
// "MSP hygiene"), asking a device to be read against a profile, keeping the result and its history, and importing custom profiles.
// "MSP hygiene" is never scanned here: it keeps its own scan (security.service.ts) and nothing about it changes.
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException } from "@nestjs/common";
import { Interval } from "@nestjs/schedule";
import { PrismaService } from "../../storage/prisma.service";
import { JobsService } from "../../jobs/jobs.service";
import { AuditService } from "../../audit/audit.service";
import { SecurityService, type SecurityDevice } from "../security.service";
import {
    buildProfileScript, evaluateProfile, parseProfileOutput, validateProfile, describeExpect, SEVERITY_WEIGHT,
    type CheckOutcome, type Profile,
} from "./profile.core";
import { CIS_L1_PROFILE } from "./profile.cis-l1";

export const DEFAULT_PROFILE_KEY = "msp-hygiene";
export const PROFILE_TOOL = "security.profile";
const JOB_TIMEOUT_SEC = 120;
const WAIT_MS = 25_000;
const POLL_MS = 700;
const PENDING_STALE_MS = 6 * 60_000;
const FINISHED = ["succeeded", "failed", "timeout"];

const DEFAULT_ENTRY = {
    key: DEFAULT_PROFILE_KEY,
    name: "MSP hygiene (default)",
    description: "The built-in ADG RMM baseline: antivirus, firewall, encryption, accounts, network and system hygiene for Windows and Linux. Scored on the device's Security tab as before.",
    version: 1,
    builtin: true,
    custom: false,
    default: true,
    checks: null as number | null,
    notice: null as string | null,
};

type Actor = { id: string; email?: string | null };
type ScanRow = {
    device_id: string; profile_key: string; profile_version: number; scanned_at: Date | null; attempted_at: Date; ok: boolean; score: number | null;
    grade: string | null; counts: any; results: any; message: string | null; pending_job_id: string | null; pending_at: Date | null;
};

const clip = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 3)}...` : s);

@Injectable()
export class SecurityProfileService {
    private readonly logger = new Logger(SecurityProfileService.name);
    private polling = false;

    constructor(
        private readonly prisma: PrismaService,
        private readonly jobs: JobsService,
        private readonly security: SecurityService,
        private readonly audit: AuditService,
    ) { }

    // ---- the profiles ---------------------------------------------------------------------------------------

    private async customRows(orgId: string): Promise<Array<{ key: string; name: string; definition: Profile }>> {
        return this.prisma.$queryRaw`SELECT key, name, definition FROM security_profiles WHERE organization_id = ${orgId}::uuid ORDER BY name`;
    }

    async list(orgId: string) {
        const custom = await this.customRows(orgId);
        return {
            items: [
                DEFAULT_ENTRY,
                { key: CIS_L1_PROFILE.key, name: CIS_L1_PROFILE.name, description: CIS_L1_PROFILE.description, version: CIS_L1_PROFILE.version, builtin: true, custom: false, default: false, checks: CIS_L1_PROFILE.checks.length, notice: CIS_L1_PROFILE.notice ?? null },
                ...custom.map((r) => ({
                    key: r.key, name: r.name, description: r.definition.description, version: r.definition.version, builtin: false, custom: true, default: false,
                    checks: r.definition.checks.length, notice: r.definition.notice ?? null,
                })),
            ],
        };
    }

    /** The definition of a profile with checks, or null for the default profile. Throws 404 for an unknown key. */
    async definition(orgId: string, key: string): Promise<Profile | null> {
        if (key === DEFAULT_PROFILE_KEY) return null;
        if (key === CIS_L1_PROFILE.key) return CIS_L1_PROFILE;
        const rows = await this.prisma.$queryRaw<Array<{ definition: Profile }>>`SELECT definition FROM security_profiles WHERE organization_id = ${orgId}::uuid AND key = ${key}`;
        if (!rows[0]) throw new NotFoundException("Unknown profile.");
        return rows[0].definition;
    }

    /** The checks of a profile for display (what each reads and expects), without the device-side parameters being executable. */
    async describe(orgId: string, key: string) {
        const p = await this.definition(orgId, key);
        if (!p) return { key: DEFAULT_PROFILE_KEY, name: DEFAULT_ENTRY.name, description: DEFAULT_ENTRY.description, version: 1, notice: null, checks: [] };
        return {
            key: p.key, name: p.name, description: p.description, version: p.version, notice: p.notice ?? null,
            checks: p.checks.map((c) => ({ ...c, expected: describeExpect(c.expect), weight: SEVERITY_WEIGHT[c.severity] })),
        };
    }

    async importProfile(orgId: string, actor: Actor, input: unknown, req: any) {
        const problems = validateProfile(input);
        if (problems.length) throw new BadRequestException({ statusCode: 400, message: "The profile is not valid.", problems });
        const p = input as Profile;
        if (p.key === DEFAULT_PROFILE_KEY || p.key === CIS_L1_PROFILE.key) throw new BadRequestException("That key belongs to a built-in profile. Use another key.");
        const existing = await this.prisma.$queryRaw<Array<{ definition: Profile }>>`SELECT definition FROM security_profiles WHERE organization_id = ${orgId}::uuid AND key = ${p.key}`;
        if (existing[0] && existing[0].definition.version >= p.version) {
            throw new ConflictException(`A profile with this key is already imported at version ${existing[0].definition.version}. Raise the version number to replace it; results stay comparable only within one version.`);
        }
        // Only the known fields are kept, so extra data in a file never reaches the database.
        const clean: Profile = {
            key: p.key, name: p.name.trim(), description: p.description, version: p.version, ...(typeof p.notice === "string" ? { notice: p.notice.slice(0, 1000) } : {}),
            checks: p.checks.map((c) => ({
                id: c.id, title: c.title, description: c.description, category: c.category, severity: c.severity, type: c.type, params: { ...c.params }, expect: c.expect,
                ...(c.absentIs ? { absentIs: c.absentIs } : {}), remediation: c.remediation,
            })),
        };
        buildProfileScript(clean.checks); // proves the script can be generated before anything is stored
        await this.prisma.$executeRaw`
            INSERT INTO security_profiles (organization_id, key, name, definition, created_by)
            VALUES (${orgId}::uuid, ${clean.key}, ${clean.name}, ${JSON.stringify(clean)}::jsonb, ${actor.id}::uuid)
            ON CONFLICT (organization_id, key) DO UPDATE SET name = EXCLUDED.name, definition = EXCLUDED.definition, created_by = EXCLUDED.created_by`;
        await this.audit.record({
            action: "security.profile.import", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email, req,
            targetType: "security_profile", targetId: clean.key, targetLabel: clean.name, details: { version: clean.version, checks: clean.checks.length },
        });
        return { key: clean.key, name: clean.name, version: clean.version, checks: clean.checks.length };
    }

    async deleteProfile(orgId: string, actor: Actor, key: string, req: any) {
        if (key === DEFAULT_PROFILE_KEY || key === CIS_L1_PROFILE.key) throw new BadRequestException("Built-in profiles cannot be removed.");
        const gone = await this.prisma.$executeRaw`DELETE FROM security_profiles WHERE organization_id = ${orgId}::uuid AND key = ${key}`;
        if (!gone) throw new NotFoundException("Unknown profile.");
        await this.prisma.$executeRaw`DELETE FROM security_profile_assignments WHERE organization_id = ${orgId}::uuid AND profile_key = ${key}`;
        await this.audit.record({
            action: "security.profile.delete", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email, req,
            targetType: "security_profile", targetId: key, targetLabel: key,
        });
        return { deleted: true };
    }

    // ---- which profile applies ------------------------------------------------------------------------------

    async assignments(orgId: string) {
        const rows = await this.prisma.$queryRaw<Array<{ scope: string; scope_id: string; profile_key: string }>>`
            SELECT scope, scope_id, profile_key FROM security_profile_assignments WHERE organization_id = ${orgId}::uuid`;
        const customers = await this.prisma.$queryRaw<Array<{ id: string; name: string }>>`SELECT id::text AS id, name FROM clients WHERE organization_id = ${orgId}::uuid ORDER BY name`;
        const byCustomer = new Map(rows.filter((r) => r.scope === "customer").map((r) => [r.scope_id, r.profile_key]));
        return {
            global: rows.find((r) => r.scope === "global")?.profile_key ?? DEFAULT_PROFILE_KEY,
            customers: customers.map((c) => ({ id: c.id, name: c.name, profile: byCustomer.get(c.id) ?? null })),
        };
    }

    /** Sets (or with a null profile, clears) the profile of the whole install or of one customer. */
    async assign(orgId: string, actor: Actor, scope: "global" | "customer", scopeId: string | null, profileKey: string | null, req: any) {
        if (scope === "customer") {
            const ok = scopeId && (await this.prisma.$queryRaw<Array<{ id: string }>>`SELECT id::text AS id FROM clients WHERE organization_id = ${orgId}::uuid AND id::text = ${scopeId}`)[0];
            if (!ok) throw new NotFoundException("Unknown customer.");
        }
        const sid = scope === "global" ? "" : String(scopeId);
        if (profileKey === null || (scope === "global" && profileKey === DEFAULT_PROFILE_KEY)) {
            await this.prisma.$executeRaw`DELETE FROM security_profile_assignments WHERE organization_id = ${orgId}::uuid AND scope = ${scope} AND scope_id = ${sid}`;
        } else {
            await this.definition(orgId, profileKey); // 404 for an unknown profile
            await this.prisma.$executeRaw`
                INSERT INTO security_profile_assignments (organization_id, scope, scope_id, profile_key, updated_by)
                VALUES (${orgId}::uuid, ${scope}, ${sid}, ${profileKey}, ${actor.id}::uuid)
                ON CONFLICT (organization_id, scope, scope_id) DO UPDATE SET profile_key = EXCLUDED.profile_key, updated_at = now(), updated_by = EXCLUDED.updated_by`;
        }
        await this.audit.record({
            action: "security.profile.assign", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email, req,
            targetType: scope === "customer" ? "customer" : "organization", targetId: scope === "customer" ? String(scopeId) : orgId,
            details: { scope, profile: profileKey ?? "(inherit)" },
        });
        return this.assignments(orgId);
    }

    /** The profile a device is judged against, and why. */
    async effective(orgId: string, d: SecurityDevice): Promise<{ key: string; source: "customer" | "global" | "default" }> {
        const rows = await this.prisma.$queryRaw<Array<{ scope: string; profile_key: string }>>`
            SELECT scope, profile_key FROM security_profile_assignments
            WHERE organization_id = ${orgId}::uuid AND ((scope = 'global' AND scope_id = '') OR (scope = 'customer' AND scope_id = ${d.clientId ?? ""}))`;
        const cust = rows.find((r) => r.scope === "customer");
        if (cust) return { key: cust.profile_key, source: "customer" };
        const glob = rows.find((r) => r.scope === "global");
        if (glob) return { key: glob.profile_key, source: "global" };
        return { key: DEFAULT_PROFILE_KEY, source: "default" };
    }

    // ---- scanning ----------------------------------------------------------------------------------------------

    private async row(deviceId: string, key: string): Promise<ScanRow | null> {
        const rows = await this.prisma.$queryRaw<ScanRow[]>`SELECT * FROM device_profile_scans WHERE device_id = ${deviceId}::uuid AND profile_key = ${key}`;
        return rows[0] ?? null;
    }

    /** Asks the device to be read against its profile, and waits a while for the answer. `pending` when the device is slow. */
    async scan(orgId: string, d: SecurityDevice) {
        const eff = await this.effective(orgId, d);
        if (eff.key === DEFAULT_PROFILE_KEY) throw new BadRequestException("This device uses the default baseline. Run the normal security scan instead.");
        if (!d.windows) throw new BadRequestException("Baseline profiles are available for Windows devices.");
        const r = this.security.refusal(d);
        if (r) throw r.status === 400 ? new BadRequestException(r.message) : new ConflictException(r.message);
        const profile = (await this.definition(orgId, eff.key))!;
        const existing = await this.row(d.id, profile.key);
        if (existing?.pending_job_id && (await this.refreshPending(existing, profile)) === "waiting") return { profile: profile.key, pending: true, jobId: existing.pending_job_id };
        const job = await this.jobs.createRunScriptJob({
            agentId: d.agentId!, language: "powershell", scriptText: buildProfileScript(profile.checks),
            env: { ADG_TOOL: PROFILE_TOOL, ADG_PROFILE: profile.key }, timeoutSec: JOB_TIMEOUT_SEC,
        });
        await this.prisma.$executeRaw`
            INSERT INTO device_profile_scans (device_id, profile_key, profile_version, attempted_at, pending_job_id, pending_at)
            VALUES (${d.id}::uuid, ${profile.key}, ${profile.version}, now(), ${job.id}::uuid, now())
            ON CONFLICT (device_id, profile_key) DO UPDATE SET attempted_at = now(), pending_job_id = EXCLUDED.pending_job_id, pending_at = now()`;
        const until = Date.now() + WAIT_MS;
        for (;;) {
            const row = await this.row(d.id, profile.key);
            if (!row?.pending_job_id) return { profile: profile.key, pending: false, jobId: job.id };
            const state = await this.refreshPending(row, profile);
            if (state !== "waiting") return { profile: profile.key, pending: false, jobId: job.id };
            if (Date.now() >= until) return { profile: profile.key, pending: true, jobId: job.id };
            await new Promise((res) => setTimeout(res, POLL_MS));
        }
    }

    async refreshPending(row: Pick<ScanRow, "device_id" | "profile_key" | "pending_job_id" | "pending_at">, known?: Profile): Promise<"waiting" | "kept" | "failed" | "none"> {
        const jobId = row.pending_job_id;
        if (!jobId) return "none";
        const job = await this.jobs.getJobWithResult(jobId).catch(() => null);
        const env = ((job?.parsed_payload as any)?.env ?? {}) as Record<string, string>;
        if (!job || env.ADG_TOOL !== PROFILE_TOOL) { await this.fail(row, jobId, "The scan job is gone."); return "failed"; }
        if (!FINISHED.includes(job.status)) {
            if (Date.now() - (row.pending_at?.getTime() ?? 0) > PENDING_STALE_MS) { await this.fail(row, jobId, "The device did not answer the scan in time."); return "failed"; }
            return "waiting";
        }
        if (job.status === "timeout") { await this.fail(row, jobId, "The device took too long to finish the scan."); return "failed"; }
        let profile = known;
        if (!profile) {
            const orgId = (await this.prisma.$queryRaw<Array<{ organization_id: string }>>`SELECT c.organization_id::text AS organization_id FROM devices d JOIN sites s ON s.id = d.site_id JOIN clients c ON c.id = s.client_id WHERE d.id = ${row.device_id}::uuid`)[0]?.organization_id;
            try { profile = orgId ? ((await this.definition(orgId, row.profile_key)) ?? undefined) : undefined; } catch { profile = undefined; }
        }
        if (!profile) { await this.fail(row, jobId, "The profile no longer exists."); return "failed"; }
        let ev;
        try {
            ev = evaluateProfile(profile, parseProfileOutput(job.stdout ?? "", job.stderr ?? ""));
        } catch (e: any) {
            await this.fail(row, jobId, String(e?.message ?? "The scan result could not be read."));
            return "failed";
        }
        const finished = (job as any).finished_at instanceof Date ? (job as any).finished_at : new Date();
        const kept = await this.prisma.$executeRaw`
            UPDATE device_profile_scans SET
                profile_version = ${profile.version}::int, scanned_at = ${finished}::timestamptz, attempted_at = ${finished}::timestamptz, ok = true,
                score = ${ev.score}::int, grade = ${ev.grade}::text, counts = ${JSON.stringify(ev.counts)}::jsonb, results = ${JSON.stringify(ev.results)}::jsonb,
                message = NULL, pending_job_id = NULL, pending_at = NULL
            WHERE device_id = ${row.device_id}::uuid AND profile_key = ${row.profile_key} AND pending_job_id = ${jobId}::uuid`;
        if (kept) {
            await this.prisma.$executeRaw`
                INSERT INTO device_profile_scan_history (device_id, profile_key, profile_version, scanned_at, score, grade, passed, failed, unknown, not_applicable)
                VALUES (${row.device_id}::uuid, ${row.profile_key}, ${profile.version}::int, ${finished}::timestamptz, ${ev.score}::int, ${ev.grade}::text,
                        ${ev.counts.pass}::int, ${ev.counts.fail}::int, ${ev.counts.unknown}::int, ${ev.counts.not_applicable}::int)`;
        }
        return kept ? "kept" : "none";
    }

    private async fail(row: Pick<ScanRow, "device_id" | "profile_key">, jobId: string, message: string) {
        await this.prisma.$executeRaw`
            UPDATE device_profile_scans SET attempted_at = now(), ok = false, message = ${clip(message, 500)}::text, pending_job_id = NULL, pending_at = NULL
            WHERE device_id = ${row.device_id}::uuid AND profile_key = ${row.profile_key} AND pending_job_id = ${jobId}::uuid`;
    }

    @Interval(20_000)
    async tick(): Promise<void> {
        if (process.env.SECURITY_SCANS_POLLER_ENABLED === "false" || this.polling) return;
        this.polling = true;
        try {
            const rows = await this.prisma.$queryRaw<Array<Pick<ScanRow, "device_id" | "profile_key" | "pending_job_id" | "pending_at">>>`
                SELECT device_id::text AS device_id, profile_key, pending_job_id::text AS pending_job_id, pending_at FROM device_profile_scans WHERE pending_job_id IS NOT NULL ORDER BY pending_at LIMIT 200`;
            for (const r of rows) {
                try { await this.refreshPending(r); } catch (e) { this.logger.warn(`Reading a profile scan back failed: ${(e as Error).message}`); }
            }
        } catch (e) {
            this.logger.error(`Profile scan poller failed: ${(e as Error).message}`);
        } finally {
            this.polling = false;
        }
    }

    // ---- what the device page shows ---------------------------------------------------------------------------

    async view(orgId: string, d: SecurityDevice) {
        const eff = await this.effective(orgId, d);
        const base = { profile: { key: eff.key, source: eff.source }, device: { id: d.id, name: d.name }, windows: d.windows, online: d.online };
        if (eff.key === DEFAULT_PROFILE_KEY) {
            return { ...base, profile: { ...base.profile, name: DEFAULT_ENTRY.name, version: 1, notice: null, default: true }, state: "default" as const, scan: null, history: [] };
        }
        const profile = (await this.definition(orgId, eff.key))!;
        const meta = { ...base.profile, name: profile.name, version: profile.version, notice: profile.notice ?? null, default: false, description: profile.description };
        if (!d.windows) return { ...base, profile: meta, state: "unsupported" as const, reason: "Baseline profiles are available for Windows devices.", scan: null, history: [] };
        let row = await this.row(d.id, profile.key);
        if (row?.pending_job_id) { await this.refreshPending(row, profile); row = await this.row(d.id, profile.key); }
        const history = (await this.prisma.$queryRaw<Array<{ profile_version: number; scanned_at: Date; score: number | null; grade: string | null; passed: number; failed: number }>>`
            SELECT profile_version, scanned_at, score, grade, passed, failed FROM device_profile_scan_history
            WHERE device_id = ${d.id}::uuid AND profile_key = ${profile.key} ORDER BY scanned_at DESC LIMIT 20`)
            .map((h) => ({ version: h.profile_version, at: h.scanned_at.toISOString(), score: h.score, grade: h.grade, passed: h.passed, failed: h.failed }));
        const pending = !!row?.pending_job_id;
        const status = { pending, message: row?.message ?? null, lastAttemptFailed: !!row && !row.ok && !!row.message, attemptedAt: row?.attempted_at?.toISOString() ?? null };
        if (!row?.scanned_at || !Array.isArray(row.results)) {
            const state = !d.agentId ? "no_agent" : !d.online ? "offline" : "not_scanned";
            return { ...base, profile: meta, state, ...status, scan: null, history };
        }
        const byId = new Map<string, CheckOutcome>((row.results as CheckOutcome[]).map((r) => [r.id, r]));
        const checks = profile.checks.map((c) => {
            const r = byId.get(c.id);
            return {
                id: c.id, title: c.title, category: c.category, severity: c.severity, description: c.description, remediation: c.remediation, expected: describeExpect(c.expect),
                result: r?.result ?? "unknown", actual: r?.actual ?? null, detail: r?.detail ?? "Not in the last scan.",
            };
        });
        const order: Record<string, number> = { fail: 0, unknown: 1, pass: 2, not_applicable: 3 };
        const rank: Record<string, number> = { critical: 0, high: 1, medium: 2, low: 3 };
        checks.sort((a, b) => order[a.result] - order[b.result] || rank[a.severity] - rank[b.severity]);
        return {
            ...base, profile: meta, state: "scanned" as const, ...status,
            scan: {
                scannedAt: row.scanned_at.toISOString(), scannedVersion: row.profile_version, outdated: row.profile_version !== profile.version,
                score: row.score, grade: row.grade, counts: row.counts, checks,
            },
            history,
        };
    }
}
