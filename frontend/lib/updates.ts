"use client";
// "A new version of ADG RMM is available" (GET /api/admin/updates/banner). Only people who may see the system configuration ask; everyone
// else (ordinary technicians, the customer portal) never calls it and never sees anything. The answer is shared by the banner and the
// badge on the Administration entry.
import * as React from "react";
import { jfetch } from "@/lib/api";
import { useMe } from "@/lib/use-me";
import { hasPerm } from "@/lib/permissions";

export type UpdateBanner = {
    /** Managed updates: the provider upgrades this install; there is never a banner or a dot. */
    managed?: boolean;
    show: boolean;
    available: boolean;
    dismissed: boolean;
    upgrading: boolean;
    current: string;
    latest: { version: string; name: string; url: string | null } | null;
    canUpgrade: boolean;
};

const REFRESH_MS = 30 * 60_000;
const PUBLIC_PAGE = /^\/(login|forgot-password|pay|portal|survey|invite)(\/|$)/;

let current: UpdateBanner | null = null;
let loadedAt = 0;
let inflight: Promise<void> | null = null;
const listeners = new Set<() => void>();

async function load(force = false): Promise<void> {
    if (typeof window === "undefined" || PUBLIC_PAGE.test(window.location.pathname)) return;
    if (!force && Date.now() - loadedAt < REFRESH_MS) return;
    if (inflight) return inflight;
    inflight = jfetch<UpdateBanner>("/api/admin/updates/banner")
        .then((b) => { current = b && typeof b === "object" && !b.managed ? b : null; })
        .catch(() => { current = null; /* not allowed, demo, or the server is busy: show nothing */ })
        .finally(() => { loadedAt = Date.now(); inflight = null; listeners.forEach((l) => l()); });
    return inflight;
}

/** Ask again now (after a check or an upgrade). */
export function refreshUpdateBanner() { return load(true); }

export function useUpdateBanner(): { banner: UpdateBanner | null; dismiss: () => Promise<void> } {
    const { user } = useMe();
    const allowed = !!user && hasPerm(user.permissions, "settings.environment.read");
    const [, bump] = React.useReducer((n: number) => n + 1, 0);
    React.useEffect(() => {
        if (!allowed) return;
        listeners.add(bump);
        void load();
        const t = window.setInterval(() => void load(), REFRESH_MS);
        return () => { listeners.delete(bump); window.clearInterval(t); };
    }, [allowed]);
    const dismiss = React.useCallback(async () => {
        const v = current?.latest?.version;
        if (!v) return;
        if (current) current = { ...current, show: false, dismissed: true };
        listeners.forEach((l) => l());
        try { await jfetch("/api/admin/updates/dismiss", { method: "POST", body: { version: v } }); } catch { /* it comes back at the next look */ }
    }, []);
    return { banner: allowed ? current : null, dismiss };
}
