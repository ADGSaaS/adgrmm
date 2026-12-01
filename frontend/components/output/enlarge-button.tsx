"use client";

// components/output/enlarge-button.tsx
// "Enlarge": opens the output in its own browser window (see output-viewer.tsx).
import * as React from "react";
import { Maximize2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { openOutputWindow, outputUrl, type OutputSource } from "@/lib/script-output";

export default function EnlargeButton({ source, className, label = "Enlarge" }: { source: OutputSource; className?: string; label?: string }) {
    const [blocked, setBlocked] = React.useState(false);
    return (
        <span className="inline-flex items-center gap-2">
            <Button
                type="button"
                variant="outline"
                size="sm"
                className={className ?? "h-7 gap-1 text-xs"}
                data-testid="enlarge-output"
                title="Open the output in its own window (a new tab on a phone)"
                onClick={(e) => { e.stopPropagation(); setBlocked(!openOutputWindow(source)); }}
            >
                <Maximize2 className="h-3.5 w-3.5" aria-hidden="true" />
                {label}
            </Button>
            {blocked ? <span role="alert" className="text-xs text-destructive">Your browser blocked the window. Allow pop-ups for this site and try again, or <a className="underline" href={outputUrl(source)}>open it in this tab</a>.</span> : null}
        </span>
    );
}
