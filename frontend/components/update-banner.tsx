"use client";
// The "upgrade available" banner at the top of the console and the dot on the Administration entry. Both render nothing for people who may not
// manage the system, and in the demo.
import * as React from "react";
import Link from "next/link";
import { ArrowUpCircle, X } from "lucide-react";
import { useUpdateBanner } from "@/lib/updates";

const TARGET = "/administration?tab=updates";

export function UpdateBanner() {
    const { banner, dismiss } = useUpdateBanner();
    if (!banner || !banner.show || !banner.latest) return null;
    const next = banner.latest.version;
    return (
        <div role="status" className="flex items-start gap-2 border-b border-sky-500/40 bg-sky-500/10 px-4 py-2 text-sm" data-testid="update-banner">
            <ArrowUpCircle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
            <p className="min-w-0 flex-1 break-words">
                {banner.upgrading ? (
                    <>An upgrade of ADG RMM to {next} is in progress. <Link href={TARGET} className="font-medium underline underline-offset-2">See how it is going</Link></>
                ) : (
                    <>
                        ADG RMM {next} is available. You are on {banner.current}.{" "}
                        <Link href={TARGET} className="font-medium underline underline-offset-2">See what is new</Link>
                        {banner.canUpgrade ? <>{" / "}<Link href={TARGET} className="font-medium underline underline-offset-2">Upgrade</Link></> : null}
                    </>
                )}
            </p>
            <button type="button" aria-label="Dismiss until the next version" className="shrink-0 rounded p-0.5 hover:bg-foreground/10" onClick={() => void dismiss()}>
                <X className="h-4 w-4" aria-hidden="true" />
            </button>
        </div>
    );
}

/** A small dot for the corner of an icon or a menu entry, while an upgrade is available. Nothing otherwise. */
export function UpdateDot({ className = "" }: { className?: string }) {
    const { banner } = useUpdateBanner();
    if (!banner || !banner.available) return null;
    const label = `ADG RMM ${banner.latest?.version ?? ""} is available`;
    return <span role="img" aria-label={label} title={label} data-testid="update-dot" className={`inline-block h-2.5 w-2.5 rounded-full bg-sky-500 ring-2 ring-background ${className}`} />;
}
