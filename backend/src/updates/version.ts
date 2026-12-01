// backend/src/updates/version.ts
//
// Version numbers for the update checker. Pure: no files, no network. Only x.y.z releases count; a tag with a suffix
// (1.4.0-rc1, 1.4.0-beta.2) is a prerelease and is never offered. An install running a prerelease is offered the
// stable release of the same number (1.4.0 is newer than 1.4.0-rc1).
import * as fs from "node:fs";
import * as path from "node:path";

export type Semver = { major: number; minor: number; patch: number; pre: string | null };

const SEMVER = /^v?(\d{1,9})\.(\d{1,9})\.(\d{1,9})(?:-([0-9A-Za-z][0-9A-Za-z.-]{0,63}))?(?:\+[0-9A-Za-z.-]{1,64})?$/;

/** The same shape the root helper accepts for a target version. */
export const STABLE_VERSION_RE = /^[0-9]+\.[0-9]+\.[0-9]+$/;

export function parseSemver(input: unknown): Semver | null {
    if (typeof input !== "string") return null;
    const m = SEMVER.exec(input.trim());
    if (!m) return null;
    return { major: Number(m[1]), minor: Number(m[2]), patch: Number(m[3]), pre: m[4] ?? null };
}

export const isStable = (v: Semver | null): v is Semver => !!v && v.pre === null;

/** -1, 0 or 1 by major, minor, patch. A prerelease sorts before the release it leads up to. Null when either cannot be read. */
export function compareVersions(a: unknown, b: unknown): -1 | 0 | 1 | null {
    const x = parseSemver(a), y = parseSemver(b);
    if (!x || !y) return null;
    for (const k of ["major", "minor", "patch"] as const) {
        if (x[k] !== y[k]) return x[k] < y[k] ? -1 : 1;
    }
    if (x.pre === y.pre) return 0;
    if (x.pre === null) return 1;
    if (y.pre === null) return -1;
    return x.pre < y.pre ? -1 : 1;
}

/** Whether `latest` is a stable release that is strictly newer than `current`. A downgrade or the same version is never offered. */
export function isUpgrade(current: unknown, latest: unknown): boolean {
    if (!isStable(parseSemver(latest))) return false;
    return compareVersions(latest, current) === 1;
}

export type UpgradeScope = "patch" | "minor" | "all";

/** Whether the step from `current` to `latest` is allowed by the automatic upgrade's scope. */
export function withinScope(current: unknown, latest: unknown, scope: UpgradeScope): boolean {
    const c = parseSemver(current), l = parseSemver(latest);
    if (!c || !isStable(l) || !isUpgrade(current, latest)) return false;
    if (scope === "all") return true;
    if (scope === "minor") return l.major === c.major;
    return l.major === c.major && l.minor === c.minor;
}

/** The highest stable version in a list of version strings, or null. */
export function highestStable(versions: string[]): string | null {
    let best: string | null = null;
    for (const v of versions) {
        if (!isStable(parseSemver(v))) continue;
        const clean = v.trim().replace(/^v/, "");
        if (best === null || compareVersions(clean, best) === 1) best = clean;
    }
    return best;
}

/**
 * The version of the running server. The installer ships a VERSION file next to the program (the folder above the backend in
 * a native install, /app in the container). Without one (a development checkout) the package version is used and
 * `official` is false: such a run is never offered an upgrade it could not perform anyway.
 */
export function installedVersion(cwd = process.cwd(), env: NodeJS.ProcessEnv = process.env): { version: string; official: boolean } {
    const fromEnv = String(env.ADG_INSTALLED_VERSION ?? "").trim();
    if (parseSemver(fromEnv)) return { version: fromEnv.replace(/^v/, ""), official: true };
    for (const candidate of [path.join(cwd, "VERSION"), path.join(cwd, "..", "VERSION")]) {
        try {
            const text = fs.readFileSync(candidate, "utf8").trim();
            if (parseSemver(text)) return { version: text.replace(/^v/, ""), official: true };
        } catch { /* try the next place */ }
    }
    try {
        const pkg = JSON.parse(fs.readFileSync(path.join(cwd, "package.json"), "utf8"));
        if (parseSemver(pkg?.version)) return { version: String(pkg.version), official: false };
    } catch { /* no package.json */ }
    return { version: "0.0.0", official: false };
}
