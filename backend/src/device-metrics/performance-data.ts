// backend/src/device-metrics/performance-data.ts
//
// Reads CPU, memory and disk measurements (the results of the built-in checks, kept for the check-run retention, 14 days by default) for the
// performance history in reports. Everything is a "used percent": CPU busy, memory used, and disk used (100 minus the free percent the check
// reports). Values are clamped to 0..100. Statistics come from one aggregate query so a customer or the whole fleet costs one round trip.
import { Prisma } from "@prisma/client";
import type { PrismaService } from "../storage/prisma.service";
import { mountOf } from "./device-metrics.service";
import { SLOT_MS, type MetricStats, type PeriodWindow, type Thresholds } from "./performance-stats";

export type MetricKind = "CPU" | "MEMORY" | "DISK";
export type MetricKey = { type: MetricKind; mount: string };

export type StatRow = MetricKey & { deviceId: string; stats: MetricStats; slots: number; firstAt: Date; lastAt: Date };

const SAMPLES = (ids: string[], w: PeriodWindow) => Prisma.sql`
    x AS (
        SELECT ca.target_id AS device_id, ca.check_type AS type, ca.dedupe_key AS key, cr.started_at AS t,
               CASE ca.check_type WHEN 'CPU' THEN cr.metrics->>'busyPercent' WHEN 'MEMORY' THEN cr.metrics->>'usedPercent' WHEN 'DISK' THEN cr.metrics->>'freePercent' END AS raw
          FROM public.check_assignments ca
          JOIN public.check_runs cr ON cr.assignment_id = ca.id
         WHERE ca.target_type = 'device' AND ca.target_id = ANY(${ids}::uuid[])
           AND ca.check_type IN ('CPU', 'MEMORY', 'DISK')
           AND cr.started_at >= ${w.from} AND cr.started_at < ${w.to}
    ), s AS (
        SELECT device_id, type, CASE WHEN type = 'DISK' THEN key ELSE '' END AS key, t,
               LEAST(100, GREATEST(0, CASE WHEN type = 'DISK' THEN 100 - raw::float8 ELSE raw::float8 END)) AS v
          FROM x WHERE raw ~ '^-?[0-9]+([.][0-9]+)?$'
    )`;

const mountName = (type: string, key: string) => (type === "DISK" ? mountOf(key) : "");

/** Statistics for every device, metric and disk in one query. `thresholds.high` and `.normal` are percentages of the 0..100 scale. */
export async function loadStats(prisma: PrismaService, deviceIds: string[], w: PeriodWindow, t: Thresholds): Promise<StatRow[]> {
    if (!deviceIds.length || w.outside) return [];
    const rows = await prisma.$queryRaw<Array<{ device_id: string; type: MetricKind; key: string; n: number; min: number; avg: number; median: number; p95: number; max: number; above: number; under: number; slots: number; first_at: Date; last_at: Date }>>`
        WITH ${SAMPLES(deviceIds, w)}
        SELECT device_id::text AS device_id, type, key, count(*)::int AS n, min(v) AS min, avg(v) AS avg,
               percentile_cont(0.5) WITHIN GROUP (ORDER BY v) AS median, percentile_cont(0.95) WITHIN GROUP (ORDER BY v) AS p95, max(v) AS max,
               count(*) FILTER (WHERE v > ${t.high})::int AS above, count(*) FILTER (WHERE v <= ${t.normal})::int AS under,
               count(DISTINCT floor(extract(epoch FROM t) / ${SLOT_MS / 1000}::int))::int AS slots, min(t) AS first_at, max(t) AS last_at
          FROM s GROUP BY device_id, type, key`;
    return rows.map((r) => ({
        deviceId: r.device_id,
        type: r.type,
        mount: mountName(r.type, r.key),
        slots: r.slots,
        firstAt: r.first_at,
        lastAt: r.last_at,
        stats: { n: r.n, min: r.min, avg: r.avg, median: r.median, p95: r.p95, max: r.max, pctAboveHigh: (r.above / r.n) * 100, pctAtOrUnderNormal: (r.under / r.n) * 100 },
    }));
}

/** Distinct 15 minute slots (start, ms) that hold any CPU, memory or disk measurement, per device. */
export async function loadSlots(prisma: PrismaService, deviceIds: string[], w: PeriodWindow): Promise<Map<string, number[]>> {
    const out = new Map<string, number[]>();
    if (!deviceIds.length || w.outside) return out;
    const rows = await prisma.$queryRaw<Array<{ device_id: string; slot: number }>>`
        WITH ${SAMPLES(deviceIds, w)}
        SELECT DISTINCT device_id::text AS device_id, (floor(extract(epoch FROM t) / ${SLOT_MS / 1000}::int) * ${SLOT_MS}::int)::float8 AS slot FROM s ORDER BY 1, 2`;
    for (const r of rows) out.set(r.device_id, [...(out.get(r.device_id) ?? []), Number(r.slot)]);
    return out;
}

export type SeriesPoint = { t: string; avg: number; max: number };

/** About `points` evenly spaced averages (and highest readings) of one metric of one device, for a chart. */
export async function loadSeries(prisma: PrismaService, deviceId: string, w: PeriodWindow, points = 120): Promise<Map<string, SeriesPoint[]>> {
    const out = new Map<string, SeriesPoint[]>();
    if (w.outside) return out;
    const bucketSec = Math.max(300, Math.ceil((w.to.getTime() - w.from.getTime()) / 1000 / points / 300) * 300);
    const rows = await prisma.$queryRaw<Array<{ type: string; key: string; b: Date; avg: number; max: number }>>`
        WITH ${SAMPLES([deviceId], w)}
        SELECT type, key, to_timestamp(floor(extract(epoch FROM t) / ${bucketSec}::int) * ${bucketSec}::int) AS b, avg(v) AS avg, max(v) AS max FROM s GROUP BY type, key, b ORDER BY b`;
    for (const r of rows) {
        const k = `${r.type}|${mountName(r.type, r.key)}`;
        out.set(k, [...(out.get(k) ?? []), { t: r.b.toISOString(), avg: Math.round(r.avg * 10) / 10, max: Math.round(r.max * 10) / 10 }]);
    }
    return out;
}

export type Peak = { t: string; v: number };

/** The highest readings of each metric of one device, apart from each other by at least 30 minutes so one busy spell is not five peaks. */
export async function loadPeaks(prisma: PrismaService, deviceId: string, w: PeriodWindow, top = 3): Promise<Map<string, Peak[]>> {
    const out = new Map<string, Peak[]>();
    if (w.outside) return out;
    const rows = await prisma.$queryRaw<Array<{ type: string; key: string; t: Date; v: number }>>`
        WITH ${SAMPLES([deviceId], w)}, r AS (
            SELECT type, key, t, v, row_number() OVER (PARTITION BY type, key ORDER BY v DESC, t) AS rn FROM s)
        SELECT type, key, t, v FROM r WHERE rn <= 200 ORDER BY type, key, rn`;
    for (const r of rows) {
        const k = `${r.type}|${mountName(r.type, r.key)}`;
        const list = out.get(k) ?? [];
        if (list.length < top && list.every((p) => Math.abs(Date.parse(p.t) - r.t.getTime()) >= 30 * 60_000)) list.push({ t: r.t.toISOString(), v: Math.round(r.v * 10) / 10 });
        out.set(k, list);
    }
    return out;
}

export const EXPORT_MAX_SAMPLES = 150_000;

/**
 * The raw measurements of one device as rows by minute: time, CPU busy, memory used and one used-percent column per disk. Capped at
 * EXPORT_MAX_SAMPLES measurements (the newest are left out) and says so.
 */
export async function loadExport(prisma: PrismaService, deviceId: string, w: PeriodWindow): Promise<{ header: string[]; rows: Array<Array<string | number>>; truncated: boolean; samples: number }> {
    const found = w.outside ? [] : await prisma.$queryRaw<Array<{ type: string; key: string; t: Date; v: number }>>`
        WITH ${SAMPLES([deviceId], w)} SELECT type, key, t, v FROM s ORDER BY t LIMIT ${EXPORT_MAX_SAMPLES + 1}`;
    const truncated = found.length > EXPORT_MAX_SAMPLES;
    const used = truncated ? found.slice(0, EXPORT_MAX_SAMPLES) : found;
    const cols = [...new Set(used.map((r) => `${r.type}|${mountName(r.type, r.key)}`))].sort((a, b) => (a < b ? -1 : 1));
    const name = (c: string) => { const [type, mount] = c.split("|"); return type === "CPU" ? "cpu_busy_percent" : type === "MEMORY" ? "memory_used_percent" : `disk_${mount}_used_percent`; };
    const byMinute = new Map<number, Map<string, number[]>>();
    for (const r of used) {
        const m = Math.floor(r.t.getTime() / 60_000) * 60_000;
        const cell = byMinute.get(m) ?? new Map<string, number[]>();
        const k = `${r.type}|${mountName(r.type, r.key)}`;
        cell.set(k, [...(cell.get(k) ?? []), r.v]);
        byMinute.set(m, cell);
    }
    const rows = [...byMinute.entries()].sort((a, b) => a[0] - b[0]).map(([m, cell]) => [new Date(m).toISOString(), ...cols.map((c) => { const v = cell.get(c); return v ? Math.round((v.reduce((s, x) => s + x, 0) / v.length) * 10) / 10 : ""; })]);
    return { header: ["timestamp_utc", ...cols.map(name)], rows, truncated, samples: used.length };
}
