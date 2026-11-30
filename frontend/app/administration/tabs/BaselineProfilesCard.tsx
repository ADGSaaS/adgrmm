"use client";

// Administration > Security > Security baseline profiles. Which baseline a device is judged against: one choice for the whole install, and
// an optional different choice per customer. "MSP hygiene" is the default and behaves exactly as before; the other profiles are read-only
// checks of Windows settings. Custom profiles can be imported as JSON (see docs/security-baselines.md).
import * as React from "react";
import { ListChecks } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { jfetch } from "@/lib/api";
import type { ToastFn } from "../types";

type Entry = { key: string; name: string; description: string; version: number; builtin: boolean; custom: boolean; default: boolean; checks: number | null; notice: string | null };
type Assignments = { global: string; customers: Array<{ id: string; name: string; profile: string | null }> };

const messageOf = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try { const j = JSON.parse(raw) as { message?: string | string[]; problems?: string[] }; return [Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw, ...(j.problems ?? [])].join(" "); } catch { return raw; }
};
const selectClass = "h-9 rounded-md border border-input bg-background px-2 text-sm";

export default function BaselineProfilesCard({ push }: { push: ToastFn }) {
    const [profiles, setProfiles] = React.useState<Entry[] | null>(null);
    const [assign, setAssign] = React.useState<Assignments | null>(null);
    const [importText, setImportText] = React.useState("");
    const [importError, setImportError] = React.useState<string | null>(null);
    const [busy, setBusy] = React.useState(false);

    const load = React.useCallback(async () => {
        try {
            const [p, a] = await Promise.all([jfetch<{ items: Entry[] }>("/api/security/profiles"), jfetch<Assignments>("/api/security/profile-assignments")]);
            setProfiles(p.items); setAssign(a);
        } catch (e) { push({ title: "Could not load baseline profiles", desc: messageOf(e), kind: "destructive" }); }
    }, [push]);
    React.useEffect(() => { void load(); }, [load]);

    if (!profiles || !assign) return <div className="p-4 text-sm text-muted-foreground">Loading…</div>;
    const nameOf = (k: string) => profiles.find((p) => p.key === k)?.name ?? k;

    async function choose(scope: "global" | "customer", profile: string | null, customerId?: string) {
        setBusy(true);
        try { setAssign(await jfetch<Assignments>("/api/security/profile-assignments", { method: "PUT", body: { scope, profile, ...(customerId ? { customerId } : {}) } })); push({ title: "Baseline choice saved", kind: "success" }); }
        catch (e) { push({ title: "Could not save", desc: messageOf(e), kind: "destructive" }); }
        finally { setBusy(false); }
    }
    async function doImport() {
        setImportError(null); setBusy(true);
        try {
            let body: unknown;
            try { body = JSON.parse(importText); } catch { setImportError("That is not valid JSON."); return; }
            await jfetch("/api/security/profiles/import", { method: "POST", body });
            setImportText(""); push({ title: "Profile imported", kind: "success" }); await load();
        } catch (e) { setImportError(messageOf(e)); }
        finally { setBusy(false); }
    }
    async function remove(key: string) {
        if (!window.confirm(`Remove the profile "${nameOf(key)}"? Customers that use it go back to the global choice.`)) return;
        try { await jfetch(`/api/security/profiles/${encodeURIComponent(key)}`, { method: "DELETE" }); push({ title: "Profile removed", kind: "success" }); await load(); }
        catch (e) { push({ title: "Could not remove it", desc: messageOf(e), kind: "destructive" }); }
    }

    return (
        <section className="grid gap-4 rounded-xl border border-border/70 bg-card p-5 shadow-sm" aria-label="Security baseline profiles">
            <div>
                <h3 className="flex items-center gap-2 text-base font-semibold"><ListChecks className="h-4 w-4" aria-hidden /> Security baseline profiles</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                    The baseline a Windows device&apos;s Security tab is judged against. <b>MSP hygiene</b> is the default and is unchanged. The other profiles read Windows settings (registry,
                    local security policy, audit policy, services, firewall, features) and never change them. Pick one for everyone, and a different one for particular customers.
                    Results are kept per profile, so scores stay comparable. Every change is audited.
                </p>
            </div>

            <div className="grid gap-2">
                <div className="grid gap-1 sm:max-w-md">
                    <Label htmlFor="bp-global" className="text-sm">Profile for all customers</Label>
                    <select id="bp-global" className={selectClass} value={assign.global} disabled={busy} onChange={(e) => void choose("global", e.target.value)}>
                        {profiles.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
                    </select>
                </div>
                {profiles.filter((p) => p.notice).map((p) => <p key={p.key} className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-xs" data-testid={`bp-notice-${p.key}`}><b>{p.name}:</b> {p.notice}</p>)}
            </div>

            <div className="grid gap-2">
                <div className="text-sm font-medium">Per customer</div>
                {assign.customers.length === 0 ? <p className="text-xs text-muted-foreground">No customers yet.</p> : (
                    <div className="max-h-72 overflow-auto rounded-md border">
                        <table className="w-full text-left text-sm">
                            <thead className="bg-muted/40 text-xs"><tr><th className="px-3 py-1.5">Customer</th><th className="px-3 py-1.5">Profile</th></tr></thead>
                            <tbody>
                                {assign.customers.map((c) => (
                                    <tr key={c.id} className="border-t">
                                        <td className="px-3 py-1.5">{c.name}</td>
                                        <td className="px-3 py-1.5">
                                            <select aria-label={`Profile for ${c.name}`} className={selectClass} value={c.profile ?? ""} disabled={busy} onChange={(e) => void choose("customer", e.target.value || null, c.id)}>
                                                <option value="">Same as all customers ({nameOf(assign.global)})</option>
                                                {profiles.map((p) => <option key={p.key} value={p.key}>{p.name}</option>)}
                                            </select>
                                        </td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>

            <div className="grid gap-2 border-t pt-4">
                <div className="text-sm font-medium">Available profiles</div>
                <ul className="grid gap-2 text-sm">
                    {profiles.map((p) => (
                        <li key={p.key} className="flex flex-wrap items-start justify-between gap-2 rounded-md border p-2">
                            <div className="min-w-0"><div className="font-medium">{p.name} <span className="text-xs font-normal text-muted-foreground">version {p.version}{p.checks ? `, ${p.checks} checks` : ""}{p.custom ? ", imported" : ""}</span></div><p className="text-xs text-muted-foreground">{p.description}</p></div>
                            {p.custom ? <Button size="sm" variant="outline" onClick={() => void remove(p.key)}>Remove</Button> : null}
                        </li>
                    ))}
                </ul>
            </div>

            <div className="grid gap-2 border-t pt-4">
                <div className="text-sm font-medium">Import a profile</div>
                <p className="text-xs text-muted-foreground">Paste a profile as JSON. A profile can only name the fixed kinds of read-only checks; it cannot carry commands. Importing the same key again needs a higher version number.</p>
                <Textarea aria-label="Profile JSON" rows={5} value={importText} onChange={(e) => { setImportText(e.target.value); setImportError(null); }} spellCheck={false} className="font-mono text-xs" placeholder='{ "key": "acme-minimum", "name": "Acme minimum", "description": "...", "version": 1, "checks": [ ... ] }' />
                {importError ? <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-sm text-destructive">{importError}</p> : null}
                <div><Button size="sm" onClick={() => void doImport()} disabled={busy || !importText.trim()}>Import profile</Button></div>
            </div>
        </section>
    );
}
