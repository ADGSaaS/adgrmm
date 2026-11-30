"use client";

// The assets of one site of a customer that have no agent (firewalls, switches, access points, printers, UPS units ...). Devices with an agent are
// listed by the device table above, so they are not repeated here. Hidden for a person without the assets right, and when another system owns assets.
import * as React from "react";
import Link from "next/link";
import { Boxes } from "lucide-react";
import { itdocs, type Asset } from "@/lib/itdocs-api";
import { useMe } from "@/lib/use-me";
import { hasPerm } from "@/lib/permissions";

const KIND_TEXT: Record<string, string> = {
    computer: "Computer", server: "Server", firewall: "Firewall", router: "Router", switch: "Switch", access_point: "Access point", network: "Network device", printer: "Printer",
    ups: "UPS", storage: "Storage", camera: "Camera", phone: "Desk phone", mobile: "Phone or tablet", licence: "Licence", domain: "Domain", certificate: "Certificate", other: "Other",
};

/** `siteId` is the site's id, or "none" for the customer's assets that are at no site. */
export function SiteAssets({ clientId, siteId }: { clientId: string; siteId: string }) {
    const { permissions } = useMe();
    const allowed = hasPerm(permissions, ["assets.read"]);
    const [items, setItems] = React.useState<Asset[] | null>(null);
    const [hidden, setHidden] = React.useState(false);

    React.useEffect(() => {
        if (!allowed) return;
        let stale = false;
        setItems(null);
        itdocs.assets({ clientId, siteId, agentless: "true" })
            .then((r) => { if (!stale) setItems(r.items); })
            // assets are managed elsewhere (409) or not reachable: the section is simply not offered
            .catch(() => { if (!stale) setHidden(true); });
        return () => { stale = true; };
    }, [allowed, clientId, siteId]);

    if (!allowed || hidden || items === null) return null;
    if (items.length === 0 && siteId === "none") return null;
    return (
        <div className="mt-2 border-t px-2 pt-3" data-testid="site-assets">
            <div className="flex items-center justify-between gap-2 px-2 pb-2">
                <h3 className="text-sm font-medium">Assets without an agent <span className="font-normal text-muted-foreground">({items.length})</span></h3>
                <Link href={`/assets?customer=${encodeURIComponent(clientId)}${siteId !== "none" ? `&site=${encodeURIComponent(siteId)}` : ""}`} className="text-xs text-primary hover:underline">Open in Assets</Link>
            </div>
            {items.length === 0 ? (
                <p className="px-2 pb-3 text-sm text-muted-foreground">Nothing recorded at this site yet. Add firewalls, switches, printers and the like under Assets.</p>
            ) : (
                <ul className="divide-y text-sm">
                    {items.map((a) => (
                        <li key={a.id} className="flex flex-wrap items-baseline gap-x-3 gap-y-0.5 px-2 py-1.5">
                            <Boxes className="h-3.5 w-3.5 shrink-0 translate-y-0.5 text-muted-foreground" aria-hidden="true" />
                            <Link href={`/assets?asset=${encodeURIComponent(a.id)}`} className="font-medium hover:underline">{a.name}</Link>
                            <span className="text-xs text-muted-foreground">{[KIND_TEXT[a.kind] ?? a.kind, a.ipAddress, a.location].filter(Boolean).join(" · ")}</span>
                        </li>
                    ))}
                </ul>
            )}
        </div>
    );
}
