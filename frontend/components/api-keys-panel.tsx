"use client";

// components/api-keys-panel.tsx
//
// API keys for /api/v1 (docs/API.md): make, list, rotate and revoke your own keys; administrators also see and revoke everyone's.
// A key is shown once, when it is made or rotated. After that only its id and settings are shown.
import * as React from "react";
import { Copy, KeyRound, RefreshCcw, Trash2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { fetchCustomers, jfetch, type CustomerClient } from "@/lib/api";
import { hasPerm } from "@/lib/permissions";
import { useMe } from "@/lib/use-me";

type Key = {
    id: string; keyId: string; name: string; scopes: string[]; scriptIds: string[] | null; customerIds: string[] | null; deviceIds: string[] | null;
    ipAllow: string[] | null; rateLimitPerMin: number; expiresAt: string | null; createdAt: string; lastUsedAt: string | null; lastUsedIp: string | null;
    useCount: number; revokedAt: string | null; status: "active" | "expired" | "revoked"; owner: { id: string; email?: string };
};
type ScopeInfo = { scope: string; label: string; requires: string };
type Made = Key & { token: string; oldKeyStopsAt?: string };

const errorText = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try {
        const j = JSON.parse(raw) as { message?: string | string[] };
        return Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw;
    } catch {
        return raw;
    }
};
const when = (iso: string | null) => (iso ? new Date(iso).toLocaleString() : "never");
const selectClass = "h-9 rounded-md border border-input bg-background px-2 text-sm";

function KeyRow({ k, mine, onRotate, onRevoke }: { k: Key; mine: boolean; onRotate?: () => void; onRevoke: () => void }) {
    const tone = k.status === "active" ? "bg-emerald-500/15 text-emerald-700 dark:text-emerald-300" : "bg-muted text-muted-foreground";
    return (
        <li className="grid gap-2 rounded-lg border p-3 text-sm" data-testid="api-key-row">
            <div className="flex flex-wrap items-center gap-2">
                <span className="min-w-0 flex-1 basis-40 truncate font-medium">{k.name}</span>
                <span className={`rounded px-1.5 py-0.5 text-xs capitalize ${tone}`}>{k.status}</span>
                {k.status === "active" ? (
                    <>
                        {mine && onRotate ? <Button type="button" variant="outline" size="sm" className="h-7 gap-1 text-xs" onClick={onRotate}><RefreshCcw className="h-3 w-3" aria-hidden="true" />Rotate</Button> : null}
                        <Button type="button" variant="outline" size="sm" className="h-7 gap-1 text-xs" onClick={onRevoke}><Trash2 className="h-3 w-3" aria-hidden="true" />Revoke</Button>
                    </>
                ) : null}
            </div>
            <code className="break-all text-xs text-muted-foreground">{k.keyId}_••••••••</code>
            <div className="grid gap-0.5 text-xs text-muted-foreground">
                {!mine && k.owner.email ? <span>Owner: {k.owner.email}</span> : null}
                <span>Scopes: {k.scopes.join(", ")}</span>
                <span>
                    {k.scriptIds ? `${k.scriptIds.length} script${k.scriptIds.length === 1 ? "" : "s"} only · ` : "All scripts · "}
                    {k.customerIds ? `${k.customerIds.length} customer${k.customerIds.length === 1 ? "" : "s"} only · ` : ""}
                    {k.deviceIds ? `${k.deviceIds.length} device${k.deviceIds.length === 1 ? "" : "s"} only · ` : ""}
                    {k.ipAllow?.length ? `From ${k.ipAllow.join(", ")} only · ` : "Any address · "}
                    {k.rateLimitPerMin} calls/min
                </span>
                <span>Created {when(k.createdAt)} · Expires {k.expiresAt ? when(k.expiresAt) : "never"}</span>
                <span>Last used {when(k.lastUsedAt)}{k.lastUsedIp ? ` from ${k.lastUsedIp}` : ""} · {k.useCount.toLocaleString()} calls</span>
            </div>
        </li>
    );
}

export default function ApiKeysPanel() {
    const { permissions } = useMe();
    const canOwn = hasPerm(permissions, "apikeys.own");
    const isAdmin = hasPerm(permissions, "apikeys.admin");
    const [keys, setKeys] = React.useState<Key[] | null>(null);
    const [scopes, setScopes] = React.useState<ScopeInfo[]>([]);
    const [all, setAll] = React.useState<Key[] | null>(null);
    const [error, setError] = React.useState<string | null>(null);
    const [creating, setCreating] = React.useState(false);
    const [made, setMade] = React.useState<Made | null>(null);
    const [rotating, setRotating] = React.useState<Key | null>(null);
    const [grace, setGrace] = React.useState(0);
    const [revoking, setRevoking] = React.useState<{ key: Key; admin: boolean } | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [copied, setCopied] = React.useState(false);

    const load = React.useCallback(async () => {
        try {
            if (canOwn) {
                const r = await jfetch<{ items: Key[]; scopes: ScopeInfo[] }>("/api/users/me/api-keys");
                setKeys(r.items);
                setScopes(r.scopes);
            }
            if (isAdmin) setAll((await jfetch<{ items: Key[] }>("/api/admin/api-keys")).items);
            setError(null);
        } catch (e) {
            setError(errorText(e));
        }
    }, [canOwn, isAdmin]);
    React.useEffect(() => { void load(); }, [load]);

    const doRotate = async () => {
        if (!rotating) return;
        setBusy(true);
        try {
            setMade(await jfetch<Made>(`/api/users/me/api-keys/${rotating.id}/rotate`, { method: "POST", body: { graceMinutes: grace } }));
            setRotating(null);
            await load();
        } catch (e) { setError(errorText(e)); setRotating(null); } finally { setBusy(false); }
    };
    const doRevoke = async () => {
        if (!revoking) return;
        setBusy(true);
        try {
            await jfetch(revoking.admin ? `/api/admin/api-keys/${revoking.key.id}/revoke` : `/api/users/me/api-keys/${revoking.key.id}/revoke`, { method: "POST", body: {} });
            setRevoking(null);
            await load();
        } catch (e) { setError(errorText(e)); setRevoking(null); } finally { setBusy(false); }
    };
    const copy = async (text: string) => {
        try { await navigator.clipboard.writeText(text); setCopied(true); setTimeout(() => setCopied(false), 1500); } catch { /* the browser refused */ }
    };

    if (!canOwn && !isAdmin) {
        return <Card><CardHeader><CardTitle>API keys</CardTitle><CardDescription>You do not have the right to make API keys. Ask an administrator for &quot;Create and manage own API keys&quot;.</CardDescription></CardHeader></Card>;
    }

    return (
        <div className="space-y-4" data-testid="api-keys-panel">
            {canOwn ? (
                <Card>
                    <CardHeader>
                        <div className="flex flex-wrap items-center gap-2">
                            <div className="min-w-0 flex-1 basis-60">
                                <CardTitle>API keys</CardTitle>
                                <CardDescription>
                                    For programs outside ADG RMM that call <code>/api/v1</code> (for example to show a message on a user&apos;s PC). A key acts as you and can never do more than you can. It is shown once. See <code>docs/API.md</code> for examples.
                                </CardDescription>
                            </div>
                            <Button type="button" className="gap-1.5" onClick={() => setCreating(true)}><KeyRound className="h-4 w-4" aria-hidden="true" />New API key</Button>
                        </div>
                    </CardHeader>
                    <CardContent className="space-y-2">
                        {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                        {keys === null ? <p className="text-sm text-muted-foreground">Loading…</p> : keys.length === 0 ? <p className="text-sm text-muted-foreground">You have no API keys yet.</p> : (
                            <ul className="grid gap-2">
                                {keys.map((k) => <KeyRow key={k.id} k={k} mine onRotate={() => { setGrace(0); setRotating(k); }} onRevoke={() => setRevoking({ key: k, admin: false })} />)}
                            </ul>
                        )}
                    </CardContent>
                </Card>
            ) : null}

            {isAdmin ? (
                <Card>
                    <CardHeader>
                        <CardTitle>All API keys</CardTitle>
                        <CardDescription>Every key in this installation, never the secrets. You can revoke any of them.</CardDescription>
                    </CardHeader>
                    <CardContent>
                        {all === null ? <p className="text-sm text-muted-foreground">Loading…</p> : all.length === 0 ? <p className="text-sm text-muted-foreground">Nobody has made a key.</p> : (
                            <ul className="grid gap-2">{all.map((k) => <KeyRow key={k.id} k={k} mine={false} onRevoke={() => setRevoking({ key: k, admin: true })} />)}</ul>
                        )}
                    </CardContent>
                </Card>
            ) : null}

            {creating ? <CreateDialog scopes={scopes} onClose={() => setCreating(false)} onMade={(m) => { setCreating(false); setMade(m); void load(); }} /> : null}

            <Dialog open={!!made} onOpenChange={(o) => !o && setMade(null)}>
                <DialogContent className="max-w-xl" data-testid="key-shown-once">
                    <DialogHeader>
                        <DialogTitle>Copy your API key now</DialogTitle>
                        <DialogDescription>This is the only time it is shown. Only a hash is kept, so a lost key cannot be recovered: make a new one.</DialogDescription>
                    </DialogHeader>
                    {made ? (
                        <div className="space-y-3">
                            <div className="flex items-start gap-2">
                                <code className="min-w-0 flex-1 break-all rounded border bg-muted/40 p-2 text-xs" data-testid="new-key">{made.token}</code>
                                <Button type="button" variant="outline" size="sm" className="gap-1" onClick={() => void copy(made.token)}><Copy className="h-3.5 w-3.5" aria-hidden="true" />{copied ? "Copied" : "Copy"}</Button>
                            </div>
                            {made.oldKeyStopsAt ? <p className="text-xs text-muted-foreground">The old key stops {made.oldKeyStopsAt === "now" ? "now" : `at ${when(made.oldKeyStopsAt)}`}.</p> : null}
                            <p className="text-xs text-muted-foreground">Send it as <code>Authorization: Bearer &lt;key&gt;</code>. Keep it out of scripts you share and out of source control.</p>
                        </div>
                    ) : null}
                    <DialogFooter><Button type="button" onClick={() => setMade(null)}>I have copied it</Button></DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={!!rotating} onOpenChange={(o) => !o && setRotating(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Rotate {rotating?.name}</DialogTitle>
                        <DialogDescription>Makes a new key with the same settings and a new secret. The old key stops at once, or after a grace period so the program using it can be switched over.</DialogDescription>
                    </DialogHeader>
                    <div className="grid gap-1">
                        <Label htmlFor="grace" className="text-xs">Keep the old key working for</Label>
                        <select id="grace" className={selectClass} value={grace} onChange={(e) => setGrace(Number(e.target.value))}>
                            <option value={0}>Not at all (stop it now)</option>
                            <option value={15}>15 minutes</option>
                            <option value={60}>1 hour</option>
                            <option value={1440}>24 hours</option>
                        </select>
                    </div>
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => setRotating(null)}>Cancel</Button>
                        <Button type="button" disabled={busy} onClick={() => void doRotate()}>{busy ? "Rotating…" : "Rotate"}</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            <Dialog open={!!revoking} onOpenChange={(o) => !o && setRevoking(null)}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Revoke {revoking?.key.name}?</DialogTitle>
                        <DialogDescription>Anything using this key stops working immediately. This cannot be undone.</DialogDescription>
                    </DialogHeader>
                    <DialogFooter>
                        <Button type="button" variant="outline" onClick={() => setRevoking(null)}>Cancel</Button>
                        <Button type="button" variant="destructive" disabled={busy} onClick={() => void doRevoke()}>{busy ? "Revoking…" : "Revoke"}</Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>
        </div>
    );
}

function CreateDialog({ scopes, onClose, onMade }: { scopes: ScopeInfo[]; onClose: () => void; onMade: (m: Made) => void }) {
    const { permissions } = useMe();
    const [name, setName] = React.useState("");
    const [picked, setPicked] = React.useState<string[]>([]);
    const [expiry, setExpiry] = React.useState("never");
    const [ips, setIps] = React.useState("");
    const [rate, setRate] = React.useState(60);
    const [scripts, setScripts] = React.useState<Array<{ id: string; name: string }>>([]);
    const [scriptIds, setScriptIds] = React.useState<string[]>([]);
    const [customers, setCustomers] = React.useState<CustomerClient[]>([]);
    const [customerIds, setCustomerIds] = React.useState<string[]>([]);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);

    React.useEffect(() => {
        void jfetch<{ items: Array<{ id: string; name: string }> }>("/api/scripts").then((r) => setScripts(r.items)).catch(() => setScripts([]));
        void fetchCustomers().then(setCustomers).catch(() => setCustomers([]));
    }, []);

    const toggle = (list: string[], set: (v: string[]) => void, id: string) => set(list.includes(id) ? list.filter((x) => x !== id) : [...list, id]);

    const submit = async () => {
        setBusy(true);
        setError(null);
        try {
            const days = expiry === "never" ? 0 : Number(expiry);
            const made = await jfetch<Made>("/api/users/me/api-keys", {
                method: "POST",
                body: {
                    name: name.trim(),
                    scopes: picked,
                    ...(scriptIds.length ? { scriptIds } : {}),
                    ...(customerIds.length ? { customerIds } : {}),
                    ...(ips.trim() ? { ipAllow: ips.split(/[\s,]+/).filter(Boolean) } : {}),
                    ...(days ? { expiresAt: new Date(Date.now() + days * 86_400_000).toISOString() } : {}),
                    rateLimitPerMin: rate,
                },
            });
            onMade(made);
        } catch (e) {
            setError(errorText(e));
        } finally {
            setBusy(false);
        }
    };

    return (
        <Dialog open onOpenChange={(o) => !o && onClose()}>
            <DialogContent className="max-h-[90dvh] max-w-xl overflow-y-auto" data-testid="create-key">
                <DialogHeader>
                    <DialogTitle>New API key</DialogTitle>
                    <DialogDescription>The key acts as you. Give it only what the program using it needs.</DialogDescription>
                </DialogHeader>
                <div className="grid gap-4">
                    <div className="grid gap-1">
                        <Label htmlFor="key-name" className="text-xs">Name</Label>
                        <Input id="key-name" maxLength={120} placeholder="For example: Helpdesk app toast popups" value={name} onChange={(e) => setName(e.target.value)} />
                    </div>
                    <fieldset className="grid gap-1.5">
                        <legend className="text-xs font-medium">Scopes</legend>
                        {scopes.map((s) => {
                            const held = hasPerm(permissions, s.requires);
                            return (
                                <label key={s.scope} className={`flex items-start gap-2 text-sm ${held ? "" : "opacity-50"}`}>
                                    <input type="checkbox" className="mt-1" disabled={!held} checked={picked.includes(s.scope)} onChange={() => toggle(picked, setPicked, s.scope)} />
                                    <span><code>{s.scope}</code> <span className="text-muted-foreground">{s.label}{held ? "" : ` (you do not hold ${s.requires})`}</span></span>
                                </label>
                            );
                        })}
                    </fieldset>
                    <div className="grid gap-1">
                        <Label className="text-xs">Only these scripts (none ticked: all)</Label>
                        <div className="max-h-32 overflow-auto rounded-md border p-2">
                            {scripts.length === 0 ? <p className="text-xs text-muted-foreground">No scripts.</p> : scripts.map((s) => (
                                <label key={s.id} className="flex items-center gap-2 py-0.5 text-sm"><input type="checkbox" checked={scriptIds.includes(s.id)} onChange={() => toggle(scriptIds, setScriptIds, s.id)} />{s.name}</label>
                            ))}
                        </div>
                    </div>
                    <div className="grid gap-1">
                        <Label className="text-xs">Only these customers&apos; devices (none ticked: all you can see)</Label>
                        <div className="max-h-32 overflow-auto rounded-md border p-2">
                            {customers.length === 0 ? <p className="text-xs text-muted-foreground">No customers.</p> : customers.map((c) => (
                                <label key={c.id} className="flex items-center gap-2 py-0.5 text-sm"><input type="checkbox" checked={customerIds.includes(c.id)} onChange={() => toggle(customerIds, setCustomerIds, c.id)} />{c.name}</label>
                            ))}
                        </div>
                    </div>
                    <div className="grid gap-1">
                        <Label htmlFor="key-ips" className="text-xs">Only from these addresses (optional, comma or space separated; ranges like 203.0.113.0/24 work)</Label>
                        <Input id="key-ips" value={ips} onChange={(e) => setIps(e.target.value)} placeholder="203.0.113.7, 198.51.100.0/24" />
                    </div>
                    <div className="flex flex-wrap gap-4">
                        <div className="grid gap-1">
                            <Label htmlFor="key-exp" className="text-xs">Expires</Label>
                            <select id="key-exp" className={selectClass} value={expiry} onChange={(e) => setExpiry(e.target.value)}>
                                <option value="never">Never</option><option value="30">In 30 days</option><option value="90">In 90 days</option><option value="365">In a year</option>
                            </select>
                        </div>
                        <div className="grid gap-1">
                            <Label htmlFor="key-rate" className="text-xs">Calls per minute</Label>
                            <Input id="key-rate" type="number" min={1} max={1000} className="h-9 w-28" value={rate} onChange={(e) => setRate(Number(e.target.value))} />
                        </div>
                    </div>
                    {error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
                </div>
                <DialogFooter>
                    <Button type="button" variant="outline" onClick={onClose}>Cancel</Button>
                    <Button type="button" disabled={busy || !name.trim() || picked.length === 0} onClick={() => void submit()}>{busy ? "Creating…" : "Create key"}</Button>
                </DialogFooter>
            </DialogContent>
        </Dialog>
    );
}
