// backend/src/updates/updates.service.ts
//
// Update checker and one-click upgrade (Administration > Updates).
//   * Looks for a newer STABLE release on the same source the installer upgrades from, at startup and every 12 to 24 hours,
//     or when asked, and keeps the answer in the database.
//   * Starts an upgrade by writing ONE small request file for the root helper on the host (install/updater/). The server itself
//     never runs the installer and never writes anything else the helper reads.
//   * Follows the helper's status.json and log, and records how each upgrade ended (audit entry, email).
//   * Optionally starts upgrades by itself inside a maintenance window.
import { BadRequestException, ConflictException, ForbiddenException, Injectable, Logger, OnModuleDestroy, OnModuleInit, Optional } from "@nestjs/common";
import { AuditService } from "../audit/audit.service";
import { isDemoMode } from "../demo-mode/demo-mode.rules";
import { SmtpService } from "../smtp/smtp.service";
import { PrismaService } from "../storage/prisma.service";
import { EmailTemplatesService } from "../templates/email-templates.service";
import { checkLatest, describeSource, sourceFromEnv, type CheckResult, type Fetcher, type ReleaseInfo } from "./release-source";
import {
    HelperStatus, buildRequestText, checkDue, inWindow, nextCheckAfter, parseDays, readHelperInfo, readLogTail, readStatusFile, removeRequestFile,
    requestFileAgeMs, writeRequestExclusive,
} from "./update-files";
import { UpgradeScope, installedVersion, isUpgrade, withinScope } from "./version";

export type UpdateSettings = {
    checkEnabled: boolean;
    autoUpgrade: boolean;
    autoScope: UpgradeScope;
    windowStartHour: number;
    windowEndHour: number;
    windowDays: number[];
};
export const DEFAULT_SETTINGS: UpdateSettings = { checkEnabled: true, autoUpgrade: false, autoScope: "patch", windowStartHour: 2, windowEndHour: 5, windowDays: [0, 1, 2, 3, 4, 5, 6] };

export type Actor = { id: string | null; email: string | null };
export type RunRow = {
    id: string; requested_at: Date; requested_by: string | null; requested_by_id: string | null; kind: "manual" | "auto"; from_version: string; to_version: string;
    nonce: string; outcome: "requested" | "running" | "succeeded" | "failed" | "not_picked_up"; finished_at: Date | null; exit_code: number | null; rolled_back: boolean | null; message: string | null; notified: boolean;
};

const HOUR = 3600_000;
const NOT_PICKED_UP_MS = 3 * 60_000;
const LOST_MS = 5 * 60_000;
const MANUAL_CHECK_GAP_MS = 20_000;

/** What is allowed in the settings, applied to a partial change. Throws a BadRequest with a plain message. */
export function normalizeSettings(current: UpdateSettings, input: Record<string, unknown>): UpdateSettings {
    const next = { ...current };
    const bool = (k: string) => { if (typeof input[k] !== "boolean") throw new BadRequestException(`${k} must be true or false.`); return input[k] as boolean; };
    const hour = (k: string) => { const v = input[k]; if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > 23) throw new BadRequestException(`${k} must be a whole hour from 0 to 23.`); return v; };
    if (input.checkEnabled !== undefined) next.checkEnabled = bool("checkEnabled");
    if (input.autoUpgrade !== undefined) next.autoUpgrade = bool("autoUpgrade");
    if (input.autoScope !== undefined) {
        if (input.autoScope !== "patch" && input.autoScope !== "minor" && input.autoScope !== "all") throw new BadRequestException("autoScope must be patch, minor or all.");
        next.autoScope = input.autoScope;
    }
    if (input.windowStartHour !== undefined) next.windowStartHour = hour("windowStartHour");
    if (input.windowEndHour !== undefined) next.windowEndHour = hour("windowEndHour");
    if (input.windowDays !== undefined) {
        const d = input.windowDays;
        if (!Array.isArray(d) || d.some((x) => typeof x !== "number" || !Number.isInteger(x) || x < 0 || x > 6)) throw new BadRequestException("windowDays must be weekday numbers from 0 (Sunday) to 6.");
        next.windowDays = [...new Set(d as number[])].sort();
        if (next.autoUpgrade && next.windowDays.length === 0) throw new BadRequestException("Choose at least one weekday for the maintenance window.");
    }
    if (next.autoUpgrade && next.windowDays.length === 0) throw new BadRequestException("Choose at least one weekday for the maintenance window.");
    return next;
}

/**
 * Managed-updates mode (ADG_MANAGED_UPDATES=1, written by the installer when ADG_MANAGED=1). The install is upgraded from outside
 * (ADG RMM Cloud's control plane, in its own maintenance window), so this server never checks for releases, never offers an upgrade
 * and refuses every write on this page. Nothing here makes a network call or touches the database in that mode.
 */
export function isManagedUpdates(env: NodeJS.ProcessEnv = process.env): boolean {
    return /^(1|true|yes|on)$/i.test(String(env.ADG_MANAGED_UPDATES ?? "").trim());
}
const MANAGED_MESSAGE = "Updates are managed by your provider. This console is upgraded automatically in a maintenance window.";
const refuseManaged = (): never => { throw new ForbiddenException(MANAGED_MESSAGE); };

/** Everything the web app needs to know about the updater, from files and the environment. No database. */
export function updaterEnv(env: NodeJS.ProcessEnv = process.env) {
    const dir = String(env.ADG_UPDATER_DIR ?? "").trim() || null;
    const home = String(env.ADG_HOME ?? "").trim() || "/opt/adgrmm";
    return { dir, home };
}

/** The one-line commands to show an administrator. */
export function commandsFor(home: string, targetVersion: string | null) {
    const prefix = home === "/opt/adgrmm" ? "sudo bash" : `sudo ADG_HOME=${home} bash`;
    return {
        installHelper: `${prefix} ${home}/current/install.sh updater`,
        manualUpgrade: `${prefix} ${home}/install.sh upgrade${targetVersion ? ` --version ${targetVersion}` : ""}`,
    };
}

@Injectable()
export class UpdatesService implements OnModuleInit, OnModuleDestroy {
    private readonly log = new Logger("Updates");
    private timer: NodeJS.Timeout | null = null;
    private startup: NodeJS.Timeout | null = null;
    private checking: Promise<void> | null = null;
    private ticking = false;
    /** Tests replace this to avoid the network. */
    fetcher: Fetcher | undefined;

    constructor(
        private readonly prisma: PrismaService,
        private readonly audit: AuditService,
        @Optional() private readonly smtp?: SmtpService,
        @Optional() private readonly templates?: EmailTemplatesService,
    ) { }

    /* ------------------------------ lifecycle ------------------------------ */

    onModuleInit() {
        if (isDemoMode() || isManagedUpdates()) return;
        const delayMs = Math.max(0, Number(process.env.ADG_UPDATE_STARTUP_DELAY_SECONDS ?? 90)) * 1000;
        this.startup = setTimeout(() => { void this.tick(true); }, delayMs);
        this.startup.unref?.();
        // Every ten minutes: is a check due, did the upgrade that was running end, is the automatic upgrade allowed to start now?
        this.timer = setInterval(() => { void this.tick(false); }, 10 * 60_000);
        this.timer.unref?.();
    }

    onModuleDestroy() {
        if (this.startup) clearTimeout(this.startup);
        if (this.timer) clearInterval(this.timer);
    }

    /** One pass of the scheduler. Public so tests can drive it. */
    async tick(startup = false, now = new Date()): Promise<void> {
        if (this.ticking || isDemoMode() || isManagedUpdates()) return;
        this.ticking = true;
        try {
            await this.reconcile(now).catch((e) => this.log.warn(`Could not follow the upgrade: ${(e as Error).message}`));
            const settings = await this.getSettings();
            const state = await this.getCheckState();
            if (checkDue({ checkedAt: state.checkedAt, nextCheckAt: state.nextCheckAt }, this.checksEnabled(settings), now, startup)) await this.runCheck(now);
            await this.autoUpgradeTick(now).catch((e) => this.log.warn(`Automatic upgrade check failed: ${(e as Error).message}`));
        } catch (e) {
            this.log.warn(`Update tick failed: ${(e as Error).message}`);
        } finally { this.ticking = false; }
    }

    /* ------------------------------- settings ------------------------------- */

    /** The environment can switch the check off for good (ADG_UPDATE_CHECK=off), for installs that must never call out. */
    envOff(env: NodeJS.ProcessEnv = process.env): boolean {
        return /^(off|false|0|no|disabled)$/i.test(String(env.ADG_UPDATE_CHECK ?? "").trim());
    }
    checksEnabled(s: UpdateSettings): boolean { return s.checkEnabled && !this.envOff(); }

    async getSettings(): Promise<UpdateSettings & { updatedAt: string | null; updatedBy: string | null }> {
        const r = (await this.prisma.$queryRaw<any[]>`SELECT check_enabled, auto_upgrade, auto_scope, window_start_hour, window_end_hour, window_days, updated_at, updated_by FROM public.update_settings WHERE id = 1`)[0];
        if (!r) return { ...DEFAULT_SETTINGS, updatedAt: null, updatedBy: null };
        return {
            checkEnabled: !!r.check_enabled, autoUpgrade: !!r.auto_upgrade, autoScope: r.auto_scope, windowStartHour: Number(r.window_start_hour), windowEndHour: Number(r.window_end_hour),
            windowDays: parseDays(r.window_days), updatedAt: r.updated_at ? new Date(r.updated_at).toISOString() : null, updatedBy: r.updated_by ?? null,
        };
    }

    async saveSettings(input: Record<string, unknown>, actor: Actor, req?: any): Promise<UpdateSettings> {
        if (isManagedUpdates()) return refuseManaged();
        if (isDemoMode()) throw new ForbiddenException("That is switched off in the demo.");
        const before = await this.getSettings();
        const next = normalizeSettings(before, input);
        const who = actor.email ?? actor.id ?? "unknown";
        await this.prisma.$executeRaw`
            INSERT INTO public.update_settings (id, check_enabled, auto_upgrade, auto_scope, window_start_hour, window_end_hour, window_days, updated_at, updated_by)
            VALUES (1, ${next.checkEnabled}, ${next.autoUpgrade}, ${next.autoScope}, ${next.windowStartHour}, ${next.windowEndHour}, ${next.windowDays.join(",")}, now(), ${who})
            ON CONFLICT (id) DO UPDATE SET check_enabled = EXCLUDED.check_enabled, auto_upgrade = EXCLUDED.auto_upgrade, auto_scope = EXCLUDED.auto_scope,
              window_start_hour = EXCLUDED.window_start_hour, window_end_hour = EXCLUDED.window_end_hour, window_days = EXCLUDED.window_days, updated_at = now(), updated_by = EXCLUDED.updated_by`;
        await this.audit.record({
            action: "system.update_settings.change", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email, targetType: "system", targetId: "updates", req,
            details: { checkEnabled: next.checkEnabled, autoUpgrade: next.autoUpgrade, autoScope: next.autoScope, window: `${next.windowStartHour}-${next.windowEndHour}`, days: next.windowDays.join(",") },
        });
        return next;
    }

    /* ------------------------------- the check ------------------------------- */

    async getCheckState() {
        const r = (await this.prisma.$queryRaw<any[]>`SELECT checked_at, ok, error, source, latest_version, release, next_check_at FROM public.update_check_state WHERE id = 1`)[0];
        const release = (r?.release && typeof r.release === "object" ? r.release : null) as ReleaseInfo | null;
        return {
            checkedAt: r?.checked_at ? new Date(r.checked_at) : null,
            ok: !!r?.ok,
            error: (r?.error as string | null) ?? null,
            source: (r?.source as string | null) ?? null,
            latest: release && typeof release.version === "string" ? release : null,
            nextCheckAt: r?.next_check_at ? new Date(r.next_check_at) : null,
        };
    }

    /** "Check now". Answers with what is stored when asked again within moments. */
    async checkNow(now = new Date()): Promise<{ checked: boolean; reason?: string }> {
        if (isManagedUpdates()) return refuseManaged();
        if (isDemoMode()) throw new ForbiddenException("The update check is switched off in the demo.");
        const settings = await this.getSettings();
        if (!this.checksEnabled(settings)) return { checked: false, reason: this.envOff() ? "The update check is switched off by the server's settings file (ADG_UPDATE_CHECK=off)." : "The update check is switched off." };
        const state = await this.getCheckState();
        if (state.checkedAt && now.getTime() - state.checkedAt.getTime() < MANUAL_CHECK_GAP_MS) return { checked: false, reason: "Checked a moment ago." };
        await this.runCheck(now);
        return { checked: true };
    }

    /** Runs one check and stores the answer. At most one runs at a time. Never throws. */
    runCheck(now = new Date()): Promise<void> {
        if (isManagedUpdates()) return Promise.resolve();
        if (this.checking) return this.checking;
        this.checking = (async () => {
            const source = sourceFromEnv();
            let result: CheckResult;
            try { result = await checkLatest(source, this.fetcher); } catch (e) { result = { ok: false, source: describeSource(source), kind: "network", error: "The check failed unexpectedly." }; }
            try { await this.storeCheck(result, now); } catch (e) { this.log.warn(`Could not store the update check: ${(e as Error).message}`); }
        })().finally(() => { this.checking = null; });
        return this.checking;
    }

    private async storeCheck(r: CheckResult, now: Date) {
        if (r.ok) {
            const next = nextCheckAfter(now);
            const release = r.latest ? JSON.stringify(r.latest) : null;
            await this.prisma.$executeRaw`
                UPDATE public.update_check_state SET checked_at = ${now}, ok = true, error = NULL, source = ${r.source}, latest_version = ${r.latest?.version ?? null},
                  release = ${release}::jsonb, next_check_at = ${next} WHERE id = 1`;
        } else {
            // A failure keeps the last good answer (the banner stays) and tries again in one to two hours.
            const next = new Date(now.getTime() + HOUR + Math.floor(Math.random() * HOUR));
            await this.prisma.$executeRaw`
                UPDATE public.update_check_state SET checked_at = ${now}, ok = false, error = ${r.error.slice(0, 300)}, source = ${r.source}, next_check_at = ${next} WHERE id = 1`;
        }
    }

    /* ------------------------------- the view ------------------------------- */

    private async runs(limit: number): Promise<RunRow[]> {
        return this.prisma.$queryRaw<RunRow[]>`SELECT * FROM public.update_runs ORDER BY requested_at DESC LIMIT ${limit}`;
    }

    private runView(r: RunRow) {
        return {
            id: r.id, kind: r.kind, requestedAt: new Date(r.requested_at).toISOString(), requestedBy: r.requested_by, fromVersion: r.from_version, toVersion: r.to_version,
            outcome: r.outcome, finishedAt: r.finished_at ? new Date(r.finished_at).toISOString() : null, rolledBack: r.rolled_back, message: r.message,
        };
    }

    helperView() {
        const { dir, home } = updaterEnv();
        const info = dir ? readHelperInfo(dir) : null;
        const cmds = commandsFor(home, null);
        return {
            installed: !!info,
            reason: !dir ? "not-configured" : info ? "ok" : "not-installed",
            helperVersion: info?.version ?? null,
            installCommand: cmds.installHelper,
        };
    }

    /** The complete picture for Administration > Updates. */
    async status(opts: { log?: boolean; canUpgrade?: boolean; now?: Date } = {}) {
        // Managed: the version and the flag, nothing else (no database, no files, no network).
        if (isManagedUpdates()) return { managed: true as const, version: installedVersion().version };
        const now = opts.now ?? new Date();
        await this.reconcile(now).catch(() => { });
        const settings = await this.getSettings();
        const state = await this.getCheckState();
        const cur = installedVersion();
        const { dir, home } = updaterEnv();
        const helper = this.helperView();
        const runs = await this.runs(8);
        const open = runs.find((r) => r.outcome === "requested" || r.outcome === "running") ?? null;
        const hs = dir ? readStatusFile(dir) : null;
        const latestRun = runs[0] ?? null;
        const latest = state.latest;
        const available = !!latest && isUpgrade(cur.version, latest.version);
        const active = open !== null || hs?.state === "running";
        const upgrade = {
            state: open ? (open.outcome === "requested" ? "requested" : "running") : hs?.state === "running" ? "running" : latestRun ? (latestRun.outcome === "succeeded" ? "succeeded" : "failed") : "idle",
            phase: hs?.state === "running" ? hs.phase : null,
            targetVersion: open?.to_version ?? (hs?.state === "running" ? hs.targetVersion : latestRun?.to_version ?? null),
            fromVersion: open?.from_version ?? latestRun?.from_version ?? null,
            startedAt: hs?.state === "running" ? hs.startedAt : latestRun ? new Date(latestRun.requested_at).toISOString() : null,
            finishedAt: !active && latestRun?.finished_at ? new Date(latestRun.finished_at).toISOString() : null,
            message: !active ? latestRun?.message ?? null : null,
            rolledBack: !active ? latestRun?.rolled_back ?? null : null,
            logTail: dir && (opts.log || active || latestRun?.outcome === "failed" || latestRun?.outcome === "not_picked_up") && (opts.log !== false) ? readLogTail(dir) : [],
        };
        return {
            now: now.toISOString(),
            demo: isDemoMode(),
            current: { version: cur.version, official: cur.official },
            check: {
                enabled: this.checksEnabled(settings), settingOn: settings.checkEnabled, envOff: this.envOff(), checkedAt: state.checkedAt?.toISOString() ?? null, ok: state.ok, error: state.error,
                source: state.source ?? describeSource(sourceFromEnv()), nextCheckAt: state.nextCheckAt?.toISOString() ?? null,
            },
            latest: latest ? { version: latest.version, name: latest.name, publishedAt: latest.publishedAt, notes: latest.notes, url: latest.url } : null,
            updateAvailable: available && cur.official,
            helper,
            commands: commandsFor(home, available ? latest!.version : null),
            canUpgrade: !!opts.canUpgrade && !isDemoMode() && cur.official && helper.installed && available && !active,
            settings: {
                autoUpgrade: settings.autoUpgrade, autoScope: settings.autoScope, windowStartHour: settings.windowStartHour, windowEndHour: settings.windowEndHour, windowDays: settings.windowDays,
                updatedAt: settings.updatedAt, updatedBy: settings.updatedBy,
            },
            server: { timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, offsetMinutes: -now.getTimezoneOffset() },
            upgrade,
            history: runs.map((r) => this.runView(r)),
        };
    }

    /** The banner: whether to show it to this person, and its text. */
    async banner(userId: string | null, canUpgrade: boolean) {
        if (isManagedUpdates()) return { managed: true as const, show: false as const };
        const cur = installedVersion();
        const state = await this.getCheckState();
        const latest = state.latest;
        const available = !!latest && cur.official && isUpgrade(cur.version, latest.version) && !isDemoMode();
        let dismissed = false;
        if (available && userId) {
            const row = await this.prisma.$queryRaw<any[]>`SELECT 1 AS x FROM public.update_dismissals WHERE user_id = ${userId}::uuid AND version = ${latest!.version}`;
            dismissed = row.length > 0;
        }
        const open = (await this.runs(1))[0];
        const upgrading = !!open && (open.outcome === "requested" || open.outcome === "running");
        return { show: available && !dismissed, available, dismissed, upgrading, current: cur.version, latest: latest ? { version: latest.version, name: latest.name, url: latest.url } : null, canUpgrade };
    }

    async dismiss(userId: string, version: string) {
        if (isManagedUpdates()) return refuseManaged();
        await this.prisma.$executeRaw`INSERT INTO public.update_dismissals (user_id, version) VALUES (${userId}::uuid, ${version}) ON CONFLICT DO NOTHING`;
        // only the newest few rows per person are worth keeping
        await this.prisma.$executeRaw`
            DELETE FROM public.update_dismissals WHERE user_id = ${userId}::uuid AND version NOT IN (
              SELECT version FROM public.update_dismissals WHERE user_id = ${userId}::uuid ORDER BY dismissed_at DESC LIMIT 20)`;
        return { dismissed: true };
    }

    /* ------------------------------ requesting an upgrade ------------------------------ */

    /**
     * Asks the helper to upgrade to `version`. The version must be the newest stable release this server found, and newer than the
     * one running. Only one upgrade at a time: while a request file exists or a run is open, another is refused.
     */
    async requestUpgrade(version: string, kind: "manual" | "auto", actor: Actor, req?: any, now = new Date()): Promise<{ runId: string; nonce: string; toVersion: string; fromVersion: string }> {
        if (isManagedUpdates()) return refuseManaged();
        const refuse = async (message: string, status: "conflict" | "bad" | "forbidden" = "conflict"): Promise<never> => {
            await this.audit.record({
                action: "system.upgrade.request", category: "settings", outcome: "failure", actorUserId: actor.id, actorEmail: actor.email, targetType: "system", targetId: version, req,
                details: { to: version, kind, reason: message.slice(0, 200) },
            });
            if (status === "forbidden") throw new ForbiddenException(message);
            if (status === "bad") throw new BadRequestException(message);
            throw new ConflictException(message);
        };
        if (isDemoMode()) throw new ForbiddenException("Upgrading is switched off in the demo.");
        const cur = installedVersion();
        if (!cur.official) return refuse("This server was not installed by the ADG RMM installer, so it cannot upgrade itself.", "bad");
        const { dir, home } = updaterEnv();
        const helper = this.helperView();
        if (!dir || !helper.installed) return refuse(`The upgrade helper is not installed on this server yet. Run once on the server: ${commandsFor(home, null).installHelper}`);
        const state = await this.getCheckState();
        if (!state.latest || state.latest.version !== version) return refuse("That is not the newest release this server knows of. Use Check now and try again.");
        if (!isUpgrade(cur.version, version)) return refuse("That version is not newer than the one running.", "bad");

        await this.reconcile(now).catch(() => { });
        const open = (await this.runs(1))[0];
        const hs = readStatusFile(dir);
        if ((open && (open.outcome === "requested" || open.outcome === "running")) || hs?.state === "running") return refuse("An upgrade is already in progress.");

        const requestedBy = actor.id && /^[A-Za-z0-9._-]{1,64}$/.test(actor.id) ? actor.id : "auto-upgrade";
        const { text, request } = buildRequestText({ version, requestedBy, now });
        // A request file nobody picked up for ten minutes is stale (the helper ignores it); clear it so a new one can be made.
        const age = requestFileAgeMs(dir, now.getTime());
        if (age !== null && age > 10 * 60_000) removeRequestFile(dir);
        let wrote = false;
        try { wrote = writeRequestExclusive(dir, text); } catch { return refuse("The upgrade request could not be written (the updater folder is not writable by the server).", "conflict"); }
        if (!wrote) return refuse("An upgrade request is already waiting for the updater.");

        const who = actor.email ?? (actor.id ?? "automatic");
        const row = (await this.prisma.$queryRaw<{ id: string }[]>`
            INSERT INTO public.update_runs (requested_at, requested_by, requested_by_id, kind, from_version, to_version, nonce)
            VALUES (${now}, ${who}, ${actor.id && /^[0-9a-f-]{36}$/i.test(actor.id) ? actor.id : null}::uuid, ${kind}, ${cur.version}, ${version}, ${request.nonce}) RETURNING id`)[0];
        await this.audit.record({
            action: "system.upgrade.request", category: "settings", outcome: "success", actorUserId: actor.id, actorEmail: actor.email ?? (kind === "auto" ? "automatic upgrade" : null), targetType: "system", targetId: version, req,
            details: { from: cur.version, to: version, kind },
        });
        return { runId: row.id, nonce: request.nonce, toVersion: version, fromVersion: cur.version };
    }

    /* ------------------------------ following the helper ------------------------------ */

    /** Brings the open run up to date with the helper's status.json, and ends it (audit, email) once the helper says it is over. */
    async reconcile(now = new Date()): Promise<void> {
        const { dir } = updaterEnv();
        if (!dir || isManagedUpdates()) return;
        const run = (await this.prisma.$queryRaw<RunRow[]>`SELECT * FROM public.update_runs WHERE outcome IN ('requested', 'running') ORDER BY requested_at DESC LIMIT 1`)[0];
        if (!run) return;
        const st = readStatusFile(dir);
        const age = now.getTime() - new Date(run.requested_at).getTime();
        if (st && st.nonce === run.nonce) {
            if (st.state === "running") {
                if (run.outcome !== "running") await this.prisma.$executeRaw`UPDATE public.update_runs SET outcome = 'running' WHERE id = ${run.id}::uuid`;
                return;
            }
            if (st.state === "succeeded" || st.state === "failed" || st.state === "refused") return this.finalize(run, st);
            return;
        }
        const fileAge = requestFileAgeMs(dir, now.getTime());
        // The helper refused a request it could not even read: it says so with no nonce, after our request was made.
        if (st && st.state === "refused" && st.nonce === null && st.finishedAt && Date.parse(st.finishedAt) >= new Date(run.requested_at).getTime() - 2000 && fileAge === null) return this.finalize(run, st);
        if (fileAge !== null && fileAge > NOT_PICKED_UP_MS) {
            removeRequestFile(dir);
            return this.finish(run, "not_picked_up", { message: "The updater did not pick up the request. On the server, check that the updater is active: systemctl status adgrmm-updater.path", exitCode: null, rolledBack: false });
        }
        if (fileAge === null && age > LOST_MS) return this.finish(run, "failed", { message: "The request disappeared and the updater reported nothing. See the updater log on the server.", exitCode: null, rolledBack: false });
    }

    private finalize(run: RunRow, st: HelperStatus) {
        const ok = st.state === "succeeded";
        return this.finish(run, ok ? "succeeded" : "failed", {
            message: st.message ?? (ok ? `ADG RMM is now ${run.to_version}.` : "The upgrade did not complete."), exitCode: st.exitCode, rolledBack: st.rolledBack,
        });
    }

    private async finish(run: RunRow, outcome: "succeeded" | "failed" | "not_picked_up", d: { message: string; exitCode: number | null; rolledBack: boolean | null }) {
        const done = await this.prisma.$queryRaw<{ id: string }[]>`
            UPDATE public.update_runs SET outcome = ${outcome}, finished_at = now(), exit_code = ${d.exitCode}, rolled_back = ${d.rolledBack}, message = ${d.message.slice(0, 500)}
             WHERE id = ${run.id}::uuid AND outcome IN ('requested', 'running') RETURNING id`;
        if (!done.length) return; // someone else ended it
        await this.audit.record({
            action: "system.upgrade.result", category: "settings", outcome: outcome === "succeeded" ? "success" : "failure", actorUserId: run.requested_by_id, actorEmail: run.requested_by,
            targetType: "system", targetId: run.to_version,
            details: { from: run.from_version, to: run.to_version, kind: run.kind, result: outcome, exitCode: d.exitCode, rolledBack: d.rolledBack },
        });
        await this.notify(run, outcome, d.message).catch((e) => this.log.warn(`Could not send the upgrade result email: ${(e as Error).message}`));
    }

    /** The people to tell: the email notification channels' addresses, or else the Owners. */
    async recipients(): Promise<string[]> {
        const channels = await this.prisma.notification_channels.findMany({ where: { kind: "email", enabled: true } });
        const fromChannels = channels.flatMap((c) => (((c.config as any)?.recipients ?? []) as string[]));
        const list = fromChannels.filter((x) => typeof x === "string" && /^[^\s@]+@[^\s@]+$/.test(x));
        if (list.length) return [...new Set(list)];
        const owners = await this.prisma.$queryRaw<{ email: string }[]>`
            SELECT DISTINCT u.email FROM public.users u JOIN public.user_roles ur ON ur.user_id = u.id JOIN public.roles r ON r.id = ur.role_id
             WHERE lower(r.name) = 'owner' AND u.status = 'active' AND u.email IS NOT NULL`;
        return owners.map((o) => o.email);
    }

    private async notify(run: RunRow, outcome: string, message: string) {
        if (!this.smtp) return;
        const to = await this.recipients();
        if (!to.length) return;
        const word = outcome === "succeeded" ? "succeeded" : "failed";
        const values = {
            outcome: word, from_version: run.from_version, to_version: run.to_version,
            how: run.kind === "auto" ? "the automatic upgrade" : run.requested_by ?? "an administrator", details: message,
        };
        let subject = `ADG RMM upgrade ${word}: ${run.from_version} to ${run.to_version}`;
        let text = `The upgrade from ${run.from_version} to ${run.to_version} ${word}.\nStarted by ${values.how}.\n\n${message}`;
        let html: string | undefined;
        if (this.templates) {
            const mail = await this.templates.render("system_upgrade_result", values).catch(() => null);
            if (mail) { subject = mail.subject; text = mail.body; html = mail.html ?? undefined; }
        }
        await this.smtp.sendWithAttachment("alerts", to.join(", "), subject, text, undefined, html);
        await this.prisma.$executeRaw`UPDATE public.update_runs SET notified = true WHERE id = ${run.id}::uuid`;
    }

    /* ------------------------------ automatic upgrade ------------------------------ */

    async autoUpgradeTick(now = new Date()): Promise<{ started: boolean; reason: string }> {
        if (isDemoMode()) return { started: false, reason: "demo" };
        if (isManagedUpdates()) return { started: false, reason: "managed" };
        const settings = await this.getSettings();
        if (!settings.autoUpgrade) return { started: false, reason: "off" };
        if (!this.checksEnabled(settings)) return { started: false, reason: "check-off" };
        const state = await this.getCheckState();
        const cur = installedVersion();
        if (!state.ok || !state.latest || !cur.official) return { started: false, reason: "no-answer" };
        const version = state.latest.version;
        if (!withinScope(cur.version, version, settings.autoScope)) return { started: false, reason: "out-of-scope" };
        if (!inWindow(now, { startHour: settings.windowStartHour, endHour: settings.windowEndHour, days: settings.windowDays })) return { started: false, reason: "outside-window" };
        const helper = this.helperView();
        if (!helper.installed) return { started: false, reason: "no-helper" };
        // A version that an automatic upgrade already tried in the last week is not retried by itself: a person looks at it first.
        const tried = await this.prisma.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM public.update_runs WHERE kind = 'auto' AND to_version = ${version} AND requested_at > ${new Date(now.getTime() - 7 * 24 * HOUR)}`;
        if ((tried[0]?.n ?? 0) > 0) return { started: false, reason: "already-tried" };
        try {
            await this.requestUpgrade(version, "auto", { id: null, email: null }, undefined, now);
            return { started: true, reason: "started" };
        } catch (e) {
            return { started: false, reason: (e as Error).message };
        }
    }
}
