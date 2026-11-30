// backend/src/device-metrics/device-metrics.controller.ts
import { Controller, Get, NotFoundException, Param, Query, Req, Res, UseGuards } from "@nestjs/common";
import type { Response } from "express";
import { AuditService } from "../audit/audit.service";
import { RequirePerm } from "../auth/require-perm.decorator";
import { DeviceAccessGuard } from "../access/device-access.guard";
import { DeviceMetricsService, type MetricRange } from "./device-metrics.service";

@UseGuards(DeviceAccessGuard)
@Controller("api/devices/:id")
export class DeviceMetricsController {
    constructor(private readonly metrics: DeviceMetricsService, private readonly audit: AuditService) { }

    /** The measurements behind the Performance tab as a CSV. ?hours=168 or ?from=2026-11-01&to=2026-11-07 (UTC days); cut to what is kept. */
    @Get("performance/export")
    @RequirePerm("devices.read")
    async exportCsv(@Param("id") id: string, @Query("hours") hours: string | undefined, @Query("from") from: string | undefined, @Query("to") to: string | undefined, @Req() req: any, @Res() res: Response) {
        const deviceId = await this.metrics.resolveDevice(id);
        if (!deviceId) throw new NotFoundException("Device not found");
        const out = await this.metrics.performanceCsv(deviceId, { hours, from, to });
        void this.audit.record({ action: "device.performance.export", category: "report", outcome: "success", actorUserId: req?.user?.id ? String(req.user.id) : null, actorEmail: req?.user?.email ? String(req.user.email) : null, req, targetType: "device", targetId: deviceId, details: { format: "csv", rows: out.rows, truncated: out.truncated } }).catch(() => undefined);
        res.setHeader("Content-Type", "text/csv; charset=utf-8");
        res.setHeader("Content-Disposition", `attachment; filename="performance-${deviceId.slice(0, 8)}-${new Date().toISOString().slice(0, 10)}.csv"`);
        res.setHeader("Cache-Control", "no-store");
        res.setHeader("X-Export-Truncated", out.truncated ? "true" : "false");
        if (out.note) res.setHeader("X-Export-Note", out.note);
        res.send(out.body);
    }

    /** CPU, memory and disk over 1h, 12h, 24h, 7d or 30d, averaged into buckets (5 minutes, 30 minutes, 2 hours). */
    @Get("metrics")
    @RequirePerm("devices.read")
    async series(@Param("id") id: string, @Query("range") range?: string) {
        const deviceId = await this.metrics.resolveDevice(id);
        if (!deviceId) throw new NotFoundException("Device not found");
        const r: MetricRange = range === "1h" || range === "12h" || range === "7d" || range === "30d" ? range : "24h";
        return this.metrics.series(deviceId, r);
    }

    /** The daily availability and disk-free history, up to 800 days. */
    @Get("daily-history")
    @RequirePerm("devices.read")
    async daily(@Param("id") id: string, @Query("days") days?: string) {
        const deviceId = await this.metrics.resolveDevice(id);
        if (!deviceId) throw new NotFoundException("Device not found");
        return this.metrics.daily(deviceId, Number(days) || 90);
    }
}
