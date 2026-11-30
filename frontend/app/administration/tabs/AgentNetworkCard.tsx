"use client";

// Administration > Security > Agent network. Which networks agents may reach this server from. It applies to agent traffic only
// (enrolling, check-ins, updates, tray, agent WebSockets); staff sign-in has its own list above. Off by default; Log only shows what
// would be refused before anything is.
import * as React from "react";
import { Network } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { apiUrl, jfetch } from "@/lib/api";
import type { ToastFn } from "../types";

type Mode = "off" | "log" | "enforce";
type ProxyMode = "legacy" | "none" | "private" | "list";
type Refusal = { id: string; address: string; family: string; method: string | null; path: string | null; deviceId: string | null; deviceName: string | null; reason: string; enforced: boolean; count: number; firstAt: string; lastAt: string };
type View = {
    mode: Mode; allowlist: string; proxyMode: ProxyMode; trustedProxies: string; cloudflareHeader: boolean;
    env: { ignored: boolean; proxyPinned: boolean };
    yourIp: string | null;
    connection: { peer: string | null; forwardedFor: string | null; cfConnectingIp: string | null };
    counts: { refusedLast24h: number; wouldRefuseLast24h: number };
    refusals: Refusal[];
};
type Lockout = { message: string; blocked: Array<{ deviceId: string | null; name: string; address: string }>; unknown: Array<{ deviceId: string | null; name: string }>; covered: number };
type TestResult = { address: string; inList: boolean; mode: Mode; wouldBeRefused: boolean; wouldBeLogged: boolean; matching: string[] };

const messageOf = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try { const j = JSON.parse(raw) as { message?: string | string[] }; return Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw; } catch { return raw; }
};

const MODES: Array<{ id: Mode; title: string; text: string }> = [
    { id: "off", title: "Off", text: "Agents may connect from any address. This is how it has always worked." },
    { id: "log", title: "Log only (recommended first step)", text: "Nothing is refused. Agents that connect from outside the list are recorded below, so you can check the list before enforcing it." },
    { id: "enforce", title: "Enforce", text: "Agent requests from outside the list get a plain 403 and are recorded. Staff are never affected." },
];

const PROXIES: Array<{ id: ProxyMode; title: string; text: string }> = [
    { id: "legacy", title: "Unchanged (older behaviour)", text: "Believes X-Forwarded-For and CF-Connecting-IP from anyone. Fine for logs; NOT accepted for Enforce, because anyone who reaches the server directly could claim an allowed address." },
    { id: "none", title: "No proxy", text: "The server is reached directly. Headers are ignored and the connecting address is used." },
    { id: "private", title: "Proxy on the same host or private network", text: "Nginx Proxy Manager, Docker, a load balancer on a private address. Headers are believed only when the connection comes from a private address; the client is the first address no proxy of yours vouches for." },
    { id: "list", title: "Only the proxies I list", text: "Headers are believed only from the proxy addresses listed below. The strictest choice." },
];

const FAMILY: Record<string, string> = { enroll: "Enrolling", "check-in": "Check-in", update: "Update / download", tray: "Tray", websocket: "WebSocket" };
const ago = (iso: string) => new Date(iso).toLocaleString();

export default function AgentNetworkCard({ push }: { push: ToastFn }) {
    const [saved, setSaved] = React.useState<View | null>(null);
    const [form, setForm] = React.useState<Pick<View, "mode" | "allowlist" | "proxyMode" | "trustedProxies" | "cloudflareHeader"> | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [lockout, setLockout] = React.useState<Lockout | null>(null);
    const [probe, setProbe] = React.useState("");
    const [probeResult, setProbeResult] = React.useState<TestResult | null>(null);
    const [probeError, setProbeError] = React.useState<string | null>(null);

    const apply = (v: View) => { setSaved(v); setForm({ mode: v.mode, allowlist: v.allowlist, proxyMode: v.proxyMode, trustedProxies: v.trustedProxies, cloudflareHeader: v.cloudflareHeader }); };
    const load = React.useCallback(async () => {
        try { apply(await jfetch<View>("/api/admin/agent-network")); } catch (e) { push({ title: "Could not load the agent network settings", desc: messageOf(e), kind: "destructive" }); }
    }, [push]);
    React.useEffect(() => { void load(); }, [load]);

    if (!form || !saved) return <div className="p-4 text-sm text-muted-foreground">Loading…</div>;
    const set = <K extends keyof typeof form>(k: K, v: (typeof form)[K]) => { setError(null); setLockout(null); setForm((f) => (f ? { ...f, [k]: v } : f)); };
    const dirty = JSON.stringify(form) !== JSON.stringify({ mode: saved.mode, allowlist: saved.allowlist, proxyMode: saved.proxyMode, trustedProxies: saved.trustedProxies, cloudflareHeader: saved.cloudflareHeader });

    async function save(confirmLockout = false) {
        if (!form) return;
        setBusy(true); setError(null);
        try {
            // A direct fetch: the 409 lockout warning carries the list of devices, which jfetch's error text would drop.
            const res = await fetch(apiUrl("/api/admin/agent-network"), {
                method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...form, ...(confirmLockout ? { confirmLockout: true } : {}) }),
            });
            const body = await res.json().catch(() => null);
            if (res.status === 409 && body?.code === "lockout_risk") { setLockout(body as Lockout); return; }
            if (!res.ok) { const m = typeof body?.message === "string" ? body.message : Array.isArray(body?.message) ? body.message.join(" ") : `Request failed: ${res.status}`; setError(m); push({ title: "Could not save", desc: m, kind: "destructive" }); return; }
            apply(body as View); setLockout(null);
            push({ title: "Agent network settings saved", kind: "success" });
        } catch (e) {
            const m = messageOf(e); setError(m); push({ title: "Could not save", desc: m, kind: "destructive" });
        } finally { setBusy(false); }
    }

    async function runTest() {
        setProbeError(null); setProbeResult(null);
        try { setProbeResult(await jfetch<TestResult>("/api/admin/agent-network/test", { method: "POST", body: { address: probe } })); } catch (e) { setProbeError(messageOf(e)); }
    }
    async function addAddress(address: string) {
        try { apply(await jfetch<View>("/api/admin/agent-network/allow", { method: "POST", body: { address } })); push({ title: `${address} added to the list`, kind: "success" }); } catch (e) { push({ title: "Could not add it", desc: messageOf(e), kind: "destructive" }); }
    }

    const listed = (a: string) => saved.allowlist.split(/\r?\n/).some((l) => l.replace(/#.*$/, "").trim() === a);
    const myIp = saved.yourIp;

    return (
        <section className="grid gap-4 rounded-xl border border-border/70 bg-card p-5 shadow-sm" aria-label="Agent network">
            <div>
                <h3 className="flex items-center gap-2 text-base font-semibold"><Network className="h-4 w-4" aria-hidden /> Agent network</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                    Limits which networks <b>agents</b> may reach this server from (enrolling, check-ins, updates and package downloads, the tray, agent WebSockets).
                    Use it when your managed devices only ever arrive from known addresses, for example a zero-trust service&apos;s egress addresses. It stops unmanaged devices using the agent API.
                    This is <b>not</b> the staff list above: staff sign-in has its own address list, owners are exempt from it, and nothing here affects staff or the console. Every change is audited.
                </p>
            </div>

            {saved.env.ignored ? <p role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-sm">ADG_IGNORE_AGENT_IP_ALLOWLIST is set on the server, so this list is not being applied.</p> : null}

            <fieldset className="grid gap-2">
                <legend className="mb-1 text-sm font-medium">Mode</legend>
                {MODES.map((m) => (
                    <label key={m.id} className="flex items-start gap-2 text-sm">
                        <input type="radio" name="agent-net-mode" className="mt-1 h-4 w-4 shrink-0 accent-primary" checked={form.mode === m.id} onChange={() => set("mode", m.id)} />
                        <span><span className="font-medium">{m.title}</span><span className="block text-xs text-muted-foreground">{m.text}</span></span>
                    </label>
                ))}
            </fieldset>

            <div className="grid gap-1">
                <Label htmlFor="agent-net-list" className="text-sm">Allowed networks</Label>
                <Textarea id="agent-net-list" rows={5} value={form.allowlist} onChange={(e) => set("allowlist", e.target.value)} spellCheck={false} className="font-mono text-xs"
                    placeholder={"One address or range per line, IPv4 or IPv6:\n203.0.113.7\n198.51.100.0/24\n2001:db8::/32   # comments start with #"} />
                <p className="text-xs text-muted-foreground">An empty list is never applied. Ranges that allow everyone (0.0.0.0/0) are refused.</p>
            </div>

            <fieldset className="grid gap-2">
                <legend className="mb-1 text-sm font-medium">How the server finds an agent&apos;s real address</legend>
                <p className="text-xs text-muted-foreground">Behind Nginx Proxy Manager or Cloudflare every request arrives from the proxy, which says who the client was in a header. A header is only believable when your own proxy wrote it, so tell the server which proxies to trust.</p>
                {PROXIES.map((m) => (
                    <label key={m.id} className="flex items-start gap-2 text-sm">
                        <input type="radio" name="agent-net-proxy" className="mt-1 h-4 w-4 shrink-0 accent-primary" checked={form.proxyMode === m.id} onChange={() => set("proxyMode", m.id)} disabled={saved.env.proxyPinned} />
                        <span><span className="font-medium">{m.title}</span><span className="block text-xs text-muted-foreground">{m.text}</span></span>
                    </label>
                ))}
                {saved.env.proxyPinned ? <p className="text-xs text-amber-700 dark:text-amber-400">ADG_TRUSTED_PROXIES is set on the server and overrides this choice.</p> : null}
                {form.proxyMode === "list" || form.proxyMode === "private" ? (
                    <div className="grid gap-1">
                        <Label htmlFor="agent-net-proxies" className="text-sm">{form.proxyMode === "list" ? "Trusted proxy addresses" : "Extra trusted proxy addresses (optional)"}</Label>
                        <Textarea id="agent-net-proxies" rows={3} value={form.trustedProxies} onChange={(e) => set("trustedProxies", e.target.value)} spellCheck={false} className="font-mono text-xs" placeholder={"10.0.0.5\n172.18.0.0/16"} />
                    </div>
                ) : null}
                {form.proxyMode !== "legacy" && form.proxyMode !== "none" ? (
                    <label className="flex items-start gap-2 text-sm">
                        <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 rounded border-input accent-primary" checked={form.cloudflareHeader} onChange={(e) => set("cloudflareHeader", e.target.checked)} />
                        <span>This server is behind Cloudflare <span className="block text-xs text-muted-foreground">Believe CF-Connecting-IP from a trusted proxy. Only turn this on when the firewall admits only Cloudflare and your proxy, so nobody can send that header directly.</span></span>
                    </label>
                ) : null}
                <p className="text-xs text-muted-foreground" data-testid="agent-net-connection">
                    This console request reached the server from <code className="rounded bg-muted px-1">{saved.connection.peer ?? "unknown"}</code>
                    {saved.connection.forwardedFor ? <> with X-Forwarded-For <code className="break-all rounded bg-muted px-1">{saved.connection.forwardedFor}</code></> : null}
                    {saved.connection.cfConnectingIp ? <> and CF-Connecting-IP <code className="rounded bg-muted px-1">{saved.connection.cfConnectingIp}</code></> : null}
                    ; under the saved setting your address is <code className="rounded bg-muted px-1">{myIp ?? "unknown"}</code>.
                    If that is your proxy&apos;s address rather than yours, the setting does not fit this install yet.
                </p>
            </fieldset>

            {lockout ? (
                <div role="alert" className="grid gap-2 rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm" data-testid="agent-net-lockout">
                    <p className="font-medium">{lockout.message}</p>
                    {lockout.blocked.length ? (
                        <div><p className="text-xs font-medium">Would be refused ({lockout.blocked.length}):</p>
                            <ul className="max-h-40 list-disc overflow-auto pl-5 text-xs">{lockout.blocked.map((d, i) => <li key={i}>{d.name} last seen from <code>{d.address}</code></li>)}</ul></div>
                    ) : null}
                    {lockout.unknown.length ? (
                        <div><p className="text-xs font-medium">No address recorded yet ({lockout.unknown.length}): run Log only for a while first.</p>
                            <ul className="max-h-32 list-disc overflow-auto pl-5 text-xs">{lockout.unknown.map((d, i) => <li key={i}>{d.name}</li>)}</ul></div>
                    ) : null}
                    <p className="text-xs">An agent that is refused cannot update itself either. To undo that from the server, set <code className="rounded bg-muted px-1">ADG_IGNORE_AGENT_IP_ALLOWLIST=1</code> and restart it.</p>
                    <div className="flex gap-2">
                        <Button size="sm" variant="destructive" disabled={busy} onClick={() => void save(true)}>Enforce anyway</Button>
                        <Button size="sm" variant="outline" onClick={() => setLockout(null)}>Cancel</Button>
                    </div>
                </div>
            ) : null}
            {error ? <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-sm text-destructive">{error}</p> : null}
            <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => void save()} disabled={busy || !dirty}>{busy ? "Saving…" : "Save agent network settings"}</Button>
                <Button size="sm" variant="outline" onClick={() => { apply(saved); setError(null); setLockout(null); }} disabled={busy || !dirty}>Discard changes</Button>
            </div>
            <p className="text-xs text-muted-foreground">
                Recovery: agents that are refused cannot reach the server, even to update. A server administrator can set <code className="rounded bg-muted px-1">ADG_IGNORE_AGENT_IP_ALLOWLIST=1</code> in the server&apos;s environment and restart it to ignore this list; the console and staff sign-in are never blocked by it.
            </p>

            <div className="grid gap-2 border-t pt-4">
                <div className="text-sm font-medium">Is this address allowed?</div>
                <div className="flex flex-wrap items-end gap-2">
                    <div className="grid gap-1"><Label htmlFor="agent-net-probe" className="text-xs">IP address</Label><Input id="agent-net-probe" value={probe} onChange={(e) => setProbe(e.target.value)} placeholder="203.0.113.9" spellCheck={false} className="w-56 font-mono text-xs" /></div>
                    <Button size="sm" variant="outline" onClick={() => void runTest()} disabled={!probe.trim()}>Check</Button>
                </div>
                <p className="text-xs text-muted-foreground">Checks the saved list, not unsaved edits.</p>
                {probeError ? <p role="alert" className="text-sm text-destructive">{probeError}</p> : null}
                {probeResult ? (
                    <p role="status" className="text-sm" data-testid="agent-net-probe-result">
                        <code>{probeResult.address}</code> is <b>{probeResult.inList ? "on" : "not on"}</b> the list{probeResult.matching.length ? ` (matches ${probeResult.matching.join(", ")})` : ""}.{" "}
                        {probeResult.mode === "off" ? "The list is off, so every address is accepted." : probeResult.wouldBeRefused ? "An agent from this address would be refused." : probeResult.wouldBeLogged ? "It would be accepted but recorded (log only)." : "An agent from this address is accepted."}
                    </p>
                ) : null}
            </div>

            <div className="grid gap-2 border-t pt-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="text-sm font-medium">{saved.mode === "log" ? "What would have been refused" : "Recent refusals"}</div>
                    <div className="text-xs text-muted-foreground">Last 24 hours: {saved.counts.refusedLast24h} refused, {saved.counts.wouldRefuseLast24h} would have been refused (log only)</div>
                </div>
                {saved.refusals.length === 0 ? <p className="rounded-md border border-dashed px-4 py-5 text-center text-sm text-muted-foreground">Nothing recorded.</p> : (
                    <div className="overflow-x-auto rounded-md border">
                        <table className="w-full min-w-[34rem] text-left text-xs">
                            <thead className="bg-muted/40"><tr><th className="px-2 py-1.5">Address</th><th className="px-2 py-1.5">Device</th><th className="px-2 py-1.5">What</th><th className="px-2 py-1.5">Last seen</th><th className="px-2 py-1.5">Count</th><th className="px-2 py-1.5"><span className="sr-only">Action</span></th></tr></thead>
                            <tbody>
                                {saved.refusals.map((r) => (
                                    <tr key={r.id} className="border-t align-top">
                                        <td className="px-2 py-1.5"><code>{r.address}</code><div className="text-muted-foreground">{r.enforced ? "Refused" : "Log only"}{r.reason === "address_unknown" ? " (address unreadable)" : ""}</div></td>
                                        <td className="px-2 py-1.5">{r.deviceName ?? <span className="text-muted-foreground">not identified</span>}</td>
                                        <td className="px-2 py-1.5">{FAMILY[r.family] ?? r.family}{r.path ? <div className="break-all text-muted-foreground">{r.path}</div> : null}</td>
                                        <td className="px-2 py-1.5 whitespace-nowrap">{ago(r.lastAt)}</td>
                                        <td className="px-2 py-1.5">{r.count}</td>
                                        <td className="px-2 py-1.5">{listed(r.address) ? <span className="text-muted-foreground">on the list</span> : <Button size="sm" variant="outline" onClick={() => void addAddress(r.address)}>Add this address</Button>}</td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                    </div>
                )}
            </div>
        </section>
    );
}
