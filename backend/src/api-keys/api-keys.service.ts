// backend/src/api-keys/api-keys.service.ts
//
// Per-user API keys for /api/v1. A key belongs to a person and can never do more than that person can: their rights (role and group
// permissions, and the customers they are limited to) are read again on every call, so taking a right away from the person takes it
// from every key at once. A key can be narrowed further: scopes, script ids, customers, devices, a lifetime, source addresses.
import { BadRequestException, ForbiddenException, Injectable, NotFoundException } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { isCanonicalUuid } from "../common/agent-lookup.util";
import { PrismaService } from "../storage/prisma.service";
import { permsForRoles } from "../auth/policy";
import { queryUserIdentityById } from "../auth/user-identity.util";
import { AuditService } from "../audit/audit.service";
import { ClientAccessService, type AccessScope } from "../reports/client-access.service";
import {
    API_SCOPES, ALL_SCOPES, cleanIpEntry, displayId, ipAllowed, isScope, makeToken, newKeyId, newSecret, parseToken, secretMatches, sha256Hex,
    type ApiScope,
} from "./api-key.util";

export type CreateKeyInput = {
    name: string;
    scopes: string[];
    scriptIds?: string[] | null;
    customerIds?: string[] | null;
    deviceIds?: string[] | null;
    ipAllow?: string[] | null;
    expiresAt?: string | null;
    rateLimitPerMin?: number;
};

type KeyRow = {
    id: string; key_id: string; user_id: string; name: string; secret_hash: string; scopes: string[];
    script_ids: string[] | null; customer_ids: string[] | null; device_ids: string[] | null; ip_allow: string[] | null;
    rate_limit_per_min: number; expires_at: Date | null; created_at: Date; last_used_at: Date | null; last_used_ip: string | null;
    use_count: string | number; revoked_at: Date | null; revoked_by: string | null; rotated_from_id: string | null;
    owner_email?: string | null;
};

/** What a verified call knows about its key. Nothing in here is a secret. */
export type ApiPrincipal = {
    keyRowId: string;
    keyId: string;
    name: string;
    userId: string;
    userEmail: string;
    scopes: ApiScope[];
    scriptIds: string[] | null;
    customerIds: string[] | null;
    deviceIds: string[] | null;
    rateLimitPerMin: number;
    permissions: Set<string>;
    /** The customers, sites and tags the person is limited to; null = no limit. */
    userScope: AccessScope | null;
};

export class ApiAuthError extends Error {
    constructor(readonly status: 401 | 403, readonly code: string, message: string, readonly keyRowId?: string, readonly userId?: string) { super(message); }
}

const MAX_ACTIVE_KEYS_PER_USER = 25;
const MAX_LIST = 200;
// A key that does not exist is compared against this, so a wrong id and a wrong secret take about the same time.
const DUMMY_HASH = sha256Hex("no-such-key");

const present = (r: KeyRow) => ({
    id: r.id,
    keyId: displayId(r.key_id),
    name: r.name,
    scopes: r.scopes,
    scriptIds: r.script_ids,
    customerIds: r.customer_ids,
    deviceIds: r.device_ids,
    ipAllow: r.ip_allow,
    rateLimitPerMin: r.rate_limit_per_min,
    expiresAt: r.expires_at,
    createdAt: r.created_at,
    lastUsedAt: r.last_used_at,
    lastUsedIp: r.last_used_ip,
    useCount: Number(r.use_count),
    revokedAt: r.revoked_at,
    rotatedFromId: r.rotated_from_id,
    status: r.revoked_at ? "revoked" : r.expires_at && r.expires_at.getTime() <= Date.now() ? "expired" : "active",
    owner: r.owner_email != null ? { id: r.user_id, email: r.owner_email } : { id: r.user_id },
});

const uuidList = (raw: unknown, label: string): string[] | null => {
    if (raw === undefined || raw === null) return null;
    if (!Array.isArray(raw)) throw new BadRequestException(`${label} must be a list of ids.`);
    if (raw.length === 0) return null;
    if (raw.length > 500) throw new BadRequestException(`${label} has too many entries.`);
    const out = [...new Set(raw.map((v) => String(v)))];
    if (!out.every(isCanonicalUuid)) throw new BadRequestException(`${label} must hold ids only.`);
    return out;
};

@Injectable()
export class ApiKeysService {
    constructor(private readonly prisma: PrismaService, private readonly access: ClientAccessService, private readonly audit: AuditService) { }

    /** Everything the person's role and groups allow: the same union the permission guard builds. */
    async permissionsOf(userId: string): Promise<{ perms: Set<string>; email: string; status: string } | null> {
        const row = await queryUserIdentityById(this.prisma, userId);
        if (!row) return null;
        const names: string[] = (Array.isArray(row.roles) ? row.roles : []).map((r: any) => String(r?.name ?? r).trim()).filter(Boolean);
        const perms = new Set<string>((row.permissions ?? []).map((p) => String(p).toLowerCase()));
        for (const p of permsForRoles(names)) perms.add(String(p).toLowerCase());
        return { perms, email: String(row.email), status: row.status };
    }

    /* ------------------------------ lifecycle ------------------------------ */

    async create(userId: string, input: CreateKeyInput, opts: { rotatedFromId?: string } = {}) {
        const name = String(input.name ?? "").trim();
        if (!name) throw new BadRequestException("Give the key a name.");
        if (name.length > 120) throw new BadRequestException("That name is too long.");

        const scopes = [...new Set((input.scopes ?? []).map(String))];
        if (scopes.length === 0) throw new BadRequestException("Choose at least one scope.");
        const unknown = scopes.filter((s) => !isScope(s));
        if (unknown.length) throw new BadRequestException(`Unknown scope: ${unknown.join(", ")}. Scopes are ${ALL_SCOPES.join(", ")}.`);

        // a key never exceeds its owner: every scope needs the right behind it
        const me = await this.permissionsOf(userId);
        if (!me) throw new NotFoundException("That person does not exist.");
        for (const s of scopes as ApiScope[]) {
            if (!me.perms.has(API_SCOPES[s].permission)) throw new ForbiddenException(`You cannot give a key the scope ${s}: it needs the right "${API_SCOPES[s].permission}", which you do not hold.`);
        }

        const scriptIds = uuidList(input.scriptIds, "The script list");
        const customerIds = uuidList(input.customerIds, "The customer list");
        const deviceIds = uuidList(input.deviceIds, "The device list");
        if (scriptIds) {
            const n = await this.prisma.automations.count({ where: { id: { in: scriptIds }, type: "script" } });
            if (n !== scriptIds.length) throw new BadRequestException("One of those scripts does not exist.");
        }
        // a limited person cannot name a customer or device outside their own list
        const scope = await this.access.scopeFor(userId);
        if (customerIds) {
            const n = await this.prisma.clients.count({ where: { id: { in: customerIds } } });
            if (n !== customerIds.length) throw new BadRequestException("One of those customers does not exist.");
            if (scope) {
                const visible = new Set((await this.access.visibleClientsFor(userId)) ?? []);
                if (customerIds.some((c) => !visible.has(c))) throw new ForbiddenException("You do not have access to one of those customers.");
            }
        }
        if (deviceIds) {
            const n = await this.prisma.devices.count({ where: { id: { in: deviceIds } } });
            if (n !== deviceIds.length) throw new BadRequestException("One of those devices does not exist.");
            for (const d of deviceIds) if (!(await this.access.canSeeDevice(scope, d))) throw new ForbiddenException("You do not have access to one of those devices.");
        }

        let ipAllow: string[] | null = null;
        if (input.ipAllow && input.ipAllow.length) {
            ipAllow = [];
            for (const raw of input.ipAllow) {
                const clean = cleanIpEntry(raw);
                if (!clean) throw new BadRequestException(`"${String(raw).slice(0, 64)}" is not an IP address or range (for example 203.0.113.7 or 203.0.113.0/24).`);
                ipAllow.push(clean);
            }
            if (ipAllow.length > 50) throw new BadRequestException("That is too many addresses (50 at most).");
        }

        let expiresAt: Date | null = null;
        if (input.expiresAt) {
            expiresAt = new Date(input.expiresAt);
            if (Number.isNaN(expiresAt.getTime())) throw new BadRequestException("The expiry is not a date.");
            if (expiresAt.getTime() <= Date.now()) throw new BadRequestException("The expiry must be in the future.");
            if (expiresAt.getTime() > Date.now() + 5 * 365 * 86_400_000) throw new BadRequestException("A key can last at most five years.");
        }

        const rate = input.rateLimitPerMin === undefined ? 60 : Number(input.rateLimitPerMin);
        if (!Number.isInteger(rate) || rate < 1 || rate > 1000) throw new BadRequestException("The rate limit is calls per minute, from 1 to 1000.");

        const active = (await this.prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM public.api_keys WHERE user_id = ${userId}::uuid AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > now())`)[0]?.n ?? 0;
        if (active >= MAX_ACTIVE_KEYS_PER_USER) throw new BadRequestException(`You already have ${MAX_ACTIVE_KEYS_PER_USER} active keys. Revoke one you no longer use.`);

        const keyId = newKeyId();
        const secret = newSecret();
        const rows = await this.prisma.$queryRaw<KeyRow[]>`
            INSERT INTO public.api_keys (key_id, user_id, name, secret_hash, scopes, script_ids, customer_ids, device_ids, ip_allow, rate_limit_per_min, expires_at, rotated_from_id)
            VALUES (${keyId}, ${userId}::uuid, ${name}, ${sha256Hex(secret)}, ${scopes}::text[], ${scriptIds}::uuid[], ${customerIds}::uuid[], ${deviceIds}::uuid[],
                    ${ipAllow}::text[], ${rate}, ${expiresAt}, ${opts.rotatedFromId ?? null}::uuid)
            RETURNING *`;
        // the only time the secret exists outside the caller's own copy
        return { ...present(rows[0]), token: makeToken(keyId, secret) };
    }

    private async rowFor(id: string): Promise<KeyRow> {
        if (!isCanonicalUuid(id)) throw new NotFoundException("API key not found.");
        const rows = await this.prisma.$queryRaw<KeyRow[]>`SELECT k.*, u.email::text AS owner_email FROM public.api_keys k JOIN public.users u ON u.id = k.user_id WHERE k.id = ${id}::uuid`;
        if (!rows[0]) throw new NotFoundException("API key not found.");
        return rows[0];
    }

    async listMine(userId: string) {
        const rows = await this.prisma.$queryRaw<KeyRow[]>`SELECT k.*, u.email::text AS owner_email FROM public.api_keys k JOIN public.users u ON u.id = k.user_id WHERE k.user_id = ${userId}::uuid ORDER BY k.created_at DESC LIMIT ${MAX_LIST}`;
        return { items: rows.map(present), scopes: Object.entries(API_SCOPES).map(([scope, v]) => ({ scope, label: v.label, requires: v.permission })) };
    }

    async listAll() {
        const rows = await this.prisma.$queryRaw<KeyRow[]>`SELECT k.*, u.email::text AS owner_email FROM public.api_keys k JOIN public.users u ON u.id = k.user_id ORDER BY k.created_at DESC LIMIT ${MAX_LIST}`;
        return { items: rows.map(present) };
    }

    /** Owners may revoke their own keys; `any` is for administrators. Revoking twice is harmless. */
    async revoke(id: string, byUserId: string, opts: { any: boolean }) {
        const row = await this.rowFor(id);
        if (!opts.any && row.user_id !== byUserId) throw new NotFoundException("API key not found.");
        if (!row.revoked_at) {
            await this.prisma.$executeRaw`UPDATE public.api_keys SET revoked_at = now(), revoked_by = ${byUserId}::uuid WHERE id = ${id}::uuid AND revoked_at IS NULL`;
        }
        return { id, keyId: displayId(row.key_id), revoked: true, name: row.name, ownerId: row.user_id };
    }

    /**
     * A new key with the same settings and a new secret. The old key stops at once, or after `graceMinutes` (so a caller can switch over
     * without a gap): its expiry is brought forward to then, never pushed back.
     */
    async rotate(id: string, byUserId: string, graceMinutes = 0) {
        const row = await this.rowFor(id);
        if (row.user_id !== byUserId) throw new NotFoundException("API key not found.");
        if (row.revoked_at) throw new BadRequestException("That key is already revoked.");
        if (row.expires_at && row.expires_at.getTime() <= Date.now()) throw new BadRequestException("That key has expired. Make a new one.");
        const grace = Math.min(Math.max(Math.floor(Number(graceMinutes) || 0), 0), 24 * 60);
        const made = await this.create(byUserId, {
            name: row.name,
            scopes: row.scopes,
            scriptIds: row.script_ids,
            customerIds: row.customer_ids,
            deviceIds: row.device_ids,
            ipAllow: row.ip_allow,
            rateLimitPerMin: row.rate_limit_per_min,
            // a rotated key does not start a new, longer life than the old one had
            expiresAt: row.expires_at ? row.expires_at.toISOString() : null,
        }, { rotatedFromId: row.id });
        if (grace === 0) {
            await this.prisma.$executeRaw`UPDATE public.api_keys SET revoked_at = now(), revoked_by = ${byUserId}::uuid WHERE id = ${id}::uuid AND revoked_at IS NULL`;
        } else {
            await this.prisma.$executeRaw`UPDATE public.api_keys SET expires_at = LEAST(COALESCE(expires_at, 'infinity'::timestamptz), now() + make_interval(mins => ${grace}::int)) WHERE id = ${id}::uuid`;
        }
        return { ...made, rotatedFrom: displayId(row.key_id), oldKeyStopsAt: grace === 0 ? "now" : new Date(Date.now() + grace * 60_000).toISOString() };
    }

    /* ------------------------------ verifying ------------------------------ */

    /** Checks a presented token and the address it came from. Throws ApiAuthError with a code a caller can act on. */
    async authenticate(token: string, ip: string | null): Promise<ApiPrincipal> {
        const parsed = parseToken(token);
        if (!parsed) throw new ApiAuthError(401, "invalid_api_key", "The API key is not valid.");

        const rows = await this.prisma.$queryRaw<KeyRow[]>`SELECT * FROM public.api_keys WHERE key_id = ${parsed.keyId}`;
        const row = rows[0];
        const ok = secretMatches(parsed.secret, row?.secret_hash ?? DUMMY_HASH);
        if (!row || !ok) throw new ApiAuthError(401, "invalid_api_key", "The API key is not valid.");

        if (row.revoked_at) throw new ApiAuthError(401, "key_revoked", "That API key has been revoked.", row.id, row.user_id);
        if (row.expires_at && row.expires_at.getTime() <= Date.now()) throw new ApiAuthError(401, "key_expired", "That API key has expired.", row.id, row.user_id);
        if (!ipAllowed(row.ip_allow, ip)) throw new ApiAuthError(403, "ip_not_allowed", "This key may not be used from this address.", row.id, row.user_id);

        const owner = await this.permissionsOf(row.user_id);
        if (!owner || owner.status !== "active") throw new ApiAuthError(401, "owner_disabled", "The person this key belongs to is no longer active.", row.id, row.user_id);

        // what was written about the call is a convenience; it never blocks the call
        void this.prisma.$executeRaw`UPDATE public.api_keys SET last_used_at = now(), last_used_ip = ${ip}, use_count = use_count + 1 WHERE id = ${row.id}::uuid`.catch(() => { });

        return {
            keyRowId: row.id,
            keyId: displayId(row.key_id),
            name: row.name,
            userId: row.user_id,
            userEmail: owner.email,
            scopes: row.scopes.filter(isScope),
            scriptIds: row.script_ids,
            customerIds: row.customer_ids,
            deviceIds: row.device_ids,
            rateLimitPerMin: row.rate_limit_per_min,
            permissions: owner.perms,
            userScope: await this.access.scopeFor(row.user_id),
        };
    }

    /** Scope held by the key AND the right behind it held by the owner right now. */
    can(p: ApiPrincipal, scope: ApiScope): boolean {
        return p.scopes.includes(scope) && p.permissions.has(API_SCOPES[scope].permission);
    }

    /** Devices this key may see: the person's own customers, narrowed by the key's customer and device lists. */
    deviceWhere(p: ApiPrincipal): Prisma.devicesWhereInput {
        const and: Prisma.devicesWhereInput[] = [];
        if (p.userScope) and.push(this.access.deviceWhere(p.userScope));
        if (p.customerIds) and.push({ sites: { client_id: { in: p.customerIds } } });
        if (p.deviceIds) and.push({ id: { in: p.deviceIds } });
        return and.length ? { AND: and } : {};
    }

    async recordFailure(req: any, code: string, ip: string | null, keyRowId?: string, userId?: string) {
        await this.audit.record({ action: "api.auth_failed", category: "api", outcome: "failure", actorUserId: userId ?? null, targetType: keyRowId ? "api_key" : null, targetId: keyRowId ?? null, req, details: { reason: code, ip, path: String(req?.originalUrl ?? "").split("?")[0] } });
    }
}
