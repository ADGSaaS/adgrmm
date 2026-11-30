// lib/download-file.ts
//
// Downloads a file the API produces (a CSV or a PDF) through the person's own sign-in, and says in words what went wrong when it cannot.
import { apiUrl } from "@/lib/api";

export type Downloaded = { filename: string; truncated: boolean; note: string | null };

export async function downloadFile(path: string, fallbackName: string): Promise<Downloaded> {
    const res = await fetch(apiUrl(path), { credentials: "include" });
    if (!res.ok) {
        let message = `The download failed (${res.status}).`;
        try {
            const body = await res.json();
            if (body && typeof body.message === "string") message = body.message;
            else if (body && Array.isArray(body.message)) message = body.message.join(" ");
        } catch { /* keep the generic text */ }
        throw new Error(message);
    }
    const blob = await res.blob();
    const filename = /filename="([^"]+)"/.exec(res.headers.get("content-disposition") ?? "")?.[1] ?? fallbackName;
    const a = document.createElement("a");
    a.href = URL.createObjectURL(blob);
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(a.href), 10_000);
    return { filename, truncated: res.headers.get("x-export-truncated") === "true", note: res.headers.get("x-export-note") };
}
