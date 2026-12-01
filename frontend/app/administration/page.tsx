"use client";

import { PageHeader, PageShell } from "@/components/page-shell";
import * as React from "react";
import dynamic from "next/dynamic";
import PermGate from "@/components/perm-gate";
import NoPermission from "@/components/no-permission";
import { useMe } from "@/lib/use-me";
import { hasPerm } from "@/lib/permissions";
import { useFlags } from "@/lib/flags";

import { useRouter, useSearchParams } from "next/navigation";
import { Card } from "@/components/ui/card";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Tabs, TabsList, TabsTrigger } from "@/components/ui/tabs";
import {
    Dialog,
    DialogContent,
    DialogHeader,
    DialogTitle,
    DialogDescription,
    DialogFooter,
} from "@/components/ui/dialog";
import {
    Shield,
    ShieldCheck,
    Users,
    KeyRound,
    ServerCog,
    FileText,
    Rocket,
    ArrowUpCircle,
    Mail,
    Database,
    Cloud,
    ArchiveRestore,
    FileSignature,
    SmilePlus,
    Building2,
    CreditCard,
    ReceiptText,
    Palette,
    Languages,
    BellRing,
    LockKeyhole,
    Gavel,
    Plug,
    Laptop2,
    Workflow,
    ArrowRightLeft,
    ListPlus,
    Gem,
    UserCog,
    Ticket,
    Repeat,
    Vault,
    Table,
    DatabaseZap,
    BarChart3,
    FlaskConical,
    BookUser,
    CalendarClock,
    Lock,
    UserCheck,
    ChevronDown,
    Menu,
    Tag,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { UpdateDot } from "@/components/update-banner";

// API
import {
    getAdminUsers,
    getAdminRoles,
    removeUser,
    getLocalizationSettings,
    type UserDTO,
} from "@/lib/api";

// Shared UI types
import type { User as UiUser, LocalizationSettings } from "./types";

// Tabs (lazy)
const UsersTab = dynamic(() => import("./tabs/UsersTab"));
const RolesTab = dynamic(() => import("./tabs/RolesTab"));
const CompanyTab = dynamic(() => import("./tabs/CompanyTab"));
const BillingTab = dynamic(() => import("./tabs/BillingTab"));
const InvoicesTab = dynamic(() => import("./tabs/InvoicesTab"));
const SmtpTab = dynamic(() => import("./tabs/SmtpTab"));
const MailboxTab = dynamic(() => import("./tabs/MailboxTab"));
const ImportTab = dynamic(() => import("./tabs/ImportTab"));
const InstallKeysTab = dynamic(() => import("./tabs/InstallKeysTab"));
const DiagnosticsTab = dynamic(() => import("./tabs/DiagnosticsTab"));
const SystemTab = dynamic(() => import("./tabs/SystemTab"));
const SsoTab = dynamic(() => import("./tabs/SsoTab"));
const DatabaseTab = dynamic(() => import("./tabs/DatabaseTab"));
const StorageTab = dynamic(() => import("./tabs/StorageTab"));
const BackupsTab = dynamic(() => import("./tabs/BackupsTab"));
const EmailTemplatesTab = dynamic(() => import("./tabs/TemplatesTab"));
const SurveysTab = dynamic(() => import("./tabs/SurveysTab"));
const RecurringTicketsTab = dynamic(() => import("./tabs/RecurringTicketsTab"));
const AuditLogsTab = dynamic(() => import("./tabs/AuditLogsTab"));
const ApiTab = dynamic(() => import("./tabs/ApiTab"));
const FeatureFlagsTab = dynamic(() => import("./tabs/FlagsTab"));
const BrandingTab = dynamic(() => import("./tabs/BrandingTab"));
const LocalizationTab = dynamic(() => import("./tabs/LocalizationTab"));
const NotificationsTab = dynamic(() => import("./tabs/NotificationsTab"));
const SecurityPoliciesTab = dynamic(() => import("./tabs/SecurityPoliciesTab"));
const IntegrationsTab = dynamic(() => import("./tabs/IntegrationsTab"));
const SubscriptionTab = dynamic(() => import("./tabs/SubscriptionTab"));
const ClientPortalTab = dynamic(() => import("./tabs/ClientPortalTab"));
const ComplianceTab = dynamic(() => import("./tabs/ComplianceTab"));
const AgentsTab = dynamic(() => import("./tabs/AgentsTab"));
const WorkflowsTab = dynamic(() => import("./tabs/WorkflowsTab"));
const ImportExportTab = dynamic(() => import("./tabs/ImportExportTab"));
const CustomFieldsTab = dynamic(() => import("./tabs/CustomFieldsTab"));
const SlaTab = dynamic(() => import("./tabs/SlaTab"));
const QueuesTab = dynamic(() => import("./tabs/QueuesTab"));
const TicketEmailsTab = dynamic(() => import("./tabs/TicketEmailsTab"));
const EscalationTab = dynamic(() => import("./tabs/EscalationTab"));
const TicketTagsTab = dynamic(() => import("./tabs/TicketTagsTab"));
const TicketingTab = dynamic(() => import("./tabs/TicketingTab"));
const SecretsTab = dynamic(() => import("./tabs/SecretsTab"));
// The administrator's view of everyone's sessions (people manage their own under Account)
const SessionsTab = dynamic(() => import("./tabs/SessionsTab"));
const RolesMatrixTab = dynamic(() => import("./tabs/RolesMatrixTab"));
const MigrationsTab = dynamic(() => import("./tabs/MigrationsTab"));
const UpdatesTab = dynamic(() => import("./tabs/UpdatesTab"));
const SupportTab = dynamic(() => import("./tabs/SupportTab"));
const ReportsTab = dynamic(() => import("./tabs/ReportsTab"));
const DemoDataTab = dynamic(() => import("./tabs/DemoDataTab"));
const CustomerAccessTab = dynamic(() => import("./tabs/CustomerAccessTab"));
const GroupsTab = dynamic(() => import("./tabs/GroupsTab"));

/* ---------------- Toasts ---------------- */
type Toast = {
    id: string;
    title: string;
    desc?: string;
    kind: "success" | "destructive" | "warning" | "default";
};

function useToasts() {
    const [toasts, setToasts] = React.useState<Toast[]>([]);
    const push = React.useCallback((t: Omit<Toast, "id">) => {
        const id = Math.random().toString(36).slice(2);
        setToasts((prev) => [...prev, { ...t, id }]);
        window.setTimeout(() => setToasts((prev) => prev.filter((x) => x.id !== id)), 4200);
    }, []);
    return { toasts, push };
}

/* ---------------- Helpers ---------------- */
function mapUserDTO(u: UserDTO): UiUser {
    // keep API fields intact; UsersTab expects UiUser shape
    return { ...(u as any) } as unknown as UiUser;
}

// API base helper (so we can call /api/roles directly)
function getApiBase(): string {
    const raw = (process.env.NEXT_PUBLIC_API_BASE || "").replace(/\/+$/, "");
    if (!raw) return "/api";
    return raw.endsWith("/api") ? raw : `${raw}/api`;
}
const API_BASE = getApiBase();

// Coerce API firstDayOfWeek into the UI union: "sunday" | "monday"
function coerceFirstDay(apiVal: unknown): "sunday" | "monday" {
    if (typeof apiVal === "string") {
        const v = apiVal.toLowerCase();
        if (v === "sunday" || v === "monday") return v;
    }
    if (typeof apiVal === "number") {
        return apiVal === 0 ? "sunday" : "monday";
    }
    return "monday";
}

function mapLocalization(apiLoc: any): LocalizationSettings {
    const allowedLangs = new Set(["en-US", "en-GB", "es-ES", "fr-FR"]);
    const langRaw = apiLoc?.language;
    const language = allowedLangs.has(langRaw) ? langRaw : "en-US";

    return {
        language,
        timeZone: apiLoc?.timeZone ?? apiLoc?.timezone ?? "UTC",
        numberFormat: apiLoc?.numberFormat ?? "1,234.56",
        dateFormat: apiLoc?.dateFormat ?? "YYYY-MM-DD",
        timeFormat: apiLoc?.timeFormat ?? "24h",
        firstDayOfWeek: coerceFirstDay(apiLoc?.firstDayOfWeek),
    };
}

/**
 * Admin tab -> permission required to VIEW the content.
 * Tabs remain clickable; content area shows "No permission" when missing.
 *
 * NOTE: These are intentionally "read/view" perms where possible.
 * Adjust strings to match your backend permission registry.
 */
const ADMIN_TAB_PERMS: Record<string, string | string[]> = {
    // General
    company: "settings.read",
    branding: "settings.read",
    localization: "settings.read",
    support: "settings.read",

    // Access Management
    users: "users.read",
    roles: "roles.read",
    groups: "groups.read",
    sso: "settings.read",
    security_policies: "settings.read",
    sessions: "users.read",
    roles_matrix: "roles.read",

    // Billing
    subscription: "billing.read",
    billing: "billing.read",
    invoices: "billing.read",

    // Communications
    smtp: "settings.read",
    mailbox: "settings.read",
    helpdesk_import: "settings.write",
    install_keys: "customers.write",
    diagnostics: "settings.environment.read",
    notifications: "settings.read",
    templates: "settings.read",
    surveys: "settings.read",

    // Infrastructure
    system: "settings.environment.read",
    database: "settings.read",
    storage: "settings.read",
    backups: "backups.read",
    agents: "settings.read",
    migrations: "settings.environment.read",
    updates: "settings.environment.read",

    // Advanced
    audit: "audit.read",
    api: "settings.read",
    integrations: "settings.read",
    secrets: "settings.environment.read",
    workflows: "automation.read",
    import_export: "admin.access",
    custom_fields: "settings.read",
    client_portal: "settings.read",
    sla: "settings.read",
    queues: "settings.read",
    ticket_emails: "settings.read",
    escalation: "settings.read",
    ticket_tags: "settings.read",
    ticketing: "tickets.read",
    recurring_tickets: "tickets.read",
    reports: "admin.access",
    demo: "settings.read",
    client_access: "users.write",
    flags: "settings.read",
    compliance: ["settings.read", "users.read"],
};

/**
 * The tabs people can reach. Every other tab in the nav below is a mock with no backend, some with
 * a fake "saved" message, so it stays out of the nav and out of deep links.
 * To turn a tab on once it is real, add its key here.
 */
const VISIBLE_ADMIN_TABS: ReadonlySet<string> = new Set([
    "company",
    "branding",
    "localization",
    "support",
    "users",
    "roles",
    "groups",
    "smtp",
    "mailbox",
    "sso",
    "helpdesk_import",
    "install_keys",
    "diagnostics",
    "custom_fields",
    "templates",
    "surveys",
    "integrations",
    "database",
    "storage",
    "backups",
    "ticketing",
    "sla",
    "queues",
    "ticket_emails",
    "escalation",
    "ticket_tags",
    "recurring_tickets",
    "audit",
    "demo",
    "client_access",
    "client_portal",
    "system",
    "updates",
    "migrations",
    "secrets",
    "flags",
    "compliance",
    "roles_matrix",
    "import_export",
    "security_policies",
    "sessions",
    "agents",
]);

export default function AdministrationPage() {
    const { toasts, push: pushToast } = useToasts();
    const push = pushToast;

    // Current user (permissions)
    const { permissions } = useMe();

    // -------- tab state with URL + localStorage persistence --------
    const router = useRouter();
    const searchParams = useSearchParams();
    const [tab, setTab] = React.useState("company");
    const firstSyncDone = React.useRef(false);
    const [mobileNavOpen, setMobileNavOpen] = React.useState(false);

    // ===== SHARED DATA =====
    const [users, setUsers] = React.useState<UiUser[]>([]);
    const [roles, setRoles] = React.useState<any[]>([]); // pass-through; RolesTab normalizes
    const [loading, setLoading] = React.useState(false);
    const [loc, setLoc] = React.useState<LocalizationSettings | null>(null);

    const loadedRef = React.useRef(false);

    /* ---------------- Left Nav model (used for VALID_TABS) ---------------- */
    const navItemGroups = React.useMemo(
        () => [
            {
                title: "General",
                items: [
                    { v: "company", label: "Company", Icon: Building2 },
                    { v: "branding", label: "Branding", Icon: Palette },
                    { v: "localization", label: "Localization", Icon: Languages },
                    { v: "support", label: "Support & Legal", Icon: BookUser },
                ],
            },
            {
                title: "Access Management",
                items: [
                    { v: "users", label: "Users", Icon: Users },
                    { v: "roles", label: "Roles", Icon: ShieldCheck },
                    { v: "groups", label: "Groups", Icon: Users },
                    { v: "client_access", label: "Customer access", Icon: UserCheck },
                    { v: "sso", label: "SSO", Icon: Lock },
                    { v: "security_policies", label: "Security Policies", Icon: LockKeyhole },
                    { v: "sessions", label: "Session Mgmt", Icon: UserCheck },
                    { v: "roles_matrix", label: "Roles Matrix", Icon: Table },
                ],
            },
            {
                title: "Billing",
                items: [
                    { v: "subscription", label: "Subscription", Icon: Gem },
                    { v: "billing", label: "Billing", Icon: CreditCard },
                    { v: "invoices", label: "Invoices", Icon: ReceiptText },
                ],
            },
            {
                title: "Communications",
                items: [
                    { v: "smtp", label: "SMTP", Icon: Mail },
                    { v: "mailbox", label: "Support Mailbox", Icon: Mail },
                    { v: "notifications", label: "Notifications", Icon: BellRing },
                    { v: "templates", label: "Templates", Icon: FileSignature },
                    { v: "surveys", label: "Surveys", Icon: SmilePlus },
                ],
            },
            {
                title: "Infrastructure",
                items: [
                    { v: "system", label: "System", Icon: ServerCog },
                    { v: "updates", label: "Updates", Icon: ArrowUpCircle },
                    { v: "database", label: "Database", Icon: Database },
                    { v: "storage", label: "Storage (S3)", Icon: Cloud },
                    { v: "backups", label: "Backups", Icon: ArchiveRestore },
                    { v: "agents", label: "Agents", Icon: Laptop2 },
                    { v: "migrations", label: "Database Migrations", Icon: DatabaseZap },
                    { v: "install_keys", label: "Install keys", Icon: KeyRound },
                    { v: "diagnostics", label: "Diagnostics", Icon: ServerCog },
                    { v: "helpdesk_import", label: "Import from Freshdesk", Icon: ArrowRightLeft },
                ],
            },
            {
                title: "Advanced",
                items: [
                    { v: "audit", label: "Audit Logs", Icon: FileText },
                    { v: "api", label: "API", Icon: KeyRound },
                    { v: "integrations", label: "Integrations", Icon: Plug },
                    { v: "secrets", label: "Secrets", Icon: Vault },
                    { v: "workflows", label: "Workflows", Icon: Workflow },
                    { v: "import_export", label: "Import / Export", Icon: ArrowRightLeft },
                    { v: "custom_fields", label: "Custom Fields", Icon: ListPlus },
                    { v: "client_portal", label: "Client Portal", Icon: UserCog },
                    { v: "sla", label: "SLA", Icon: CalendarClock },
                    { v: "queues", label: "Queues & routing", Icon: Workflow },
                    { v: "ticket_emails", label: "Ticket emails", Icon: Mail },
                    { v: "escalation", label: "Escalation", Icon: Rocket },
                    { v: "ticket_tags", label: "Ticket tags", Icon: Tag },
                    { v: "ticketing", label: "Ticketing", Icon: Ticket },
                    { v: "recurring_tickets", label: "Recurring tickets", Icon: Repeat },
                    { v: "reports", label: "Reports", Icon: BarChart3 },
                    { v: "demo", label: "Demo data", Icon: FlaskConical },
                    { v: "flags", label: "Feature Flags", Icon: Rocket },
                    { v: "compliance", label: "Compliance", Icon: Gavel },
                ],
            },
        ]
            .map((group) => ({
                ...group,
                items: group.items.filter((item) => VISIBLE_ADMIN_TABS.has(item.v)),
            }))
            .filter((group) => group.items.length > 0),
        []
    );

    // A tab behind a feature flag leaves the menu while its flag is off (the server refuses the feature too).
    const { flags } = useFlags();
    const menuGroups = React.useMemo(() => {
        const gated: Record<string, string> = { demo: "demo_data", helpdesk_import: "freshdesk_import" };
        return navItemGroups
            .map((g) => ({ ...g, items: g.items.filter((i) => (!gated[i.v] || flags?.[gated[i.v]] !== false)) }))
            .filter((g) => g.items.length > 0);
    }, [navItemGroups, flags]);

    // Build set of valid tab keys for validation
    const VALID_TABS = React.useMemo(
        () => new Set(navItemGroups.flatMap((g) => g.items.map((i) => i.v))),
        [navItemGroups]
    );

    // On first mount, derive initial tab from URL (?tab=) or localStorage
    React.useEffect(() => {
        const fromQuery = searchParams?.get("tab") || "";
        const fromStorage =
            typeof window !== "undefined" ? localStorage.getItem("admin.tab") || "" : "";

        const initial =
            fromQuery && VALID_TABS.has(fromQuery)
                ? fromQuery
                : fromStorage && VALID_TABS.has(fromStorage)
                    ? fromStorage
                    : "company";

        setTab(initial);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    // A link to another Administration page while this one is already open (for example the update banner's
    // "?tab=updates") only changes the address, so follow it.
    const urlTab = searchParams?.get("tab") || "";
    const tabRef = React.useRef(tab);
    tabRef.current = tab;
    React.useEffect(() => {
        if (urlTab && VALID_TABS.has(urlTab) && urlTab !== tabRef.current) setTab(urlTab);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [urlTab]);

    // Persist tab changes to URL + localStorage. The category tab inside a page (?section=) belongs to that page only,
    // so it is dropped when the page itself changes.
    const lastTab = React.useRef<string | null>(null);
    React.useEffect(() => {
        if (!tab) return;
        // React to the page changing, not to the address changing (a link to another page is followed above).
        if (lastTab.current === tab) return;
        lastTab.current = tab;

        if (typeof window !== "undefined") {
            localStorage.setItem("admin.tab", tab);
        }

        const current = new URLSearchParams(searchParams ? searchParams.toString() : "");
        const fromUrl = current.get("tab");
        if (fromUrl === tab) return;
        // On first load the address names the page being opened; keep its ?section= until the state has caught up.
        if (fromUrl && VALID_TABS.has(fromUrl) && !firstSyncDone.current) {
            firstSyncDone.current = true;
            return;
        }
        firstSyncDone.current = true;
        current.set("tab", tab);
        current.delete("section");
        router.replace(`?${current.toString()}`, { scroll: false });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [tab, searchParams, router]);

    /* ---------------- Data fetching ---------------- */
    const refetchUsers = React.useCallback(async () => {
        try {
            const { items } = await getAdminUsers();
            setUsers(items.map(mapUserDTO));
        } catch (e: any) {
            push({
                title: "Failed to refresh users",
                desc: e?.message ?? "Internal server error",
                kind: "destructive",
            });
        }
    }, [push]);

    React.useEffect(() => {
        if (loadedRef.current) return;
        loadedRef.current = true;

        (async () => {
            setLoading(true);
            try {
                const [usersRes, rolesRes, locRes] = await Promise.allSettled([
                    getAdminUsers(),
                    getAdminRoles(),
                    getLocalizationSettings(),
                ]);

                // Users
                if (usersRes.status === "fulfilled") {
                    const items = usersRes.value?.items ?? [];
                    setUsers(items.map(mapUserDTO));
                } else {
                    setUsers([]);
                    push({
                        title: "Failed to load users",
                        desc: (usersRes.reason as any)?.message ?? "Internal server error",
                        kind: "destructive",
                    });
                }

                // Roles — prefer full /api/roles if the admin listing is "short"
                if (rolesRes.status === "fulfilled") {
                    const maybe = Array.isArray((rolesRes.value as any)?.items)
                        ? (rolesRes.value as any).items
                        : Array.isArray(rolesRes.value)
                            ? (rolesRes.value as any)
                            : [];

                    const looksShort =
                        Array.isArray(maybe) &&
                        maybe.length > 0 &&
                        maybe[0] &&
                        maybe[0].description === undefined &&
                        maybe[0].permissions === undefined;

                    try {
                        const full = looksShort
                            ? await fetch(`${API_BASE}/roles`, {
                                cache: "no-store",
                                credentials: "include",
                            }).then((r) => {
                                if (!r.ok) throw new Error(`Failed to GET /roles (${r.status})`);
                                return r.json() as Promise<any[]>;
                            })
                            : maybe ?? [];

                        setRoles(full as any[]);
                    } catch (e: any) {
                        setRoles(maybe as any[]);
                        push({
                            title: "Failed to load role details",
                            desc: e?.message ?? "Request failed",
                            kind: "destructive",
                        });
                    }
                } else {
                    setRoles([]);
                    push({
                        title: "Failed to load roles",
                        desc: (rolesRes.reason as any)?.message ?? "Internal server error",
                        kind: "destructive",
                    });
                }

                // Localization
                if (locRes.status === "fulfilled") {
                    const apiLoc = locRes.value ?? null;
                    setLoc(apiLoc ? mapLocalization(apiLoc) : null);
                } else {
                    setLoc(null);
                }
            } finally {
                setLoading(false);
            }
        })();
    }, [push]);

    // Invite modal (optional)
    const [inviteOpen, setInviteOpen] = React.useState(false);
    const [inviteEmails, setInviteEmails] = React.useState("");

    function onInviteUsers() {
        const emails = inviteEmails
            .split(",")
            .map((e) => e.trim())
            .filter(Boolean);
        if (!emails.length) {
            push({ title: "No emails provided", kind: "warning" });
            return;
        }
        setInviteEmails("");
        setInviteOpen(false);
        push({
            title: "Invitations queued",
            desc: `Sent to ${emails.length} recipient(s).`,
            kind: "success",
        });
    }

    const [removeUserId, setRemoveUserId] = React.useState<string | null>(null);
    const [reset2FAUserId, setReset2FAUserId] = React.useState<string | null>(null);

    async function onConfirmRemoveUser() {
        if (!removeUserId) return;
        const id = removeUserId;
        setRemoveUserId(null);

        const before = users;
        setUsers((prev) => prev.filter((p) => p.id !== id));
        try {
            await removeUser(id);
            await refetchUsers();
            push({ title: "User deleted", kind: "success" });
        } catch (e: any) {
            setUsers(before);
            push({
                title: "Failed to delete user",
                desc: e?.message ?? "Request failed",
                kind: "destructive",
            });
        }
    }

    /* ---------------- Left Nav UI state ---------------- */
    const [openGroups, setOpenGroups] = React.useState<string[]>([]);

    React.useEffect(() => {
        const currentGroup = navItemGroups.find((g) => g.items.some((item) => item.v === tab));
        if (currentGroup) {
            setOpenGroups((prev) =>
                prev.includes(currentGroup.title) ? prev : [...prev, currentGroup.title]
            );
        }
    }, [tab, navItemGroups]);

    const toggleGroup = (title: string) => {
        setOpenGroups((prev) =>
            prev.includes(title) ? prev.filter((g) => g !== title) : [...prev, title]
        );
    };

    // Determine permission required for the currently-selected tab
    const requiredForTab = ADMIN_TAB_PERMS[tab] ?? "admin.access";
    const canViewTab = hasPerm(permissions, requiredForTab);

    // Nav Item Renderer to reuse for Desktop & Mobile
    const renderNavItems = (isMobile: boolean) =>
        menuGroups.map((group, groupIndex) => (
            <div
                key={group.title}
                className={cn("w-full", groupIndex > 0 && "border-t mt-2 pt-2")}
            >
                <button
                    onClick={() => toggleGroup(group.title)}
                    className="w-full flex items-center justify-start gap-2 rounded-md px-2 py-2 text-sm font-semibold text-foreground hover:bg-muted/50"
                >
                    <ChevronDown
                        className={cn(
                            "h-4 w-4 transition-transform text-muted-foreground",
                            openGroups.includes(group.title) ? "rotate-0" : "-rotate-90"
                        )}
                    />
                    {group.title}
                </button>

                {group.items.map(({ v, label, Icon }) => {
                    const isOpen = openGroups.includes(group.title);
                    const isActive = tab === v;
                    if (!isOpen && !isActive) return null;
                    return (
                        <TabsTrigger
                            key={v}
                            value={v}
                            onClick={() => isMobile && setMobileNavOpen(false)}
                            className="w-full justify-start rounded-md border-l-2 border-transparent px-3 py-2 pl-8 text-sm text-muted-foreground hover:bg-muted/50 data-[state=active]:border-l-primary data-[state=active]:bg-primary/10 data-[state=active]:font-semibold data-[state=active]:text-primary"
                        >
                            <Icon className="mr-2 h-4 w-4" />
                            {label}
                            {v === "updates" ? <UpdateDot className="ml-2" /> : null}
                        </TabsTrigger>
                    );
                })}
            </div>
        ));

    return (
        <PageShell>
            <div className="w-full min-w-0 space-y-6">
                <PageHeader
                    title={
                        <span className="inline-flex items-center gap-2">
                            <Shield className="h-6 w-6" /> Administration
                        </span>
                    }
                    description="Organization-wide settings, users, roles, storage and backups."
                />

                <Tabs value={tab} onValueChange={setTab} className="lg:grid lg:grid-cols-[240px_minmax(0,1fr)] items-start gap-6">
                    {/* Mobile Header / Hamburger */}
                    <div className="lg:hidden mb-4">
                        <Button variant="outline" className="w-full justify-start" onClick={() => setMobileNavOpen(true)}>
                            <Menu className="mr-2 h-4 w-4" />
                            Menu
                        </Button>
                    </div>

                    {/* Mobile Nav Dialog */}
                    <Dialog open={mobileNavOpen} onOpenChange={setMobileNavOpen}>
                        <DialogContent className="h-[80vh] flex flex-col p-0 gap-0">
                            <DialogHeader className="p-4 pb-0 shrink-0">
                                <DialogTitle>Administration Menu</DialogTitle>
                            </DialogHeader>
                            <div className="flex-1 overflow-y-auto p-4">
                                <TabsList className="flex h-auto w-full flex-col items-start justify-start gap-1 bg-transparent p-0">
                                    {renderNavItems(true)}
                                </TabsList>
                            </div>
                        </DialogContent>
                    </Dialog>

                    {/* Left rail (Desktop) */}
                    <aside className="hidden lg:block w-[240px] shrink-0 self-start lg:sticky lg:top-[70px]">
                        <Card>
                            <TabsList className="flex h-auto w-full flex-col items-start justify-start gap-1 bg-transparent p-2">
                                {renderNavItems(false)}
                            </TabsList>
                        </Card>
                    </aside>

                    {/* Right side */}
                    <div className="min-w-0 flex-1">
                        {/* Global content replacement:
                If user lacks permission for the selected tab, show the message where content would be.
                Tabs remain clickable (your requirement).
             */}
                        {!canViewTab ? (
                            <NoPermission
                                title="No permission"
                                message="You don’t have permission to view this Administration section."
                                required={requiredForTab}
                            />
                        ) : (
                            <>
                                {tab === "users" && (
                                    <PermGate
                                        require={ADMIN_TAB_PERMS.users}
                                        title="No permission"
                                        message="You don’t have permission to view Users."
                                    >
                                        <UsersTab
                                            users={users}
                                            setUsers={setUsers}
                                            roles={roles as any[]}
                                            push={push}
                                            setRemoveUserId={() => { }}
                                            setReset2FAUserId={() => { }}
                                            setInviteOpen={() => { }}
                                            refetchUsers={refetchUsers}
                                            localization={loc ?? undefined}
                                        />
                                    </PermGate>
                                )}

                                {tab === "roles" && (
                                    <PermGate
                                        require={ADMIN_TAB_PERMS.roles}
                                        title="No permission"
                                        message="You don’t have permission to view Roles."
                                    >
                                        <RolesTab
                                            roles={roles as any[]} // pass-through (keeps description + permissions)
                                            setRoles={setRoles as any}
                                            push={push}
                                        />
                                    </PermGate>
                                )}

                                {tab === "groups" && (
                                    <PermGate require={ADMIN_TAB_PERMS.groups} title="No permission" message="You don’t have permission to view Groups.">
                                        <GroupsTab push={push} />
                                    </PermGate>
                                )}

                                {tab === "company" && (
                                    <PermGate require={ADMIN_TAB_PERMS.company} title="No permission" message="You don’t have permission to view Company settings.">
                                        <CompanyTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "branding" && (
                                    <PermGate require={ADMIN_TAB_PERMS.branding} title="No permission" message="You don’t have permission to view Branding.">
                                        <BrandingTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "localization" && (
                                    <PermGate require={ADMIN_TAB_PERMS.localization} title="No permission" message="You don’t have permission to view Localization.">
                                        <LocalizationTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "support" && (
                                    <PermGate require={ADMIN_TAB_PERMS.support} title="No permission" message="You don’t have permission to view Support & Legal.">
                                        <SupportTab push={push} />
                                    </PermGate>
                                )}

                                {tab === "subscription" && (
                                    <PermGate require={ADMIN_TAB_PERMS.subscription} title="No permission" message="You don’t have permission to view Subscription.">
                                        <SubscriptionTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "billing" && (
                                    <PermGate require={ADMIN_TAB_PERMS.billing} title="No permission" message="You don’t have permission to view Billing.">
                                        <BillingTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "invoices" && (
                                    <PermGate require={ADMIN_TAB_PERMS.invoices} title="No permission" message="You don’t have permission to view Invoices.">
                                        <InvoicesTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "security_policies" && (
                                    <PermGate require={ADMIN_TAB_PERMS.security_policies} title="No permission" message="You don’t have permission to view Security Policies.">
                                        <SecurityPoliciesTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "smtp" && (
                                    <PermGate require={ADMIN_TAB_PERMS.smtp} title="No permission" message="You don’t have permission to view SMTP settings.">
                                        <SmtpTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "diagnostics" && (
                                    <PermGate require={ADMIN_TAB_PERMS.diagnostics} title="No permission" message="You don’t have permission to view diagnostics.">
                                        <DiagnosticsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "install_keys" && (
                                    <PermGate require={ADMIN_TAB_PERMS.install_keys} title="No permission" message="You don’t have permission to manage install keys.">
                                        <InstallKeysTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "helpdesk_import" && (
                                    <PermGate require={ADMIN_TAB_PERMS.helpdesk_import} title="No permission" message="You don’t have permission to import data.">
                                        <ImportTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "mailbox" && (
                                    <PermGate require={ADMIN_TAB_PERMS.mailbox} title="No permission" message="You don’t have permission to view the support mailbox.">
                                        <MailboxTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "notifications" && (
                                    <PermGate require={ADMIN_TAB_PERMS.notifications} title="No permission" message="You don’t have permission to view Notifications.">
                                        <NotificationsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "templates" && (
                                    <PermGate require={ADMIN_TAB_PERMS.templates} title="No permission" message="You don’t have permission to view Email Templates.">
                                        <EmailTemplatesTab push={push} />
                                    </PermGate>
                                )}

                                {tab === "system" && (
                                    <PermGate require={ADMIN_TAB_PERMS.system} title="No permission" message="You don’t have permission to view System settings.">
                                        <SystemTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "updates" && (
                                    <PermGate require={ADMIN_TAB_PERMS.updates} title="No permission" message="You don’t have permission to view Updates.">
                                        <UpdatesTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "surveys" && (
                                    <PermGate require={ADMIN_TAB_PERMS.surveys} title="No permission" message="You don’t have permission to view Surveys.">
                                        <SurveysTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "database" && (
                                    <PermGate require={ADMIN_TAB_PERMS.database} title="No permission" message="You don’t have permission to view Database settings.">
                                        <DatabaseTab push={push} />
                                    </PermGate>
                                )}

                                {/* ⬇️ FIX: stop passing `push` to StorageTab and BackupsTab */}
                                {tab === "storage" && (
                                    <PermGate require={ADMIN_TAB_PERMS.storage} title="No permission" message="You don’t have permission to view Storage settings.">
                                        <StorageTab />
                                    </PermGate>
                                )}
                                {tab === "backups" && (
                                    <PermGate require={ADMIN_TAB_PERMS.backups} title="No permission" message="You don’t have permission to view Backups.">
                                        <BackupsTab />
                                    </PermGate>
                                )}

                                {tab === "agents" && (
                                    <PermGate require={ADMIN_TAB_PERMS.agents} title="No permission" message="You don’t have permission to view Agents.">
                                        <AgentsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "migrations" && (
                                    <PermGate require={ADMIN_TAB_PERMS.migrations} title="No permission" message="You don’t have permission to view Data Migrations.">
                                        <MigrationsTab push={push} />
                                    </PermGate>
                                )}

                                {tab === "audit" && (
                                    <PermGate require={ADMIN_TAB_PERMS.audit} title="No permission" message="You don’t have permission to view Audit Logs.">
                                        <AuditLogsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "api" && (
                                    <PermGate require={ADMIN_TAB_PERMS.api} title="No permission" message="You don’t have permission to view API settings.">
                                        <ApiTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "integrations" && (
                                    <PermGate require={ADMIN_TAB_PERMS.integrations} title="No permission" message="You don’t have permission to view Integrations.">
                                        <IntegrationsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "secrets" && (
                                    <PermGate require={ADMIN_TAB_PERMS.secrets} title="No permission" message="You don’t have permission to view Secrets.">
                                        <SecretsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "workflows" && (
                                    <PermGate require={ADMIN_TAB_PERMS.workflows} title="No permission" message="You don’t have permission to view Workflows.">
                                        <WorkflowsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "import_export" && (
                                    <PermGate require={ADMIN_TAB_PERMS.import_export} title="No permission" message="You don’t have permission to view Import / Export.">
                                        <ImportExportTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "custom_fields" && (
                                    <PermGate require={ADMIN_TAB_PERMS.custom_fields} title="No permission" message="You don’t have permission to view Custom Fields.">
                                        <CustomFieldsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "client_portal" && (
                                    <PermGate require={ADMIN_TAB_PERMS.client_portal} title="No permission" message="You don’t have permission to view Client Portal.">
                                        <ClientPortalTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "ticket_emails" && (
                                    <PermGate require={ADMIN_TAB_PERMS.ticket_emails} title="No permission" message="You don’t have permission to view Ticket emails.">
                                        <TicketEmailsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "queues" && (
                                    <PermGate require={ADMIN_TAB_PERMS.queues} title="No permission" message="You don’t have permission to view Queues and routing.">
                                        <QueuesTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "escalation" && (
                                    <PermGate require={ADMIN_TAB_PERMS.escalation} title="No permission" message="You don’t have permission to view Escalation settings.">
                                        <EscalationTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "ticket_tags" && (
                                    <PermGate require={ADMIN_TAB_PERMS.ticket_tags} title="No permission" message="You don’t have permission to view Ticket tags.">
                                        <TicketTagsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "sla" && (
                                    <PermGate require={ADMIN_TAB_PERMS.sla} title="No permission" message="You don’t have permission to view SLA settings.">
                                        <SlaTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "recurring_tickets" && (
                                    <PermGate require={ADMIN_TAB_PERMS.recurring_tickets} title="No permission" message="You don’t have permission to view Recurring tickets.">
                                        <RecurringTicketsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "ticketing" && (
                                    <PermGate require={ADMIN_TAB_PERMS.ticketing} title="No permission" message="You don’t have permission to view Ticketing settings.">
                                        <TicketingTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "client_access" && (
                                    <PermGate require={ADMIN_TAB_PERMS.client_access} title="No permission" message="You don’t have permission to manage customer access.">
                                        <CustomerAccessTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "demo" && (
                                    <PermGate require={ADMIN_TAB_PERMS.demo} title="No permission" message="You don’t have permission to view demo data settings.">
                                        <DemoDataTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "reports" && (
                                    <PermGate require={ADMIN_TAB_PERMS.reports} title="No permission" message="You don’t have permission to view Reports.">
                                        <ReportsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "flags" && (
                                    <PermGate require={ADMIN_TAB_PERMS.flags} title="No permission" message="You don’t have permission to view Feature Flags.">
                                        <FeatureFlagsTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "compliance" && (
                                    <PermGate require={ADMIN_TAB_PERMS.compliance} title="No permission" message="You don’t have permission to view Compliance settings.">
                                        <ComplianceTab push={push} />
                                    </PermGate>
                                )}

                                {/* Everyone's sessions, for administrators */}
                                {tab === "sessions" && (
                                    <PermGate require={ADMIN_TAB_PERMS.sessions} title="No permission" message="You don’t have permission to view Session Management.">
                                        <SessionsTab push={push} />
                                    </PermGate>
                                )}

                                {tab === "roles_matrix" && (
                                    <PermGate require={ADMIN_TAB_PERMS.roles_matrix} title="No permission" message="You don’t have permission to view the Roles Matrix.">
                                        <RolesMatrixTab push={push} />
                                    </PermGate>
                                )}
                                {tab === "sso" && (
                                    <PermGate require={ADMIN_TAB_PERMS.sso} title="No permission" message="You don’t have permission to view SSO settings.">
                                        <SsoTab push={push} />
                                    </PermGate>
                                )}
                            </>
                        )}
                    </div>
                </Tabs>
            </div>

            {/* Invite dialog */}
            <Dialog open={inviteOpen} onOpenChange={setInviteOpen}>
                <DialogContent>
                    <DialogHeader>
                        <DialogTitle>Invite users</DialogTitle>
                        <DialogDescription>
                            Enter one or more email addresses, separated by commas.
                        </DialogDescription>
                    </DialogHeader>
                    <div className="space-y-2">
                        <Label htmlFor="invite-emails">Email addresses</Label>
                        <Input
                            id="invite-emails"
                            placeholder="alice@acme.com, bob@acme.com"
                            value={inviteEmails}
                            onChange={(e) => setInviteEmails(e.target.value)}
                        />
                    </div>
                    <DialogFooter className="mt-4">
                        <Button variant="outline" onClick={() => setInviteOpen(false)}>
                            Cancel
                        </Button>
                        <Button variant="success" onClick={onInviteUsers}>
                            Send invites
                        </Button>
                    </DialogFooter>
                </DialogContent>
            </Dialog>

            {/* Toasts */}
            <div className="fixed bottom-4 left-4 right-4 z-[100] space-y-2 sm:left-auto">
                {toasts.map((t) => {
                    const klass =
                        t.kind === "success"
                            ? "border-emerald-200 bg-emerald-50 text-emerald-900 dark:border-emerald-700 dark:bg-emerald-900/20 dark:text-emerald-200"
                            : t.kind === "destructive"
                                ? "border-red-200 bg-red-50 text-red-900 dark:border-red-700 dark:bg-red-900/20 dark:text-red-200"
                                : t.kind === "warning"
                                    ? "border-amber-300 bg-amber-50 text-amber-900 dark:border-amber-600 dark:bg-amber-900/20 dark:text-amber-200"
                                    : "border-border bg-card text-card-foreground";

                    return (
                        <div
                            key={t.id}
                            className={cn("w-full sm:w-[340px] rounded-md border px-4 py-3 shadow-md", klass)}
                        >
                            <div className="text-sm font-medium">{t.title}</div>
                            {t.desc ? <div className="mt-1 text-xs opacity-90">{t.desc}</div> : null}
                        </div>
                    );
                })}
            </div>
        </PageShell>
    );
}