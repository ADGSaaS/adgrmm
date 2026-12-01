"use client";

// Administration > Security > Network access. One list of allowed networks for the whole product, with scopes that say which kinds of traffic it applies
// to (agents, the console and its API, the customer portal, the public pages, WebSockets). Off by default; Log only shows what would be refused before
// anything is; Enforce refuses everything from outside the list with a plain 403. Built to be hard to lock yourself out with (see the notes on the screen).
import * as React from "react";
import { Network } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { apiUrl, jfetch } from "@/lib/api";
import { downloadFile } from "@/lib/download-file";
import type { ToastFn } from "../types";

type Mode = "off" | "log" | "enforce";
type ProxyMode = "legacy" | "none" | "private" | "list";
type Scope = "agents" | "web" | "portal" | "public" | "websockets";
type Entry = { cidr: string; label: string; group: string; note: string };
type Refusal = { id: string; address: string; scope: Scope; family: string; method: string | null; path: string | null; deviceId: string | null; deviceName: string | null; userEmail: string | null; reason: string; enforced: boolean; count: number; firstAt: string; lastAt: string };
type View = {
    mode: Mode; scopes: Record<Scope, boolean>; entries: Entry[]; emergencyList: string; monitoringList: string;
    proxyMode: ProxyMode; trustedProxies: string; cloudflareHeader: boolean;
    env: { ignored: boolean; agentIgnored: boolean; proxyPinned: boolean };
    yourIp: string | null; hostAddresses: string[]; legacyStaffList: { entries: number };
    connection: { peer: string | null; forwardedFor: string | null; cfConnectingIp: string | null };
    stats: Record<Scope, { refused: number; wouldRefuse: number }>; topAddresses: Array<{ address: string; count: number }>; droppedRefusals: number;
    counts: { refusedLast24h: number; wouldRefuseLast24h: number };
    refusals: Refusal[];
};
type Form = Pick<View, "mode" | "scopes" | "entries" | "emergencyList" | "monitoringList" | "proxyMode" | "trustedProxies" | "cloudflareHeader">;
type Report = {
    blocked: Array<{ deviceId: string | null; name: string; address: string }>; unknown: Array<{ deviceId: string | null; name: string }>; covered: number;
    staffBlocked: Array<{ address: string; users: string[]; sessions: number }>; staffCovered: number;
    self: { address: string | null; covered: boolean; exempt: "loopback" | "own" | "emergency" | null; suspicious: boolean };
};
type Lockout = Report & { message: string; needsSelfConfirm: boolean; needsConfirm: boolean };
type TestResult = {
    address: string; inList: boolean; mode: Mode; inEmergencyList: boolean; inMonitoringList: boolean; matching: string[];
    scopes: Array<{ scope: Scope; label: string; enabled: boolean; allowed: boolean; wouldBeLogged: boolean; exempt: string | null }>;
    health: { allowed: boolean; exempt: string | null }; administration: { allowed: boolean; exempt: string | null }; wouldBeRefused: boolean;
};

const messageOf = (e: unknown) => {
    const raw = e instanceof Error ? e.message : "Something went wrong.";
    try { const j = JSON.parse(raw) as { message?: string | string[] }; return Array.isArray(j.message) ? j.message.join(" ") : j.message ?? raw; } catch { return raw; }
};

const MODES: Array<{ id: Mode; title: string; text: string }> = [
    { id: "off", title: "Off", text: "Nothing is limited by address. This is how it has always worked." },
    { id: "log", title: "Log only (recommended first step)", text: "Nothing is refused. Requests from outside the list are recorded below, so you can see exactly what would be cut off before it is." },
    { id: "enforce", title: "Enforce", text: "Requests from outside the list, in the ticked scopes, get a plain 403 and are recorded. Owners are not exempt." },
];

const SCOPES: Array<{ id: Scope; title: string; text: string }> = [
    { id: "agents", title: "Agents", text: "Enrolling, check-ins, updates and package downloads, the tray, and the agents' WebSockets." },
    { id: "web", title: "Web console and API", text: "Every page of the console and every API call by signed-in staff and API keys." },
    { id: "portal", title: "Customer portal", text: "The portal pages and the portal's API." },
    { id: "public", title: "Public pages", text: "The sign-in page and sign-in calls, static files, branding, the pages customers open from an emailed link, and the health check." },
    { id: "websockets", title: "WebSockets", text: "The console's live connection and the remote console, shell and desktop sessions." },
];
const SCOPE_NAME: Record<Scope, string> = { agents: "Agents", web: "Web console and API", portal: "Customer portal", public: "Public pages", websockets: "WebSockets" };

const PROXIES: Array<{ id: ProxyMode; title: string; text: string }> = [
    { id: "legacy", title: "Unchanged (older behaviour)", text: "Believes X-Forwarded-For and CF-Connecting-IP from anyone. Fine for logs; NOT accepted for Enforce, because anyone who reaches the server directly could claim an allowed address." },
    { id: "none", title: "No proxy", text: "The server is reached directly. Headers are ignored and the connecting address is used." },
    { id: "private", title: "Proxy on the same host or private network", text: "Caddy, Nginx Proxy Manager, Docker, a load balancer on a private address. Headers are believed only when the connection comes from a private address; the client is the first address from the right that none of your proxies vouches for." },
    { id: "list", title: "Only the proxies I list", text: "Headers are believed only from the proxy addresses listed below (include every hop: the proxy, the router in front of the web app, the web app). The strictest choice." },
];

const KIND: Record<string, string> = { enroll: "Enrolling", "check-in": "Check-in", update: "Update / download", tray: "Tray", websocket: "WebSocket" };
const when = (iso: string) => new Date(iso).toLocaleString();
const formOf = (v: View): Form => ({ mode: v.mode, scopes: { ...v.scopes }, entries: v.entries.map((e) => ({ ...e })), emergencyList: v.emergencyList, monitoringList: v.monitoringList, proxyMode: v.proxyMode, trustedProxies: v.trustedProxies, cloudflareHeader: v.cloudflareHeader });
const lines = (t: string) => t.split(/\r?\n/).map((l) => l.replace(/#.*$/, "").trim()).filter(Boolean);

function LockoutReport({ r, title }: { r: Report; title?: string }) {
    return (
        <div className="grid gap-2 text-xs">
            {title ? <p className="text-sm font-medium">{title}</p> : null}
            <p>Your address: <code className="rounded bg-muted px-1">{r.self.address ?? "unknown"}</code>{" "}
                {r.self.covered ? "is on the list." : r.self.exempt === "emergency" ? "is an emergency address (you keep the Administration > Security area)." : r.self.suspicious ? "looks like this server itself: the proxy setting hides your real address." : "is NOT on the list."}</p>
            {r.blocked.length ? (
                <div><p className="font-medium">Agents that would be refused ({r.blocked.length}):</p>
                    <ul className="max-h-36 list-disc overflow-auto pl-5">{r.blocked.map((d, i) => <li key={i}>{d.name} last seen from <code>{d.address}</code></li>)}</ul></div>
            ) : null}
            {r.unknown.length ? (
                <div><p className="font-medium">Agents with no address recorded yet ({r.unknown.length}): run Log only for a while first.</p>
                    <ul className="max-h-28 list-disc overflow-auto pl-5">{r.unknown.map((d, i) => <li key={i}>{d.name}</li>)}</ul></div>
            ) : null}
            {r.staffBlocked.length ? (
                <div><p className="font-medium">Staff addresses signed in from recently that would be refused ({r.staffBlocked.length}):</p>
                    <ul className="max-h-36 list-disc overflow-auto pl-5">{r.staffBlocked.map((s, i) => <li key={i}><code>{s.address}</code> ({s.users.join(", ") || "unknown"}; {s.sessions} session{s.sessions === 1 ? "" : "s"})</li>)}</ul></div>
            ) : null}
            {!r.blocked.length && !r.unknown.length && !r.staffBlocked.length ? <p>No recently seen agent or staff address would be refused ({r.covered} agent(s) and {r.staffCovered} staff address(es) are covered).</p> : null}
        </div>
    );
}

export default function NetworkAccessCard({ push }: { push: ToastFn }) {
    const [saved, setSaved] = React.useState<View | null>(null);
    const [form, setForm] = React.useState<Form | null>(null);
    const [busy, setBusy] = React.useState(false);
    const [error, setError] = React.useState<string | null>(null);
    const [lockout, setLockout] = React.useState<Lockout | null>(null);
    const [ackSelf, setAckSelf] = React.useState(false);
    const [ackOthers, setAckOthers] = React.useState(false);
    const [preview, setPreview] = React.useState<Report | null>(null);
    const [paste, setPaste] = React.useState("");
    const [pasteGroup, setPasteGroup] = React.useState("");
    const [pasteErrors, setPasteErrors] = React.useState<string[]>([]);
    const [probe, setProbe] = React.useState("");
    const [probeResult, setProbeResult] = React.useState<TestResult | null>(null);
    const [probeError, setProbeError] = React.useState<string | null>(null);
    const [scopeFilter, setScopeFilter] = React.useState<"all" | Scope>("all");

    const apply = (v: View) => { setSaved(v); setForm(formOf(v)); };
    const load = React.useCallback(async () => {
        try { apply(await jfetch<View>("/api/admin/network-access")); } catch (e) { push({ title: "Could not load the network access settings", desc: messageOf(e), kind: "destructive" }); }
    }, [push]);
    React.useEffect(() => { void load(); }, [load]);

    if (!form || !saved) return <div className="p-4 text-sm text-muted-foreground">Loading…</div>;
    const set = <K extends keyof Form>(k: K, v: Form[K]) => { setError(null); setLockout(null); setPreview(null); setForm((f) => (f ? { ...f, [k]: v } : f)); };
    const dirty = JSON.stringify(form) !== JSON.stringify(formOf(saved));
    const setEntry = (i: number, patch: Partial<Entry>) => set("entries", form.entries.map((e, j) => (j === i ? { ...e, ...patch } : e)));
    const myIp = saved.yourIp;
    const mineListed = !!myIp && form.entries.some((e) => e.cidr.split("/")[0] === myIp);
    const groups = Array.from(new Set(form.entries.map((e) => e.group))).filter(Boolean);

    async function save(confirm = false) {
        if (!form) return;
        setBusy(true); setError(null);
        try {
            // A direct fetch: the 409 lockout warning carries lists (agents, staff) which jfetch's error text would drop.
            const res = await fetch(apiUrl("/api/admin/network-access"), {
                method: "PUT", credentials: "include", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...form, ...(confirm ? { confirmLockout: ackOthers, confirmSelfLockout: ackSelf } : {}) }),
            });
            const body = await res.json().catch(() => null);
            if (res.status === 409 && body?.code === "lockout_risk") { setLockout(body as Lockout); return; }
            if (!res.ok) { const m = typeof body?.message === "string" ? body.message : Array.isArray(body?.message) ? body.message.join(" ") : `Request failed: ${res.status}`; setError(m); push({ title: "Could not save", desc: m, kind: "destructive" }); return; }
            apply(body as View); setLockout(null); setAckSelf(false); setAckOthers(false); setPreview(null);
            push({ title: "Network access settings saved", kind: "success" });
        } catch (e) {
            const m = messageOf(e); setError(m); push({ title: "Could not save", desc: m, kind: "destructive" });
        } finally { setBusy(false); }
    }

    async function runPreview() {
        setError(null);
        try { const r = await jfetch<{ report: Report }>("/api/admin/network-access/preview", { method: "POST", body: { ...form, mode: "enforce" } }); setPreview(r.report); } catch (e) { setError(messageOf(e)); }
    }
    async function runParse() {
        setPasteErrors([]);
        try {
            const r = await jfetch<{ entries: Entry[]; errors: Array<{ line: number; text: string; error: string }> }>("/api/admin/network-access/parse", { method: "POST", body: { text: paste, group: pasteGroup } });
            setPasteErrors(r.errors.map((x) => `Line ${x.line} (${x.text}): ${x.error}`));
            if (r.entries.length) { set("entries", [...form!.entries, ...r.entries]); if (!r.errors.length) setPaste(""); }
        } catch (e) { setPasteErrors([messageOf(e)]); }
    }
    async function runTest() {
        setProbeError(null); setProbeResult(null);
        try { setProbeResult(await jfetch<TestResult>("/api/admin/network-access/test", { method: "POST", body: { address: probe } })); } catch (e) { setProbeError(messageOf(e)); }
    }
    async function addAddress(address: string, to: "main" | "emergency" | "monitoring" = "main") {
        try { apply(await jfetch<View>("/api/admin/network-access/allow", { method: "POST", body: { address, to } })); push({ title: `${address} added`, kind: "success" }); } catch (e) { push({ title: "Could not add it", desc: messageOf(e), kind: "destructive" }); }
    }
    async function importStaff() {
        try { apply(await jfetch<View>("/api/admin/network-access/import-staff-list", { method: "POST" })); push({ title: "Staff sign-in addresses imported", kind: "success" }); } catch (e) { push({ title: "Could not import", desc: messageOf(e), kind: "destructive" }); }
    }

    const onMain = (a: string) => saved.entries.some((e) => e.cidr.split("/")[0] === a && !e.cidr.includes("/"));
    const rows = saved.refusals.filter((r) => scopeFilter === "all" || r.scope === scopeFilter);
    const anyOn = form.mode !== "off";

    return (
        <section className="grid gap-4 rounded-xl border border-border/70 bg-card p-5 shadow-sm" aria-label="Network access">
            <div>
                <h3 className="flex items-center gap-2 text-base font-semibold"><Network className="h-4 w-4" aria-hidden /> Network access</h3>
                <p className="mt-1 text-xs text-muted-foreground">
                    One list of the networks allowed to reach this server, for the whole product: the agents, the console and its API, the customer portal, the sign-in page and the WebSockets.
                    Use it when your people and machines only ever arrive from known addresses, for example the egress addresses of a zero-trust service such as Microsoft Entra Global Secure Access.
                    Choose which kinds of traffic it applies to with the scope boxes. The list admits the <b>network</b>, not a person: everyone still signs in, and an agent still needs its token.
                    If the egress addresses are shared by other organizations (Microsoft&apos;s are), the list keeps the general internet out but not their users. Every change is audited.
                </p>
            </div>

            {saved.env.ignored ? <p role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-sm" data-testid="net-env-ignored">ADG_IGNORE_NETWORK_ALLOWLIST is set on the server, so this list is not being applied to anything. Unset it and restart the server to apply the list.</p> : null}
            {saved.env.agentIgnored && !saved.env.ignored ? <p role="status" className="rounded-md border border-amber-500/40 bg-amber-500/10 p-2 text-sm">ADG_IGNORE_AGENT_IP_ALLOWLIST is set on the server, so the Agents scope is not being applied.</p> : null}

            <fieldset className="grid gap-2">
                <legend className="mb-1 text-sm font-medium">Mode</legend>
                {MODES.map((m) => (
                    <label key={m.id} className="flex items-start gap-2 text-sm">
                        <input type="radio" name="net-mode" className="mt-1 h-4 w-4 shrink-0 accent-primary" checked={form.mode === m.id} onChange={() => set("mode", m.id)} />
                        <span><span className="font-medium">{m.title}</span><span className="block text-xs text-muted-foreground">{m.text}</span></span>
                    </label>
                ))}
            </fieldset>

            <fieldset className="grid gap-2">
                <legend className="mb-1 text-sm font-medium">What it applies to</legend>
                {SCOPES.map((s) => (
                    <label key={s.id} className="flex items-start gap-2 text-sm">
                        <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 rounded border-input accent-primary" checked={form.scopes[s.id]} onChange={(e) => set("scopes", { ...form.scopes, [s.id]: e.target.checked })} />
                        <span><span className="font-medium">{s.title}</span><span className="block text-xs text-muted-foreground">{s.text}</span></span>
                    </label>
                ))}
                {!anyOn ? <p className="text-xs text-muted-foreground">The boxes take effect once the mode is Log only or Enforce.</p> : null}
            </fieldset>

            <div className="grid gap-2">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="text-sm font-medium">Allowed networks <span className="font-normal text-muted-foreground">({form.entries.length})</span></div>
                    <div className="flex flex-wrap gap-2">
                        {myIp && !mineListed ? <Button type="button" size="sm" variant="outline" onClick={() => set("entries", [...form.entries, { cidr: myIp, label: "My address", group: "", note: "" }])}>Add my address ({myIp})</Button> : null}
                        <Button type="button" size="sm" variant="outline" onClick={() => set("entries", [...form.entries, { cidr: "", label: "", group: groups[0] ?? "", note: "" }])}>Add a row</Button>
                    </div>
                </div>
                {form.entries.length === 0 ? <p className="rounded-md border border-dashed px-4 py-4 text-center text-sm text-muted-foreground">Nothing listed. An empty list is never applied.</p> : (
                    <div className="overflow-x-auto rounded-md border">
                        <table className="w-full min-w-[44rem] text-left text-xs">
                            <thead className="bg-muted/40"><tr><th className="px-2 py-1.5">Address or range</th><th className="px-2 py-1.5">Label</th><th className="px-2 py-1.5">Group</th><th className="px-2 py-1.5">Note</th><th className="px-2 py-1.5"><span className="sr-only">Remove</span></th></tr></thead>
                            <tbody>
                                {form.entries.map((e, i) => (
                                    <tr key={i} className="border-t align-top">
                                        <td className="px-1 py-1"><Input aria-label={`Address ${i + 1}`} value={e.cidr} onChange={(ev) => setEntry(i, { cidr: ev.target.value })} spellCheck={false} className="h-8 w-44 font-mono text-xs" placeholder="203.0.113.0/24" /></td>
                                        <td className="px-1 py-1"><Input aria-label={`Label ${i + 1}`} value={e.label} maxLength={80} onChange={(ev) => setEntry(i, { label: ev.target.value })} className="h-8 text-xs" /></td>
                                        <td className="px-1 py-1"><Input aria-label={`Group ${i + 1}`} value={e.group} maxLength={60} list="net-groups" onChange={(ev) => setEntry(i, { group: ev.target.value })} className="h-8 text-xs" /></td>
                                        <td className="px-1 py-1"><Input aria-label={`Note ${i + 1}`} value={e.note} maxLength={200} onChange={(ev) => setEntry(i, { note: ev.target.value })} className="h-8 text-xs" /></td>
                                        <td className="px-1 py-1"><Button type="button" size="sm" variant="ghost" aria-label={`Remove row ${i + 1}`} onClick={() => set("entries", form.entries.filter((_, j) => j !== i))}>Remove</Button></td>
                                    </tr>
                                ))}
                            </tbody>
                        </table>
                        <datalist id="net-groups">{groups.map((g) => <option key={g} value={g} />)}</datalist>
                    </div>
                )}
                <div className="grid gap-1 rounded-md border bg-muted/20 p-3">
                    <Label htmlFor="net-paste" className="text-sm">Paste many at once</Label>
                    <Textarea id="net-paste" rows={4} value={paste} onChange={(e) => setPaste(e.target.value)} spellCheck={false} className="font-mono text-xs"
                        placeholder={"One address or range per line (IPv4 or IPv6); a # comment becomes the label:\n203.0.113.0/24   # Head office\n2001:db8::/32"} />
                    <div className="flex flex-wrap items-end gap-2">
                        <div className="grid gap-1"><Label htmlFor="net-paste-group" className="text-xs">Group for these rows</Label><Input id="net-paste-group" value={pasteGroup} maxLength={60} onChange={(e) => setPasteGroup(e.target.value)} placeholder="Global Secure Access egress" className="h-8 w-64 text-xs" /></div>
                        <Button type="button" size="sm" variant="outline" disabled={!paste.trim()} onClick={() => void runParse()}>Add these rows</Button>
                    </div>
                    {pasteErrors.length ? <ul role="alert" className="list-disc pl-5 text-xs text-destructive">{pasteErrors.map((m, i) => <li key={i}>{m}</li>)}</ul> : null}
                    <p className="text-xs text-muted-foreground">
                        Microsoft publishes the Global Secure Access egress ranges on its points-of-presence page; paste the current list here (they change, so check it now and then).
                        Rows are added to the table above and only take effect when you save. Ranges that allow everyone (0.0.0.0/0) are refused.
                    </p>
                </div>
            </div>

            <div className="grid gap-3 sm:grid-cols-2">
                <div className="grid gap-1">
                    <Label htmlFor="net-emergency" className="text-sm">Emergency addresses (optional)</Label>
                    <Textarea id="net-emergency" rows={3} value={form.emergencyList} onChange={(e) => set("emergencyList", e.target.value)} spellCheck={false} className="font-mono text-xs" placeholder={"203.0.113.50   # an administrator's office"} />
                    <p className="text-xs text-muted-foreground">Always allowed to sign in and reach <b>Administration &gt; Security</b> (this screen), and nothing else, so a wrong list can be fixed from here.</p>
                </div>
                <div className="grid gap-1">
                    <Label htmlFor="net-monitoring" className="text-sm">Monitoring addresses (optional)</Label>
                    <Textarea id="net-monitoring" rows={3} value={form.monitoringList} onChange={(e) => set("monitoringList", e.target.value)} spellCheck={false} className="font-mono text-xs" placeholder={"198.51.100.20   # uptime monitor"} />
                    <p className="text-xs text-muted-foreground">Allowed to reach the health check (<code>/healthz</code>) only.</p>
                </div>
            </div>
            <p className="text-xs text-muted-foreground" data-testid="net-always">
                Always allowed, whatever the list says: this server itself ({["127.0.0.1", "::1", ...saved.hostAddresses.filter((a) => a !== "127.0.0.1" && a !== "::1")].slice(0, 6).join(", ")}{saved.hostAddresses.length > 5 ? ", …" : ""}),
                and the web app&apos;s own calls to the API. Webhooks from outside services (for example a payment provider) come from addresses you must list, or untick Public pages.
            </p>

            <fieldset className="grid gap-2">
                <legend className="mb-1 text-sm font-medium">How the server finds a client&apos;s real address</legend>
                <p className="text-xs text-muted-foreground">Behind Caddy, Nginx Proxy Manager or Cloudflare every request arrives from the proxy, which says who the client was in a header. A header is only believable when your own proxy wrote it, so tell the server which proxies to trust. The web app and the API use the same setting, so they always agree.</p>
                {PROXIES.map((m) => (
                    <label key={m.id} className="flex items-start gap-2 text-sm">
                        <input type="radio" name="net-proxy" className="mt-1 h-4 w-4 shrink-0 accent-primary" checked={form.proxyMode === m.id} onChange={() => set("proxyMode", m.id)} disabled={saved.env.proxyPinned} />
                        <span><span className="font-medium">{m.title}</span><span className="block text-xs text-muted-foreground">{m.text}</span></span>
                    </label>
                ))}
                {saved.env.proxyPinned ? <p className="text-xs text-amber-700 dark:text-amber-400">ADG_TRUSTED_PROXIES is set on the server and overrides this choice.</p> : null}
                {form.proxyMode === "list" || form.proxyMode === "private" ? (
                    <div className="grid gap-1">
                        <Label htmlFor="net-proxies" className="text-sm">{form.proxyMode === "list" ? "Trusted proxy addresses" : "Extra trusted proxy addresses (optional)"}</Label>
                        <Textarea id="net-proxies" rows={3} value={form.trustedProxies} onChange={(e) => set("trustedProxies", e.target.value)} spellCheck={false} className="font-mono text-xs" placeholder={"10.0.0.5\n172.18.0.0/16"} />
                    </div>
                ) : null}
                {form.proxyMode !== "legacy" && form.proxyMode !== "none" ? (
                    <label className="flex items-start gap-2 text-sm">
                        <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 rounded border-input accent-primary" checked={form.cloudflareHeader} onChange={(e) => set("cloudflareHeader", e.target.checked)} />
                        <span>This server is behind Cloudflare <span className="block text-xs text-muted-foreground">Believe CF-Connecting-IP from a trusted proxy. Only turn this on when the firewall admits only Cloudflare and your proxy, so nobody can send that header directly.</span></span>
                    </label>
                ) : null}
                <p className="text-xs text-muted-foreground" data-testid="net-connection">
                    This console request reached the server from <code className="rounded bg-muted px-1">{saved.connection.peer ?? "unknown"}</code>
                    {saved.connection.forwardedFor ? <> with X-Forwarded-For <code className="break-all rounded bg-muted px-1">{saved.connection.forwardedFor}</code></> : null}
                    {saved.connection.cfConnectingIp ? <> and CF-Connecting-IP <code className="rounded bg-muted px-1">{saved.connection.cfConnectingIp}</code></> : null}
                    ; under the saved setting your address is <code className="rounded bg-muted px-1" data-testid="net-your-ip">{myIp ?? "unknown"}</code>.
                    If that is your proxy&apos;s address, or this server&apos;s own, rather than yours, the setting does not fit this install yet and Enforce would protect nothing.
                </p>
            </fieldset>

            {saved.legacyStaffList.entries > 0 ? (
                <div className="grid gap-1 rounded-md border bg-muted/20 p-3 text-xs" data-testid="net-legacy-staff">
                    <p>
                        The older <b>staff sign-in list</b> (Security Policies, above) has {saved.legacyStaffList.entries} address(es). It keeps working exactly as before: it limits signing in only, and owners are exempt.
                        When this list enforces the Web console scope, every request is judged here first and owners are <b>not</b> exempt, so the older list becomes redundant.
                    </p>
                    <div><Button type="button" size="sm" variant="outline" onClick={() => void importStaff()}>Import those addresses into this list</Button></div>
                </div>
            ) : null}

            {lockout ? (
                <div role="alert" className="grid gap-3 rounded-md border border-amber-500/50 bg-amber-500/10 p-3 text-sm" data-testid="net-lockout">
                    <p className="font-medium">{lockout.message}</p>
                    <LockoutReport r={lockout} />
                    {lockout.needsSelfConfirm ? (
                        <label className="flex items-start gap-2 text-sm">
                            <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-primary" checked={ackSelf} onChange={(e) => setAckSelf(e.target.checked)} data-testid="net-ack-self" />
                            <span>I understand I will lose access from this address{lockout.self.address ? ` (${lockout.self.address})` : ""}.</span>
                        </label>
                    ) : null}
                    {lockout.needsConfirm ? (
                        <label className="flex items-start gap-2 text-sm">
                            <input type="checkbox" className="mt-1 h-4 w-4 shrink-0 accent-primary" checked={ackOthers} onChange={(e) => setAckOthers(e.target.checked)} data-testid="net-ack-others" />
                            <span>I accept that the agents and staff addresses listed above will be refused.</span>
                        </label>
                    ) : null}
                    <p className="text-xs">Recovery from the server: <code className="rounded bg-muted px-1">ADG_IGNORE_NETWORK_ALLOWLIST=1</code> plus a restart, or <code className="rounded bg-muted px-1">node scripts/netaccess-reset.cjs</code> in the backend folder.</p>
                    <div className="flex gap-2">
                        <Button size="sm" variant="destructive" disabled={busy || (lockout.needsSelfConfirm && !ackSelf) || (lockout.needsConfirm && !ackOthers)} onClick={() => void save(true)}>Enforce anyway</Button>
                        <Button size="sm" variant="outline" onClick={() => setLockout(null)}>Cancel</Button>
                    </div>
                </div>
            ) : null}
            {preview ? <div className="rounded-md border p-3" data-testid="net-preview"><LockoutReport r={preview} title="If you enforced this list now" /></div> : null}
            {error ? <p role="alert" className="rounded-md border border-destructive/40 bg-destructive/10 p-2 text-sm text-destructive">{error}</p> : null}
            <div className="flex flex-wrap gap-2">
                <Button size="sm" onClick={() => void save()} disabled={busy || !dirty}>{busy ? "Saving…" : "Save network access settings"}</Button>
                <Button size="sm" variant="outline" onClick={() => { apply(saved); setError(null); setLockout(null); setPreview(null); }} disabled={busy || !dirty}>Discard changes</Button>
                <Button size="sm" variant="outline" onClick={() => void runPreview()} disabled={busy || form.entries.length === 0}>Check what Enforce would cut off</Button>
            </div>
            <p className="text-xs text-muted-foreground">
                Recovery: if this list ever locks everybody out, a server administrator can set <code className="rounded bg-muted px-1">ADG_IGNORE_NETWORK_ALLOWLIST=1</code> in the server&apos;s environment and restart it, or run
                <code className="mx-1 rounded bg-muted px-1">node scripts/netaccess-reset.cjs</code> (in the backend folder, for example inside the backend container) to switch the mode to Off in the database without any sign-in. An unreadable setting never blocks anybody.
            </p>

            <div className="grid gap-2 border-t pt-4">
                <div className="text-sm font-medium">Is this address allowed?</div>
                <div className="flex flex-wrap items-end gap-2">
                    <div className="grid gap-1"><Label htmlFor="net-probe" className="text-xs">IP address</Label><Input id="net-probe" value={probe} onChange={(e) => setProbe(e.target.value)} placeholder="203.0.113.9" spellCheck={false} className="w-56 font-mono text-xs" /></div>
                    <Button size="sm" variant="outline" onClick={() => void runTest()} disabled={!probe.trim()}>Check</Button>
                </div>
                <p className="text-xs text-muted-foreground">Checks the saved settings, not unsaved edits, for every scope.</p>
                {probeError ? <p role="alert" className="text-sm text-destructive">{probeError}</p> : null}
                {probeResult ? (
                    <div className="grid gap-1 text-sm" data-testid="net-probe-result" role="status">
                        <p><code>{probeResult.address}</code> is <b>{probeResult.inList ? "on" : "not on"}</b> the list{probeResult.matching.length ? ` (${probeResult.matching.join(", ")})` : ""}{probeResult.inEmergencyList ? "; it is an emergency address" : ""}{probeResult.inMonitoringList ? "; it is a monitoring address" : ""}.</p>
                        <ul className="list-disc pl-5 text-xs">
                            {probeResult.scopes.map((s) => (
                                <li key={s.scope}>{SCOPE_NAME[s.scope]}: {!s.enabled ? "not limited (mode off or scope unticked)" : s.allowed ? (s.wouldBeLogged ? "allowed, but recorded (log only)" : s.exempt ? `allowed (${s.exempt})` : "allowed") : "refused"}</li>
                            ))}
                            <li>Health check: {probeResult.health.allowed ? "reachable" : "refused"}</li>
                            <li>Administration (emergency access): {probeResult.administration.allowed ? "reachable" : "refused"}</li>
                        </ul>
                    </div>
                ) : null}
            </div>

            <div className="grid gap-2 border-t pt-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="text-sm font-medium">{saved.mode === "log" ? "What would have been refused" : "Recent refusals"}</div>
                    <div className="flex flex-wrap items-center gap-2">
                        <select aria-label="Scope filter" className="h-8 rounded-md border bg-background px-2 text-xs" value={scopeFilter} onChange={(e) => setScopeFilter(e.target.value as "all" | Scope)}>
                            <option value="all">All scopes</option>
                            {SCOPES.map((s) => <option key={s.id} value={s.id}>{SCOPE_NAME[s.id]}</option>)}
                        </select>
                        <Button size="sm" variant="outline" onClick={() => void downloadFile("/api/admin/network-access/refusals.csv", "network-access-refusals.csv").catch((e) => push({ title: "Could not export", desc: messageOf(e), kind: "destructive" }))}>Export CSV</Button>
                    </div>
                </div>
                <div className="overflow-x-auto rounded-md border" data-testid="net-stats">
                    <table className="w-full min-w-[26rem] text-left text-xs">
                        <thead className="bg-muted/40"><tr><th className="px-2 py-1.5">Last 24 hours</th><th className="px-2 py-1.5">Refused</th><th className="px-2 py-1.5">Would have been refused (log only)</th></tr></thead>
                        <tbody>
                            {SCOPES.map((s) => <tr key={s.id} className="border-t"><td className="px-2 py-1">{SCOPE_NAME[s.id]}</td><td className="px-2 py-1">{saved.stats[s.id]?.refused ?? 0}</td><td className="px-2 py-1">{saved.stats[s.id]?.wouldRefuse ?? 0}</td></tr>)}
                        </tbody>
                    </table>
                </div>
                {saved.topAddresses.length ? <p className="text-xs text-muted-foreground">Busiest addresses: {saved.topAddresses.map((t) => `${t.address} (${t.count})`).join(", ")}</p> : null}
                {saved.droppedRefusals > 0 ? <p className="text-xs text-amber-700 dark:text-amber-400">{saved.droppedRefusals} refusal(s) were not written to this log because too many different addresses were refused within a minute.</p> : null}
                {rows.length === 0 ? <p className="rounded-md border border-dashed px-4 py-5 text-center text-sm text-muted-foreground">Nothing recorded.</p> : (
                    <div className="overflow-x-auto rounded-md border">
                        <table className="w-full min-w-[44rem] text-left text-xs">
                            <thead className="bg-muted/40"><tr><th className="px-2 py-1.5">Address</th><th className="px-2 py-1.5">Scope</th><th className="px-2 py-1.5">Who</th><th className="px-2 py-1.5">What</th><th className="px-2 py-1.5">Last seen</th><th className="px-2 py-1.5">Count</th><th className="px-2 py-1.5"><span className="sr-only">Action</span></th></tr></thead>
                            <tbody>
                                {rows.map((r) => (
                                    <tr key={r.id} className="border-t align-top">
                                        <td className="px-2 py-1.5"><code>{r.address}</code><div className="text-muted-foreground">{r.enforced ? "Refused" : "Log only"}{r.reason === "address_unknown" ? " (address unreadable)" : ""}</div></td>
                                        <td className="px-2 py-1.5">{SCOPE_NAME[r.scope] ?? r.scope}</td>
                                        <td className="px-2 py-1.5">{r.userEmail ?? r.deviceName ?? <span className="text-muted-foreground">not identified</span>}</td>
                                        <td className="px-2 py-1.5">{r.scope === "agents" ? KIND[r.family] ?? r.family : r.method ?? ""}{r.path ? <div className="break-all text-muted-foreground">{r.path}</div> : null}</td>
                                        <td className="px-2 py-1.5 whitespace-nowrap">{when(r.lastAt)}</td>
                                        <td className="px-2 py-1.5">{r.count}</td>
                                        <td className="px-2 py-1.5">
                                            {onMain(r.address) ? <span className="text-muted-foreground">on the list</span> : (
                                                <div className="flex flex-wrap gap-1">
                                                    <Button size="sm" variant="outline" onClick={() => void addAddress(r.address)}>Add this address</Button>
                                                    {lines(saved.emergencyList).includes(r.address) ? null : <Button size="sm" variant="ghost" onClick={() => void addAddress(r.address, "emergency")}>As emergency</Button>}
                                                </div>
                                            )}
                                        </td>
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
