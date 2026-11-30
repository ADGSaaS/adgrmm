// lib/itdocs-api.ts
import { jfetch } from "@/lib/api";

export type AssetKind = "computer" | "server" | "firewall" | "router" | "switch" | "access_point" | "network" | "printer" | "ups" | "storage" | "camera" | "phone" | "mobile" | "licence" | "domain" | "certificate" | "other";

export type Asset = {
    id: string;
    client: { id: string; name: string };
    /** The site of that customer the asset is at, when it has one. */
    site: { id: string; name: string } | null;
    deviceId: string | null;
    name: string;
    kind: AssetKind;
    manufacturer: string | null;
    model: string | null;
    serialNumber: string | null;
    location: string | null;
    ipAddress: string | null;
    macAddress: string | null;
    firmware: string | null;
    purchaseDate: string | null;
    expiresAt: string | null;
    notes: string | null;
    details: { os?: string | null; cpu?: string | null; ram?: string | null; ip?: string | null; mac?: string | null };
    source: "manual" | "agent" | "discovery" | "snmp";
    lastSyncedAt: string | null;
};

export type ExpiringItem = { type: "asset"; id: string; name: string; kind: string; client: string; expiresAt: string };

export type LinkType = "ticket" | "device" | "asset";
export type EntityLink = { linkId: string; type: LinkType; id: string; label: string };

const query = (params: Record<string, string | undefined>) => {
    const sp = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) sp.set(k, v);
    const text = sp.toString();
    return text ? `?${text}` : "";
};

export const itdocs = {
    assets: (params: { clientId?: string; siteId?: string; kind?: string; q?: string; agentless?: string }) => jfetch<{ items: Asset[] }>(`/api/docs/assets${query(params)}`),
    saveAsset: (id: string | null, body: Record<string, unknown>) => jfetch<{ id: string }>(id ? `/api/docs/assets/${id}` : "/api/docs/assets", { method: id ? "PUT" : "POST", body }),
    /** The path of the CSV of the list (same filters), to download with downloadFile(). */
    exportAssetsPath: (params: { clientId?: string; siteId?: string; kind?: string; q?: string; agentless?: string }) => `/api/docs/assets/export${query(params)}`,
    deleteAsset: (id: string) => jfetch(`/api/docs/assets/${id}`, { method: "DELETE" }),
    syncAssets: () => jfetch<{ created: number; updated: number }>("/api/docs/assets/sync", { method: "POST", body: {} }),

    expiring: (days: number) => jfetch<{ items: ExpiringItem[] }>(`/api/docs/expiring?days=${days}`),

    links: (type: LinkType, id: string) => jfetch<{ items: EntityLink[] }>(`/api/docs/links?type=${type}&id=${id}`),
    targets: (type: LinkType, q: string) => jfetch<{ items: Array<{ id: string; label: string }> }>(`/api/docs/link-targets?type=${type}&q=${encodeURIComponent(q)}`),
    addLink: (body: { fromType: LinkType; fromId: string; toType: LinkType; toId: string }) => jfetch("/api/docs/links", { method: "POST", body }),
    removeLink: (id: string) => jfetch(`/api/docs/links/${id}`, { method: "DELETE" }),
};
