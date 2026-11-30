"use client";

// The output window (opened with window.open from "Enlarge"): its own minimal route, no sidebar, just the output.
import * as React from "react";
import { useSearchParams } from "next/navigation";
import OutputViewer from "@/components/output/output-viewer";
import { sourceFromParams } from "@/lib/script-output";

function Inner() {
    const sp = useSearchParams();
    const source = React.useMemo(() => sourceFromParams(new URLSearchParams(sp.toString())), [sp]);
    if (!source) return <p className="p-6 text-sm text-muted-foreground">There is no output to show. Open it from a script run with the Enlarge button.</p>;
    return <OutputViewer source={source} />;
}

export default function OutputPage() {
    return (
        <React.Suspense fallback={<p className="p-6 text-sm text-muted-foreground">Loading…</p>}>
            <Inner />
        </React.Suspense>
    );
}
