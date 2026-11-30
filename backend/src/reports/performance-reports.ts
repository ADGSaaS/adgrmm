// backend/src/reports/performance-reports.ts
//
// Performance history: how busy each device's CPU, memory and disks really were over a period, so "my computer is always slow" can be answered
// with numbers. One row per device and metric: minimum, average, median, 95th percentile, maximum, the share of measurements above a high level
// and at or under a normal level, and how much of the period has measurements at all. For one device it adds charts, the busiest moments, gaps
// where nothing was measured, and plain-language findings. Measurements are the built-in CPU, memory and disk checks, kept for the check-run
// retention (14 days by default), so a longer period is cut to that and the report says so.
import type { Built, EndpointReportsService, ReportDefinition, ReportInput } from "./endpoint-reports.service";
import type { Row } from "./report-view";
import { retentionDays } from "../checks/checks-retention.service";
import { loadPeaks, loadSeries, loadSlots, loadStats, type StatRow } from "../device-metrics/performance-data";
import { coveragePercent, DEFAULT_THRESHOLDS, findGaps, findingFor, periodWords, resolveWindow, verdictOf, type Thresholds } from "../device-metrics/performance-stats";

export type PerformanceKey = "performance-history";

export const PERFORMANCE_CATALOG: ReportDefinition[] = [
    {
        key: "performance-history",
        title: "Performance history",
        group: "Health",
        description: "How busy each device's CPU, memory and disks were over a period: minimum, average, median, 95th percentile and maximum, how often they were above a high level, and where nothing was measured. For one device it adds charts, the busiest moments and plain findings. Detailed measurements are kept for a limited time (14 days by default), and the report says what it could cover.",
        scoped: true,
        dated: true,
        params: [
            { key: "hours", label: "Look back this many hours (instead of dates)", type: "number", min: 1, max: 8784, help: "For example 24, 168 (7 days) or 336 (14 days). Leave empty to use the dates." },
            { key: "highPercent", label: "High level (%)", type: "number", default: 90, min: 50, max: 100, help: "The share of measurements above this is reported." },
            { key: "normalPercent", label: "Normal level (%)", type: "number", default: 60, min: 10, max: 95, help: "The share of measurements at or under this is reported." },
        ],
        permission: "devices.read",
    },
];

export const PERFORMANCE_BUILDERS: Record<PerformanceKey, (svc: EndpointReportsService, input: ReportInput) => Promise<Built>> = {
    "performance-history": performanceHistory,
};

const MAX_DEVICES = 500;
const r1 = (n: number) => Math.round(n * 10) / 10;
const METRIC_LABEL: Record<string, "CPU" | "Memory" | "Disk"> = { CPU: "CPU", MEMORY: "Memory", DISK: "Disk" };

function metricName(r: StatRow): string {
    return r.type === "CPU" ? "CPU busy" : r.type === "MEMORY" ? "Memory in use" : `Disk ${r.mount} used`;
}

async function performanceHistory(svc: EndpointReportsService, input: ReportInput): Promise<Built> {
    const high = svc.limit(input.highPercent, DEFAULT_THRESHOLDS.high, 50, 100);
    const normal = svc.limit(input.normalPercent, DEFAULT_THRESHOLDS.normal, 10, 95);
    const t: Thresholds = { high, normal };
    const now = new Date();
    const w = resolveWindow({ hours: input.hours, from: input.from, to: input.to }, now, retentionDays());

    const found = await svc.prisma.devices.findMany({
        where: { ...(await svc.deviceWhere(input)), agents: { isNot: null } },
        take: MAX_DEVICES + 1,
        orderBy: [{ sites: { clients: { name: "asc" } } }, { hostname: "asc" }],
        select: { id: true, hostname: true, alias: true, sites: { select: { name: true, clients: { select: { name: true } } } } },
    });
    const truncated = found.length > MAX_DEVICES;
    const devices = found.slice(0, MAX_DEVICES);
    const meta = new Map(devices.map((d) => [d.id, { name: d.alias || d.hostname, site: d.sites?.name ?? "", customer: d.sites?.clients.name ?? "" }]));
    const ids = devices.map((d) => d.id);
    const stats = await loadStats(svc.prisma, ids, w, t);
    const slots = await loadSlots(svc.prisma, ids, w);

    const order = (r: StatRow) => (r.type === "CPU" ? 0 : r.type === "MEMORY" ? 1 : 2);
    stats.sort((a, b) => (meta.get(a.deviceId)!.customer + meta.get(a.deviceId)!.name).localeCompare(meta.get(b.deviceId)!.customer + meta.get(b.deviceId)!.name) || order(a) - order(b) || a.mount.localeCompare(b.mount));
    const rows: Row[] = stats.map((r) => {
        const m = meta.get(r.deviceId)!;
        const s = r.stats;
        return {
            deviceId: r.deviceId, customer: m.customer, site: m.site, name: m.name, metric: metricName(r), samples: s.n,
            coverage: coveragePercent(slots.get(r.deviceId)?.length ?? 0, w.from, w.to),
            min: r1(s.min), average: r1(s.avg), median: r1(s.median), p95: r1(s.p95), max: r1(s.max),
            aboveHigh: r1(s.pctAboveHigh), underNormal: r1(s.pctAtOrUnderNormal), firstAt: r.firstAt.toISOString().slice(0, 16).replace("T", " "),
            result: verdictOf(s, t),
        };
    });
    // devices with an agent that sent nothing in the period are listed too, so silence is visible and not just missing
    const reported = new Set(stats.map((r) => r.deviceId));
    for (const d of devices) {
        if (reported.has(d.id)) continue;
        const m = meta.get(d.id)!;
        rows.push({ deviceId: d.id, customer: m.customer, site: m.site, name: m.name, metric: "No measurements", samples: 0, coverage: 0, min: null, average: null, median: null, p95: null, max: null, aboveHigh: null, underNormal: null, firstAt: null, result: "No data" });
    }

    const notes: string[] = [];
    const findings: string[] = [];
    const extraCharts: NonNullable<Built["extraCharts"]> = [];
    const words = periodWords(w);
    notes.push(`Period: ${w.from.toISOString().slice(0, 16).replace("T", " ")} to ${w.to.toISOString().slice(0, 16).replace("T", " ")} UTC. Memory and CPU are the share in use; disks are the share used (100 minus the free space the check reports). Percentages of measurements count each reading once; the agent measures about every 5 minutes.`);
    if (w.outside) notes.push(`Nothing is kept for that period: detailed measurements are kept for ${w.retentionDays} days.`);
    else if (w.clamped) notes.push(`You asked for ${w.requestedFrom.toISOString().slice(0, 10)} onward, but detailed measurements are only kept for ${w.retentionDays} days, so the report covers ${w.from.toISOString().slice(0, 10)} onward. Longer history exists only for availability and the lowest free disk space each day (see Availability and Disk space trend).`);
    if (truncated) notes.push(`Only the first ${MAX_DEVICES} devices are included. Narrow the customer or site for the rest.`);
    notes.push("Coverage is the share of 15 minute periods that have at least one measurement. A device that was off, asleep or without its agent leaves gaps; they are not counted as idle.");

    if (input.deviceId && devices.length === 1) {
        const id = devices[0].id;
        const own = stats.filter((r) => r.deviceId === id);
        for (const r of own) findings.push(findingFor(METRIC_LABEL[r.type], metricName(r), r.stats, t, words));
        if (!own.length) findings.push(`No CPU, memory or disk measurements were recorded for this device in ${words}.`);
        const peaks = await loadPeaks(svc.prisma, id, w);
        for (const r of own.filter((x) => x.type !== "DISK")) {
            const p = peaks.get(`${r.type}|`) ?? [];
            if (p.length) findings.push(`Highest ${r.type === "CPU" ? "CPU" : "memory"} readings: ${p.map((x) => `${x.v}% at ${x.t.slice(0, 16).replace("T", " ")} UTC`).join("; ")}.`);
        }
        const gaps = findGaps(slots.get(id) ?? [], w.to);
        if (gaps.length) {
            const shown = gaps.slice(0, 5).map((g) => `${g.from.slice(0, 16).replace("T", " ")} to ${g.ongoing ? "now" : g.to.slice(0, 16).replace("T", " ")} UTC (${g.hours} hours${g.ongoing ? ", still silent" : ""})`);
            findings.push(`No measurements for an hour or more: ${shown.join("; ")}${gaps.length > 5 ? `; and ${gaps.length - 5} more` : ""}. The device was probably off, asleep or offline then.`);
        }
        const series = await loadSeries(svc.prisma, id, w);
        for (const r of own) {
            const pts = series.get(`${r.type}|${r.mount}`) ?? [];
            if (pts.length < 2) continue;
            extraCharts.push({ key: `series-${r.type}-${r.mount}`, title: `${metricName(r)} (%)`, kind: "line", scale: "percent", threshold: high, data: pts.map((p) => ({ label: p.t.slice(0, 16).replace("T", " "), value: p.avg })), peaks: pts.map((p) => p.max) });
        }
    } else if (rows.length) {
        // many devices: say who stood out
        for (const [type, label] of [["CPU busy", "CPU"], ["Memory in use", "Memory"]] as const) {
            const hot = rows.filter((r) => r.metric === type && typeof r.aboveHigh === "number" && r.aboveHigh >= 5).sort((a, b) => Number(b.aboveHigh) - Number(a.aboveHigh));
            const total = rows.filter((r) => r.metric === type).length;
            if (total) findings.push(hot.length ? `${label} was above ${high}% for 5% or more of the measurements on ${hot.length} of ${total} devices, most on ${hot.slice(0, 5).map((r) => `${r.name} (${r.aboveHigh}%)`).join(", ")}.` : `${label} stayed under ${high}% for at least 95% of the measurements on all ${total} devices.`);
        }
        const full = rows.filter((r) => String(r.metric).startsWith("Disk") && Number(r.aboveHigh) >= 50);
        if (full.length) findings.push(`${full.length} ${full.length === 1 ? "disk was" : "disks were"} more than ${high}% full for most of the period: ${full.slice(0, 5).map((r) => `${r.name} ${String(r.metric).replace(" used", "")}`).join(", ")}.`);
    }
    const quiet = rows.filter((r) => r.result === "No data").length;
    if (quiet) findings.push(`${quiet} ${quiet === 1 ? "device sent" : "devices sent"} no measurements in ${words}.`);

    const count = (v: string) => rows.filter((r) => r.result === v).length;
    return {
        rows, truncated: false, notes, findings, extraCharts,
        period: { from: w.from.toISOString().slice(0, 10), to: new Date(w.to.getTime() - 1).toISOString().slice(0, 10) },
        params: { hours: input.hours ? Number(input.hours) : 0, highPercent: high, normalPercent: normal },
        columns: [
            { key: "deviceId", label: "Device id", internal: true },
            { key: "customer", label: "Customer", pdf: true, weight: 0.9 },
            { key: "site", label: "Site", visible: false },
            { key: "name", label: "Device", pdf: true },
            { key: "metric", label: "Measure", pdf: true, weight: 1.1 },
            { key: "samples", label: "Readings", type: "number", visible: false },
            { key: "coverage", label: "Data covers (%)", type: "percent", pdf: true, weight: 0.7 },
            { key: "min", label: "Min (%)", type: "number", pdf: true, weight: 0.5 },
            { key: "average", label: "Average (%)", type: "number", pdf: true, weight: 0.6 },
            { key: "median", label: "Median (%)", type: "number", pdf: true, weight: 0.6 },
            { key: "p95", label: "95th pct (%)", type: "number", pdf: true, weight: 0.6 },
            { key: "max", label: "Max (%)", type: "number", pdf: true, weight: 0.5 },
            { key: "aboveHigh", label: `Above ${high}% (of readings)`, type: "percent", pdf: true, weight: 0.8 },
            { key: "underNormal", label: `At or under ${normal}%`, type: "percent", pdf: true, weight: 0.8 },
            { key: "firstAt", label: "First reading (UTC)", visible: false },
            { key: "result", label: "Verdict", type: "status", pdf: true, weight: 0.9 },
        ],
        summarize: (r) => [
            { label: "Devices", value: new Set(r.map((x) => x.deviceId)).size },
            { label: "Often high", value: count("Often high") },
            { label: "Busy at times", value: count("Busy at times") },
            { label: "Healthy", value: count("Healthy") },
            { label: "No data", value: count("No data") },
        ],
        charts: [{ key: "result", title: "Verdict", kind: "donut", field: "result" }, { key: "metric", title: "By measure", kind: "bar", field: "metric" }],
    };
}
