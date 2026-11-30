"use client";

// components/test-device-toggle.tsx
// The "Test device" switch on a device's page. A device flagged here is the only kind the script editor's "Test on device" may run an unsaved
// script on. Everyone sees the state; only people with the right to flag test devices can change it.
import * as React from "react";
import { jfetch } from "@/lib/api";
import { hasPerm } from "@/lib/permissions";
import { useMe } from "@/lib/use-me";

export default function TestDeviceToggle({ deviceId, value, onChanged }: { deviceId: string; value: boolean; onChanged?: () => void }) {
    const { permissions } = useMe();
    const canChange = hasPerm(permissions, "scripts.test.manage");
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    const change = async (enabled: boolean) => {
        setBusy(true);
        setError(null);
        try {
            await jfetch("/api/scripts/test-devices", { method: "POST", body: { deviceIds: [deviceId], enabled } });
            onChanged?.();
        } catch (e) {
            setError(e instanceof Error ? e.message : "Could not change it.");
        } finally {
            setBusy(false);
        }
    };

    return (
        <span className="flex min-w-0 flex-col items-end gap-1" data-testid="test-device-toggle">
            <label className="flex items-center gap-2 text-foreground">
                <input type="checkbox" checked={value} disabled={!canChange || busy} onChange={(e) => void change(e.target.checked)} aria-label="Test device" />
                {value ? "Yes: unsaved scripts may be tested here" : "No"}
            </label>
            {error ? <span role="alert" className="text-xs text-destructive">{error}</span> : null}
        </span>
    );
}
