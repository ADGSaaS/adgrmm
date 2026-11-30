// Removing a Windows program by its own registry entry: the parts that need no database.
//
// The target is the stable id the device itself reported for one of its Uninstall keys (agent_software.reg_id). The request never carries a
// command, a file name or a program name to match: the agent finds the key by id on its own registry, builds the command from what the
// program registered, and refuses anything it should not remove. This file only checks the request and says, in words, what is not possible.

export const REG_ID = /^[0-9a-f]{20}$/;
export const UNINSTALL_MODES = ["auto", "custom", "interactive"] as const;
export type UninstallMode = (typeof UNINSTALL_MODES)[number];

/** What the agent reports about how an item could be removed (facts only). */
export type UninstallInfo = {
    /** msi, quiet (the program's own QuietUninstallString), known (decided on the device), none, or refused. */
    silent: "msi" | "quiet" | "known" | "none" | "refused";
    hasUninstallString: boolean;
    msi: boolean;
    refused: string | null;
    security: boolean;
};

const SILENT_VALUES = new Set(["msi", "quiet", "known", "none", "refused"]);

/** What a report is allowed to put in the database: known keys only, with the right types. Anything else is dropped. */
export function cleanUninstallInfo(raw: unknown): UninstallInfo | null {
    if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
    const r = raw as Record<string, unknown>;
    const silent = typeof r.silent === "string" && SILENT_VALUES.has(r.silent) ? (r.silent as UninstallInfo["silent"]) : "none";
    const refused = typeof r.refused === "string" && r.refused.trim() ? r.refused.replace(/[\u0000-\u001f]/g, " ").trim().slice(0, 300) : null;
    return {
        silent: refused ? "refused" : silent,
        hasUninstallString: r.hasUninstallString === true,
        msi: r.msi === true,
        refused,
        security: r.security === true,
    };
}

export function cleanRegId(raw: unknown): string | null {
    const s = typeof raw === "string" ? raw.trim().toLowerCase() : "";
    return REG_ID.test(s) ? s : null;
}

/** Custom switches: one short line, no shell characters. (They are never run through a shell either; the agent checks them again.) */
export function cleanCustomArgs(raw: unknown): string | null {
    if (raw === undefined || raw === null || raw === "") return null;
    if (typeof raw !== "string") throw new Error("customArgs must be text.");
    const s = raw.trim();
    if (!s) return null;
    if (s.length > 200) throw new Error("customArgs is longer than 200 characters.");
    if (/[\u0000-\u001f\u007f]/.test(s)) throw new Error("customArgs has control characters.");
    if (/[&|;<>^%`$!]/.test(s)) throw new Error("customArgs may not contain & | ; < > ^ % ` $ or !.");
    if (!/^[A-Za-z0-9 /\-_=.:,"'\\()+@#*{}[\]]+$/.test(s)) throw new Error("customArgs has characters that are not allowed in a switch.");
    return s;
}

export type RegistryUninstallInput = {
    regId?: unknown;
    mode?: unknown;
    customArgs?: unknown;
    confirmSecurity?: unknown;
    timeoutMinutes?: unknown;
};

export type InventoryItem = { name: string; regId: string | null; scope: "machine" | "user"; user: string | null; info: UninstallInfo | null };

export class UninstallRefusal extends Error {
    constructor(message: string, readonly status: 400 | 409 = 409) { super(message); }
}

/**
 * The signed task payload for one removal, or an UninstallRefusal saying why not. Pure: the caller has already looked the item up
 * in the device's own inventory by regId.
 */
export function buildRegistryPayload(input: RegistryUninstallInput, item: InventoryItem): Record<string, unknown> {
    const mode = typeof input.mode === "string" ? input.mode : "auto";
    if (!(UNINSTALL_MODES as readonly string[]).includes(mode)) throw new UninstallRefusal("mode must be auto, custom or interactive.", 400);
    let customArgs: string | null;
    try { customArgs = cleanCustomArgs(input.customArgs); } catch (e) { throw new UninstallRefusal((e as Error).message, 400); }
    if (mode === "custom" && !customArgs) throw new UninstallRefusal("Enter the switches to add, or choose another method.", 400);
    if (mode !== "custom" && customArgs) throw new UninstallRefusal("Switches are only used with the custom method.", 400);
    if (!item.regId) throw new UninstallRefusal("This item has no registry entry on record, so it cannot be removed this way.", 409);

    const info = item.info;
    if (info?.refused) throw new UninstallRefusal(info.refused, 409);
    const confirm = input.confirmSecurity === true;
    if (info?.security && !confirm) throw new UninstallRefusal(`${item.name} looks like security software. Removing it leaves the device less protected. Confirm that you mean it, then try again.`, 409);
    if (mode === "auto" && info && !info.hasUninstallString) throw new UninstallRefusal("This program registered no uninstall command.", 409);
    if (item.scope === "user" && !item.user) throw new UninstallRefusal("This is a per-user program but its owner is not on record.", 409);

    let timeoutMinutes: number | undefined;
    if (input.timeoutMinutes !== undefined && input.timeoutMinutes !== null && input.timeoutMinutes !== "") {
        const n = Number(input.timeoutMinutes);
        if (!Number.isInteger(n) || n < 1 || n > 60) throw new UninstallRefusal("timeoutMinutes must be 1 to 60.", 400);
        timeoutMinutes = n;
    }
    return {
        action: "uninstall",
        method: "registry",
        regId: item.regId,
        name: item.name.slice(0, 200),
        mode,
        ...(customArgs ? { customArgs } : {}),
        ...(confirm ? { confirmSecurity: true } : {}),
        ...(timeoutMinutes ? { timeoutMinutes } : {}),
        // The user is shown in the history; the agent decides who the removal runs as from its own registry, not from this.
        ...(item.scope === "user" && item.user ? { runAs: { user: item.user } } : {}),
    };
}
