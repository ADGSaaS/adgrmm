"use client";

// Account, API: real API keys for /api/v1 (see components/api-keys-panel.tsx). Keys save themselves, so this tab never has unsaved changes.
import * as React from "react";
import ApiKeysPanel from "@/components/api-keys-panel";

type Props = { onDirtyChange: (dirty: boolean) => void; saveHandleRef: (h: { submit: () => void }) => void };

export default function ApiTab({ onDirtyChange, saveHandleRef }: Props) {
    React.useEffect(() => { onDirtyChange(false); saveHandleRef({ submit: () => { } }); }, [onDirtyChange, saveHandleRef]);
    return <ApiKeysPanel />;
}
