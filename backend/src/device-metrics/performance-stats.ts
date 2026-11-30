// backend/src/device-metrics/performance-stats.ts
//
// The plain (database-free) parts of the performance history in reports: which period a request means and how much of it measurements
// can still cover, gaps in the data, how a metric is judged, and the plain-language findings. The statistics themselves (minimum, average,
// median, 95th percentile, maximum, share of time above a level) are computed by the database in performance-data.ts: percentile_cont is
// linear interpolation between the closest ranks, the same as Excel's PERCENTILE.INC.
import { BadRequestException } from "@nestjs/common";

export const SLOT_MS = 15 * 60_000;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
export const MIN_GAP_MS = HOUR;

export type Thresholds = { high: number; normal: number };
export const DEFAULT_THRESHOLDS: Thresholds = { high: 90, normal: 60 };

export type PeriodWindow = {
    from: Date;
    to: Date;
    /** What was asked for, before it was cut to what is kept. */
    requestedFrom: Date;
    clamped: boolean;
    /** Everything asked for is older than what is kept. */
    outside: boolean;
    retentionDays: number;
    /** "last 7 days", "period 2026-11-01 to 2026-11-07" */
    label: string;
};

const dateOnly = (d: Date) => d.toISOString().slice(0, 10);
const parseDay = (v: string): Date => {
    const d = new Date(`${v}T00:00:00.000Z`);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(v) || Number.isNaN(d.getTime()) || dateOnly(d) !== v) throw new BadRequestException("Dates must look like 2026-12-31.");
    return d;
};

/**
 * The period a request means: a number of hours back from now, or from and to dates (UTC days), or the last 7 days. It is then cut to the
 * time measurements are kept for (retentionDays), and the result says so.
 */
export function resolveWindow(input: { hours?: number | string | null; from?: string | null; to?: string | null }, now: Date, retentionDays: number): PeriodWindow {
    const earliest = new Date(now.getTime() - retentionDays * DAY);
    let from: Date, to: Date, label: string;
    const hours = input.hours === undefined || input.hours === null || input.hours === "" ? null : Number(input.hours);
    if (hours !== null) {
        if (!Number.isFinite(hours) || hours < 1 || hours > 24 * 366) throw new BadRequestException("The number of hours must be from 1 to 8784.");
        to = now;
        from = new Date(now.getTime() - hours * HOUR);
        label = hours % 24 === 0 ? `last ${hours / 24} ${hours === 24 ? "day" : "days"}`.replace("last 1 day", "last 24 hours") : `last ${hours} hours`;
    } else if (input.from || input.to) {
        to = input.to ? new Date(Math.min(parseDay(input.to).getTime() + DAY, now.getTime())) : now;
        from = input.from ? parseDay(input.from) : new Date(to.getTime() - 7 * DAY);
        if (to.getTime() <= from.getTime()) throw new BadRequestException("The end date must be after the start date.");
        label = `period ${dateOnly(from)} to ${dateOnly(new Date(to.getTime() - 1))}`;
    } else {
        to = now;
        from = new Date(now.getTime() - 7 * DAY);
        label = "last 7 days";
    }
    const requestedFrom = from;
    const outside = to.getTime() <= earliest.getTime();
    const clamped = from.getTime() < earliest.getTime();
    if (clamped) from = earliest;
    return { from, to: outside ? now : to, requestedFrom, clamped, outside, retentionDays, label };
}

/** Wording for findings: "the last 7 days", or "the 14 days that are kept" when the request reached further back. */
export function periodWords(w: PeriodWindow): string {
    return w.clamped ? `the last ${w.retentionDays} days (all that is kept)` : w.label.startsWith("last") ? `the ${w.label}` : `the ${w.label}`;
}

/** The share of the 15 minute slots of the period that hold at least one measurement, as a percentage. */
export function coveragePercent(slotsWithData: number, from: Date, to: Date): number {
    const total = Math.max(1, Math.ceil((to.getTime() - from.getTime()) / SLOT_MS));
    return Math.min(100, Math.round((slotsWithData / total) * 1000) / 10);
}

export type Gap = { from: string; to: string; hours: number; ongoing: boolean };

/**
 * Stretches with no measurement. `slotEpochs` are the start times (ms) of the 15 minute slots that have data, in order. Only gaps of
 * `minGapMs` or more count; the time before the first measurement is not a gap (the agent may not have existed yet), but a silence that
 * runs up to the end of the period is, and is marked ongoing.
 */
export function findGaps(slotEpochs: number[], to: Date, minGapMs = MIN_GAP_MS): Gap[] {
    const gaps: Gap[] = [];
    const make = (start: number, end: number, ongoing: boolean) => ({ from: new Date(start).toISOString(), to: new Date(end).toISOString(), hours: Math.round(((end - start) / HOUR) * 10) / 10, ongoing });
    for (let i = 1; i < slotEpochs.length; i++) {
        const start = slotEpochs[i - 1] + SLOT_MS;
        const end = slotEpochs[i];
        if (end - start >= minGapMs) gaps.push(make(start, end, false));
    }
    if (slotEpochs.length) {
        const start = slotEpochs[slotEpochs.length - 1] + SLOT_MS;
        if (to.getTime() - start >= minGapMs) gaps.push(make(start, to.getTime(), true));
    }
    return gaps;
}

export type MetricStats = { n: number; min: number; avg: number; median: number; p95: number; max: number; pctAboveHigh: number; pctAtOrUnderNormal: number };

/** How a metric is judged, from the share of measurements above the high level. */
export function verdictOf(s: MetricStats | null, t: Thresholds): "No data" | "Healthy" | "Busy at times" | "Often high" {
    if (!s || s.n === 0) return "No data";
    if (s.pctAboveHigh >= 20) return "Often high";
    if (s.pctAboveHigh >= 5 || s.p95 > t.high) return "Busy at times";
    return "Healthy";
}

const r1 = (n: number) => Math.round(n * 10) / 10;
const pc = (n: number) => `${r1(n)}%`;
const at = (iso: string) => `${iso.slice(0, 16).replace("T", " ")} UTC`;

/** One plain sentence about one metric of one device. */
export function findingFor(label: "CPU" | "Memory" | "Disk", name: string, s: MetricStats, t: Thresholds, words: string): string {
    if (label === "Disk") return `${name} was ${pc(s.avg)} full on average over ${words} (up to ${pc(s.max)}) and above ${t.high}% full for ${pc(s.pctAboveHigh)} of the measurements.`;
    const what = label === "CPU" ? "CPU" : "Memory";
    const stayed = `${what} stayed at or under ${t.normal}% for ${pc(s.pctAtOrUnderNormal)} of ${words}`;
    const tail = `(average ${pc(s.avg)}, 95th percentile ${pc(s.p95)}, peak ${pc(s.max)})`;
    const high = s.pctAboveHigh > 0 ? ` and was above ${t.high}% for ${pc(s.pctAboveHigh)} of the measurements` : ` and never went above ${t.high}%`;
    return `${stayed} ${tail}${high}.`;
}
