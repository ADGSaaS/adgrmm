// Importing BookStack content into the knowledge base. The connection (address and API token, sealed at rest), a browse of
// shelves, books, chapters and pages, and import runs: a dry run that plans everything and changes nothing, and a real run that
// creates or updates articles. Everything imported is remembered (BookStack page id and its updated_at), so running it again
// updates what changed and skips the rest, and a run can be undone from its summary.
import { BadRequestException, ConflictException, Injectable, Logger, NotFoundException, OnModuleInit } from "@nestjs/common";
import { Prisma } from "@prisma/client";
import { createHash } from "node:crypto";
import * as fs from "node:fs";
import * as path from "node:path";
import { AuditService } from "../audit/audit.service";
import { isCanonicalUuid } from "../common/agent-lookup.util";
import { decryptSecret, encryptSecret } from "../common/secret-box";
import { PrismaService } from "../storage/prisma.service";
import { BookstackClient, BookstackError, normalizeBaseUrl } from "./bookstack.client";
import { convertHtml } from "./html-to-markdown";
import { KbActor, KbService, MAX_BODY, MAX_TITLE } from "./kb.service";
import type { SaveBookstackConnectionDto, StartBookstackImportDto, TestBookstackConnectionDto } from "./kb-import.dto";

const MAX_LOG = 600;
const MAX_ITEMS = 5000;
const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_IMAGES_PER_PAGE = 60;
const IMAGE_TYPES: { ext: string; test: (b: Buffer) => boolean }[] = [
    { ext: "png", test: (b) => b.length > 8 && b[0] === 0x89 && b[1] === 0x50 && b[2] === 0x4e && b[3] === 0x47 },
    { ext: "jpg", test: (b) => b.length > 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff },
    { ext: "gif", test: (b) => b.length > 6 && b.subarray(0, 4).toString("latin1") === "GIF8" },
    { ext: "webp", test: (b) => b.length > 12 && b.subarray(0, 4).toString("latin1") === "RIFF" && b.subarray(8, 12).toString("latin1") === "WEBP" },
];

export type ConnectionView = {
    configured: boolean;
    baseUrl: string | null;
    tokenIdHint: string | null;
    allowLan: boolean;
    lastTestAt: string | null;
    lastTestOk: boolean | null;
    lastTestMessage: string | null;
};

type Secrets = { baseUrl: string; tokenId: string; tokenSecret: string; allowLan: boolean };

type Plan = {
    id: number; name: string; updatedAt: string; draft: boolean;
    bookId: number; bookName: string; chapterId: number | null; chapterName: string | null;
    detail?: any;
};

export type ItemAction = "created" | "updated" | "skipped" | "conflict" | "failed" | "unimportable";
export type JobItem = {
    pageId: number; title: string; action: ItemAction; reason?: string; articleId?: string; category?: string | null;
    warnings?: string[]; images?: number; versionBefore?: number; versionAfter?: number; prevExternalUpdatedAt?: string | null;
};

type Progress = {
    phase: string; total: number | null; done: number; created: number; updated: number; skipped: number; conflicts: number; failed: number; unimportable: number;
    images: { found: number; saved: number; failed: number }; categoriesCreated: number;
};
const freshProgress = (): Progress => ({ phase: "starting", total: null, done: 0, created: 0, updated: 0, skipped: 0, conflicts: 0, failed: 0, unimportable: 0, images: { found: 0, saved: 0, failed: 0 }, categoriesCreated: 0 });

type LogLine = { at: string; level: "info" | "warn" | "error"; message: string };

type Mapping = { books: "category" | "single" | "none"; singleCategoryId: string | null; chapters: "tag" | "subcategory" | "none" };
type Options = { selection: { books: number[]; chapters: number[]; pages: number[] }; mapping: Mapping; status: "draft" | "published"; overwriteLocalEdits: boolean; downloadImages: boolean };

type Ctx = {
    orgId: string; jobId: string; actor: KbActor; client: BookstackClient; source: string; dryRun: boolean; opts: Options;
    progress: Progress; log: LogLine[]; items: JobItem[]; categories: { id: string | null; name: string; created: boolean }[];
    catCache: Map<string, string | null>; lastFlush: number;
};

export type JobView = {
    id: string; source: string; dryRun: boolean; status: string; options: unknown; progress: unknown; summary: unknown; log: LogLine[];
    message: string | null; undoneAt: string | null; createdAt: string; startedAt: string | null; finishedAt: string | null;
};

const msg = (e: unknown) => String((e as any)?.message ?? e).slice(0, 300);
const sha = (s: string) => createHash("sha256").update(s).digest("hex");

/** A BookStack tag as one of ours: lower case, no spaces, at most 40 characters. */
function tagOf(name: unknown, value: unknown): string | null {
    const raw = `${String(name ?? "").trim()}${String(value ?? "").trim() ? `-${String(value).trim()}` : ""}`;
    const t = raw.toLowerCase().replace(/\s+/g, "-").replace(/[^\p{L}\p{N}_.-]/gu, "").replace(/^-+|-+$/g, "").slice(0, 40);
    return t || null;
}

@Injectable()
export class KbImportService implements OnModuleInit {
    private readonly log = new Logger(KbImportService.name);
    private readonly running = new Map<string, Promise<void>>();
    private readonly cancelled = new Set<string>();

    /** The call that leaves this server, kept in one place so tests can point it at a stand-in BookStack. */
    makeClient = (c: Secrets) => new BookstackClient(c.baseUrl, c.tokenId, c.tokenSecret, { allowLan: c.allowLan, allowPrivate: process.env.ALLOW_PRIVATE_WEBHOOKS === "true", minDelayMs: 40 });
    uploadDir = path.join(process.cwd(), "public", "uploads", "kb");

    constructor(private readonly prisma: PrismaService, private readonly kb: KbService, private readonly audit: AuditService) { }

    async onModuleInit() {
        await this.prisma.kb_import_jobs.updateMany({
            where: { status: "running" },
            data: { status: "interrupted", message: "The server restarted during this import. What was already imported is kept, and running it again skips it.", finished_at: new Date(), updated_at: new Date() },
        }).catch(() => undefined);
    }

    async waitFor(jobId: string) {
        await this.running.get(jobId);
    }

    /* ----------------------------- the connection ----------------------------- */

    private connectionView(c: { base_url: string; token_id: string; allow_lan: boolean; last_test_at: Date | null; last_test_ok: boolean | null; last_test_message: string | null } | null): ConnectionView {
        if (!c) return { configured: false, baseUrl: null, tokenIdHint: null, allowLan: false, lastTestAt: null, lastTestOk: null, lastTestMessage: null };
        let hint: string | null = null;
        try { const id = decryptSecret(c.token_id); hint = id.length > 4 ? `…${id.slice(-4)}` : "…"; } catch { hint = null; }
        return { configured: true, baseUrl: c.base_url, tokenIdHint: hint, allowLan: c.allow_lan, lastTestAt: c.last_test_at?.toISOString() ?? null, lastTestOk: c.last_test_ok, lastTestMessage: c.last_test_message };
    }

    async getConnection(orgId: string): Promise<ConnectionView> {
        return this.connectionView(await this.prisma.kb_bookstack_connections.findUnique({ where: { organization_id: orgId } }));
    }

    private async secretsOf(orgId: string): Promise<Secrets> {
        const c = await this.prisma.kb_bookstack_connections.findUnique({ where: { organization_id: orgId } });
        if (!c) throw new ConflictException("Connect to BookStack first: enter its address and an API token.");
        try {
            return { baseUrl: c.base_url, tokenId: decryptSecret(c.token_id), tokenSecret: decryptSecret(c.token_secret), allowLan: c.allow_lan };
        } catch {
            throw new ConflictException("The saved token cannot be read with this server's encryption key. Enter the token again.");
        }
    }

    private parseBase(input: unknown): string {
        try {
            return normalizeBaseUrl(input);
        } catch (e) {
            throw new BadRequestException(msg(e));
        }
    }

    /** What to connect with: what was typed, falling back to the saved values, and never the saved token for a different address. */
    private async resolveInput(orgId: string, d: Partial<SaveBookstackConnectionDto>): Promise<Secrets> {
        const saved = await this.prisma.kb_bookstack_connections.findUnique({ where: { organization_id: orgId } });
        const baseUrl = d.baseUrl !== undefined && String(d.baseUrl).trim() ? this.parseBase(d.baseUrl) : saved?.base_url;
        if (!baseUrl) throw new BadRequestException("Enter the address of your BookStack, like https://wiki.example.com.");
        const sameHost = !!saved && saved.base_url.toLowerCase() === baseUrl.toLowerCase();
        let tokenId = String(d.tokenId ?? "").trim();
        let tokenSecret = String(d.tokenSecret ?? "").trim();
        if (saved && sameHost) {
            try {
                tokenId = tokenId || decryptSecret(saved.token_id);
                tokenSecret = tokenSecret || decryptSecret(saved.token_secret);
            } catch { /* entered again below */ }
        }
        if (!tokenId || !tokenSecret) {
            throw new BadRequestException(saved && !sameHost ? "The address changed, so enter the token ID and secret again: a saved token is never sent to a different address." : "Enter the token ID and the token secret. In BookStack: your profile, then API Tokens.");
        }
        return { baseUrl, tokenId, tokenSecret, allowLan: d.allowLan !== undefined ? d.allowLan === true : (sameHost ? saved!.allow_lan : false) };
    }

    async saveConnection(orgId: string, userId: string | null, d: SaveBookstackConnectionDto): Promise<ConnectionView> {
        const s = await this.resolveInput(orgId, d);
        const data = { base_url: s.baseUrl, token_id: encryptSecret(s.tokenId), token_secret: encryptSecret(s.tokenSecret), allow_lan: s.allowLan, last_test_at: null, last_test_ok: null, last_test_message: null, updated_by: userId, updated_at: new Date() };
        const c = await this.prisma.kb_bookstack_connections.upsert({ where: { organization_id: orgId }, create: { organization_id: orgId, ...data }, update: data });
        return this.connectionView(c);
    }

    async deleteConnection(orgId: string) {
        await this.prisma.kb_bookstack_connections.deleteMany({ where: { organization_id: orgId } });
        return { ok: true };
    }

    async testConnection(orgId: string, d: TestBookstackConnectionDto) {
        const typed = !!(d?.baseUrl || d?.tokenId || d?.tokenSecret || d?.allowLan !== undefined);
        const s = typed ? await this.resolveInput(orgId, d) : await this.secretsOf(orgId);
        const client = this.makeClient(s);
        let result: { ok: boolean; message: string; books?: number; pages?: number; version?: string | null };
        try {
            const books = await client.get<{ total?: number }>("/api/books", { count: 1 });
            const pages = await client.get<{ total?: number }>("/api/pages", { count: 1 }).catch(() => ({ total: undefined }));
            const sys = await client.get<{ version?: string }>("/api/system").catch(() => null);
            result = { ok: true, message: "Connected.", books: Number(books?.total ?? 0), pages: pages.total === undefined ? undefined : Number(pages.total), version: sys?.version ?? null };
        } catch (e) {
            result = { ok: false, message: msg(e) };
        }
        if (!typed) {
            await this.prisma.kb_bookstack_connections.updateMany({ where: { organization_id: orgId }, data: { last_test_at: new Date(), last_test_ok: result.ok, last_test_message: result.message.slice(0, 300) } }).catch(() => undefined);
        }
        return result;
    }

    /* ------------------------------- browsing ------------------------------- */

    private async clientFor(orgId: string) {
        const s = await this.secretsOf(orgId);
        return { client: this.makeClient(s), source: this.sourceOf(s.baseUrl) };
    }

    private sourceOf(baseUrl: string): string {
        const u = new URL(baseUrl);
        return `bookstack:${u.host}${u.pathname.replace(/\/+$/g, "")}`.toLowerCase();
    }

    private wrap<T>(p: Promise<T>): Promise<T> {
        return p.catch((e) => {
            if (e instanceof BookstackError) throw new BadRequestException(e.message);
            throw e;
        });
    }

    async browse(orgId: string) {
        const { client } = await this.clientFor(orgId);
        return this.wrap((async () => {
            const books = await client.all<any>("/api/books");
            const shelvesList = await client.all<any>("/api/shelves");
            const shelves: { id: number; name: string; bookIds: number[] }[] = [];
            for (const s of shelvesList.slice(0, 300)) {
                const d = await client.get<any>(`/api/shelves/${Number(s.id)}`).catch(() => null);
                shelves.push({ id: Number(s.id), name: String(s.name ?? ""), bookIds: Array.isArray(d?.books) ? d.books.map((b: any) => Number(b.id)) : [] });
            }
            return {
                books: books.map((b) => ({ id: Number(b.id), name: String(b.name ?? ""), description: String(b.description ?? "").slice(0, 200), updatedAt: String(b.updated_at ?? "") })),
                shelves,
                truncated: shelvesList.length > 300,
            };
        })());
    }

    async bookContents(orgId: string, bookId: number) {
        if (!Number.isInteger(bookId) || bookId < 1) throw new BadRequestException("That is not a book.");
        const { client, source } = await this.clientFor(orgId);
        const b = await this.wrap(client.get<any>(`/api/books/${bookId}`));
        const pageRow = (p: any) => ({ id: Number(p.id), name: String(p.name ?? ""), updatedAt: String(p.updated_at ?? ""), draft: p.draft === true });
        const ids: string[] = [];
        for (const c of b.contents ?? []) {
            if (c.type === "chapter") for (const p of c.pages ?? []) ids.push(String(p.id));
            else ids.push(String(c.id));
        }
        const links = ids.length ? await this.prisma.kb_external_links.findMany({ where: { organization_id: orgId, source, kind: "page", external_id: { in: ids } }, select: { external_id: true, external_updated_at: true } }) : [];
        const imported = new Map(links.map((l) => [l.external_id, l.external_updated_at]));
        const flag = (p: any) => ({ ...pageRow(p), imported: imported.has(String(p.id)), changedSinceImport: imported.has(String(p.id)) && imported.get(String(p.id)) !== String(p.updated_at ?? "") });
        return {
            id: Number(b.id),
            name: String(b.name ?? ""),
            items: (b.contents ?? []).map((c: any) => c.type === "chapter"
                ? { type: "chapter" as const, id: Number(c.id), name: String(c.name ?? ""), pages: (c.pages ?? []).map(flag) }
                : { type: "page" as const, ...flag(c) }),
        };
    }

    /* --------------------------------- jobs --------------------------------- */

    private view(j: any, withItems: boolean): JobView {
        const summary = (j.summary ?? {}) as any;
        return {
            id: j.id, source: j.source, dryRun: j.dry_run, status: j.status, options: j.options ?? {}, progress: j.progress ?? {},
            summary: withItems ? summary : { ...summary, items: undefined, itemCount: Array.isArray(summary.items) ? summary.items.length : 0 },
            log: Array.isArray(j.log) ? j.log : [], message: j.message ?? null, undoneAt: j.undone_at?.toISOString() ?? null,
            createdAt: j.created_at.toISOString(), startedAt: j.started_at?.toISOString() ?? null, finishedAt: j.finished_at?.toISOString() ?? null,
        };
    }

    async list(orgId: string): Promise<JobView[]> {
        const rows = await this.prisma.kb_import_jobs.findMany({ where: { organization_id: orgId }, orderBy: { created_at: "desc" }, take: 20 });
        return rows.map((r) => this.view(r, false));
    }

    private async find(orgId: string, id: string) {
        if (!isCanonicalUuid(id)) throw new NotFoundException("Import not found");
        const j = await this.prisma.kb_import_jobs.findFirst({ where: { id, organization_id: orgId } });
        if (!j) throw new NotFoundException("Import not found");
        return j;
    }

    async get(orgId: string, id: string): Promise<JobView> {
        return this.view(await this.find(orgId, id), true);
    }

    private async setJob(id: string, data: Prisma.kb_import_jobsUpdateInput) {
        await this.prisma.kb_import_jobs.update({ where: { id }, data: { ...data, updated_at: new Date() } });
    }

    private async anyActive(orgId: string) {
        return (await this.prisma.kb_import_jobs.count({ where: { organization_id: orgId, status: "running" } })) > 0;
    }

    async start(orgId: string, userId: string | null, d: StartBookstackImportDto): Promise<JobView> {
        const sel = { books: [...new Set(d.selection?.books ?? [])], chapters: [...new Set(d.selection?.chapters ?? [])], pages: [...new Set(d.selection?.pages ?? [])] };
        if (!sel.books.length && !sel.chapters.length && !sel.pages.length) throw new BadRequestException("Choose at least one book, chapter or page.");
        const mapping: Mapping = { books: d.mapping?.books ?? "category", singleCategoryId: d.mapping?.singleCategoryId ?? null, chapters: d.mapping?.chapters ?? "tag" };
        if (mapping.books === "single") {
            if (!mapping.singleCategoryId) throw new BadRequestException("Choose the category the articles go into.");
            const c = await this.prisma.kb_categories.findFirst({ where: { id: mapping.singleCategoryId, organization_id: orgId }, select: { id: true } });
            if (!c) throw new BadRequestException("That category does not exist.");
        }
        const opts: Options = { selection: sel, mapping, status: d.status === "published" ? "published" : "draft", overwriteLocalEdits: d.overwriteLocalEdits === true, downloadImages: d.downloadImages !== false };
        const dryRun = d.dryRun === true;
        const { client, source } = await this.clientFor(orgId);
        if (await this.anyActive(orgId)) throw new ConflictException("Another import is running. Wait for it to finish, or cancel it.");

        const job = await this.prisma.kb_import_jobs.create({
            data: { organization_id: orgId, source: "bookstack", dry_run: dryRun, status: "running", options: opts as unknown as Prisma.InputJsonValue, progress: freshProgress() as unknown as Prisma.InputJsonValue, created_by: userId, started_at: new Date() },
        });
        const ctx: Ctx = {
            orgId, jobId: job.id, actor: { orgId, userId, canWrite: true }, client, source, dryRun, opts, progress: freshProgress(), log: [], items: [], categories: [], catCache: new Map(), lastFlush: 0,
        };
        this.running.set(job.id, this.execute(ctx).finally(() => this.running.delete(job.id)));
        return this.get(orgId, job.id);
    }

    async cancel(orgId: string, id: string): Promise<JobView> {
        const j = await this.find(orgId, id);
        if (j.status !== "running") throw new ConflictException("That import is not running.");
        this.cancelled.add(id);
        if (!this.running.has(id)) await this.setJob(id, { status: "cancelled", finished_at: new Date(), message: "Cancelled." });
        return this.get(orgId, id);
    }

    private note(ctx: Ctx, level: LogLine["level"], message: string) {
        if (ctx.log.length < MAX_LOG) ctx.log.push({ at: new Date().toISOString(), level, message: message.slice(0, 300) });
        else if (ctx.log.length === MAX_LOG) ctx.log.push({ at: new Date().toISOString(), level: "warn", message: "The log is full; later lines are left out. The summary lists every page." });
    }

    private async flush(ctx: Ctx, force = false) {
        if (!force && Date.now() - ctx.lastFlush < 1500) return;
        ctx.lastFlush = Date.now();
        await this.setJob(ctx.jobId, { progress: ctx.progress as unknown as Prisma.InputJsonValue, log: ctx.log as unknown as Prisma.InputJsonValue }).catch(() => undefined);
    }

    /* ------------------------------ the run itself ------------------------------ */

    private async execute(ctx: Ctx) {
        try {
            ctx.progress.phase = "reading";
            this.note(ctx, "info", ctx.dryRun ? "Dry run: reading BookStack, nothing will be changed." : "Import started.");
            await this.flush(ctx, true);
            const plan = await this.resolvePlan(ctx);
            ctx.progress.total = plan.length;
            ctx.progress.phase = ctx.dryRun ? "planning" : "importing";
            await this.flush(ctx, true);
            for (const p of plan) {
                if (this.cancelled.has(ctx.jobId)) break;
                await this.importPage(ctx, p);
                ctx.progress.done++;
                await this.flush(ctx);
            }
            const cancelled = this.cancelled.has(ctx.jobId);
            ctx.progress.phase = cancelled ? "cancelled" : "done";
            const pr = ctx.progress;
            this.note(ctx, "info", `${cancelled ? "Cancelled" : "Finished"}: ${pr.created} ${ctx.dryRun ? "to create" : "created"}, ${pr.updated} ${ctx.dryRun ? "to update" : "updated"}, ${pr.skipped} unchanged, ${pr.conflicts} edited here, ${pr.unimportable} cannot be imported, ${pr.failed} failed.`);
            await this.setJob(ctx.jobId, {
                status: cancelled ? "cancelled" : "completed", finished_at: new Date(), progress: pr as unknown as Prisma.InputJsonValue, log: ctx.log as unknown as Prisma.InputJsonValue,
                summary: this.summaryOf(ctx) as unknown as Prisma.InputJsonValue, message: cancelled ? "Cancelled. What was imported so far is kept, and running it again skips it." : null,
            });
            if (!ctx.dryRun) await this.auditRun(ctx, cancelled ? "cancelled" : "completed");
        } catch (e) {
            this.note(ctx, "error", msg(e));
            await this.setJob(ctx.jobId, { status: "failed", finished_at: new Date(), message: msg(e), progress: ctx.progress as unknown as Prisma.InputJsonValue, log: ctx.log as unknown as Prisma.InputJsonValue, summary: this.summaryOf(ctx) as unknown as Prisma.InputJsonValue }).catch(() => undefined);
            if (!ctx.dryRun) await this.auditRun(ctx, "failed");
        } finally {
            this.cancelled.delete(ctx.jobId);
        }
    }

    private async auditRun(ctx: Ctx, outcome: string) {
        const p = ctx.progress;
        await this.audit.record({
            action: "kb.import.bookstack.finished", category: "kb", outcome: outcome === "failed" ? "failure" : "success", actorUserId: ctx.actor.userId,
            targetType: "kb_import_job", targetId: ctx.jobId, targetLabel: "BookStack import",
            details: { result: outcome, created: p.created, updated: p.updated, unchanged: p.skipped, editedHere: p.conflicts, cannotImport: p.unimportable, failed: p.failed, imagesSaved: p.images.saved },
        }).catch(() => undefined);
    }

    private summaryOf(ctx: Ctx) {
        return {
            counts: { ...ctx.progress, images: undefined, phase: undefined }, images: ctx.progress.images,
            categories: ctx.categories, items: ctx.items.slice(0, MAX_ITEMS), itemsTruncated: ctx.items.length > MAX_ITEMS,
        };
    }

    private async resolvePlan(ctx: Ctx): Promise<Plan[]> {
        const { client } = ctx;
        const sel = ctx.opts.selection;
        const plans = new Map<number, Plan>();
        const books = new Map<number, { name: string; pages: Plan[] }>();
        const chapters = new Map<number, string>();

        const loadBook = async (id: number) => {
            const hit = books.get(id);
            if (hit) return hit;
            const b = await client.get<any>(`/api/books/${id}`);
            const entry = { name: String(b.name ?? `Book ${id}`), pages: [] as Plan[] };
            const row = (p: any, chapterId: number | null, chapterName: string | null): Plan => ({ id: Number(p.id), name: String(p.name ?? ""), updatedAt: String(p.updated_at ?? ""), draft: p.draft === true, bookId: id, bookName: entry.name, chapterId, chapterName });
            for (const c of b.contents ?? []) {
                if (c.type === "chapter") {
                    chapters.set(Number(c.id), String(c.name ?? ""));
                    for (const p of c.pages ?? []) entry.pages.push(row(p, Number(c.id), String(c.name ?? "")));
                } else if (c.type === "page") entry.pages.push(row(c, null, null));
            }
            books.set(id, entry);
            return entry;
        };
        const add = (p: Plan) => { if (!plans.has(p.id)) plans.set(p.id, p); };

        for (const id of sel.books) {
            try { (await loadBook(id)).pages.forEach(add); this.note(ctx, "info", `Book ${id}: ${books.get(id)!.pages.length} pages.`); } catch (e) { this.note(ctx, "error", `Book ${id} could not be read: ${msg(e)}`); this.fatalOnly(e); }
        }
        for (const id of sel.chapters) {
            try {
                const c = await client.get<any>(`/api/chapters/${id}`);
                const book = await loadBook(Number(c.book_id));
                chapters.set(id, String(c.name ?? ""));
                for (const p of c.pages ?? []) add({ id: Number(p.id), name: String(p.name ?? ""), updatedAt: String(p.updated_at ?? ""), draft: p.draft === true, bookId: Number(c.book_id), bookName: book.name, chapterId: id, chapterName: String(c.name ?? "") });
            } catch (e) { this.note(ctx, "error", `Chapter ${id} could not be read: ${msg(e)}`); this.fatalOnly(e); }
        }
        for (const id of sel.pages) {
            if (plans.has(id)) continue;
            try {
                const p = await client.get<any>(`/api/pages/${id}`);
                const book = await loadBook(Number(p.book_id));
                let chapterName: string | null = null;
                if (p.chapter_id) {
                    chapterName = chapters.get(Number(p.chapter_id)) ?? null;
                    if (chapterName === null) { const c = await client.get<any>(`/api/chapters/${Number(p.chapter_id)}`).catch(() => null); chapterName = c ? String(c.name ?? "") : null; }
                }
                add({ id, name: String(p.name ?? ""), updatedAt: String(p.updated_at ?? ""), draft: p.draft === true, bookId: Number(p.book_id), bookName: book.name, chapterId: p.chapter_id ? Number(p.chapter_id) : null, chapterName, detail: p });
            } catch (e) { this.note(ctx, "error", `Page ${id} could not be read: ${msg(e)}`); this.fatalOnly(e); }
        }
        return [...plans.values()];
    }

    /** A refused token or an unreachable server ends the run; a missing page does not. */
    private fatalOnly(e: unknown) {
        if (e instanceof BookstackError && (e.fatal || e.status === 401)) throw e;
    }

    private count(ctx: Ctx, item: JobItem) {
        const p = ctx.progress;
        if (item.action === "created") p.created++;
        else if (item.action === "updated") p.updated++;
        else if (item.action === "skipped") p.skipped++;
        else if (item.action === "conflict") p.conflicts++;
        else if (item.action === "failed") p.failed++;
        else p.unimportable++;
        ctx.items.push(item);
    }

    private async categoryId(ctx: Ctx, kind: "book" | "chapter", extId: number, name: string): Promise<string | null> {
        const key = `${kind}:${extId}`;
        if (ctx.catCache.has(key)) return ctx.catCache.get(key)!;
        const label = name.trim().slice(0, 80) || "Imported";
        const link = await this.prisma.kb_external_links.findUnique({ where: { organization_id_source_kind_external_id: { organization_id: ctx.orgId, source: ctx.source, kind, external_id: String(extId) } } });
        let id: string | null = null;
        if (link?.local_id && await this.prisma.kb_categories.findFirst({ where: { id: link.local_id, organization_id: ctx.orgId }, select: { id: true } })) id = link.local_id;
        if (!id) {
            const found = await this.prisma.kb_categories.findFirst({ where: { organization_id: ctx.orgId, name: { equals: label, mode: "insensitive" } }, select: { id: true } });
            if (found) id = found.id;
            else if (ctx.dryRun) {
                ctx.categories.push({ id: null, name: label, created: true });
                ctx.progress.categoriesCreated++;
            } else {
                const c = await this.prisma.kb_categories.create({ data: { organization_id: ctx.orgId, name: label } });
                id = c.id;
                ctx.categories.push({ id, name: label, created: true });
                ctx.progress.categoriesCreated++;
                this.note(ctx, "info", `Category "${label}" created.`);
            }
            if (id && !ctx.dryRun) await this.setLink(ctx, kind, String(extId), id, null, null, null);
        }
        ctx.catCache.set(key, id);
        return id;
    }

    private async setLink(ctx: Ctx, kind: string, extId: string, localId: string | null, externalUpdatedAt: string | null, version: number | null, hash: string | null) {
        const data = { local_id: localId, external_updated_at: externalUpdatedAt, imported_version: version, content_hash: hash, updated_at: new Date() };
        await this.prisma.kb_external_links.upsert({
            where: { organization_id_source_kind_external_id: { organization_id: ctx.orgId, source: ctx.source, kind, external_id: extId } },
            create: { organization_id: ctx.orgId, source: ctx.source, kind, external_id: extId, ...data }, update: data,
        });
    }

    private async importPage(ctx: Ctx, p: Plan) {
        const title0 = p.name.trim() || `Page ${p.id}`;
        try {
            if (p.draft) { this.count(ctx, { pageId: p.id, title: title0, action: "unimportable", reason: "A draft in BookStack (it has not been published there)." }); return; }
            const link = await this.prisma.kb_external_links.findUnique({ where: { organization_id_source_kind_external_id: { organization_id: ctx.orgId, source: ctx.source, kind: "page", external_id: String(p.id) } } });
            const article = link?.local_id ? await this.prisma.kb_articles.findFirst({ where: { id: link.local_id, organization_id: ctx.orgId }, select: { id: true, version: true, title: true } }) : null;
            if (link && article && p.updatedAt && link.external_updated_at === p.updatedAt) {
                this.count(ctx, { pageId: p.id, title: article.title, action: "skipped", reason: "Unchanged in BookStack since it was imported.", articleId: article.id });
                return;
            }

            const page = p.detail ?? await ctx.client.get<any>(`/api/pages/${p.id}`);
            const warnings: string[] = [];
            let title = String(page.name ?? title0).trim() || title0;
            if (title.length > MAX_TITLE) { title = title.slice(0, MAX_TITLE); warnings.push(`The title was cut to ${MAX_TITLE} characters.`); }

            const markdown = typeof page.markdown === "string" && page.markdown.trim() ? page.markdown.replace(/\r\n?/g, "\n") : null;
            let body: string;
            if (markdown !== null) body = markdown;
            else {
                const r = convertHtml(String(page.raw_html || page.html || ""), { baseUrl: `${ctx.client.baseUrl}/` });
                body = r.markdown;
                warnings.push(...r.warnings);
            }
            if (/\{\{@\d+(#[\w-]+)?\}\}/.test(body)) warnings.push("It includes content from another page ({{@...}}), which is left as written.");
            if (Array.isArray(page.attachments) && page.attachments.length) warnings.push(`${page.attachments.length} attachment${page.attachments.length === 1 ? "" : "s"} in BookStack ${page.attachments.length === 1 ? "is" : "are"} not imported (the knowledge base keeps no files).`);

            const rehost = await this.rehostImages(ctx, body, warnings);
            body = rehost.body;

            if (body.length > MAX_BODY) {
                this.count(ctx, { pageId: p.id, title, action: "unimportable", reason: `Too long: ${body.length.toLocaleString()} characters, and an article can hold ${MAX_BODY.toLocaleString()}.`, warnings });
                return;
            }

            // where it goes
            const m = ctx.opts.mapping;
            let categoryId: string | null = null;
            let categoryName: string | null = null;
            if (m.chapters === "subcategory" && p.chapterId && p.chapterName) {
                categoryName = m.books === "category" ? `${p.bookName} / ${p.chapterName}` : p.chapterName;
                categoryId = await this.categoryId(ctx, "chapter", p.chapterId, categoryName);
            } else if (m.books === "category") {
                categoryName = p.bookName;
                categoryId = await this.categoryId(ctx, "book", p.bookId, p.bookName);
            } else if (m.books === "single") categoryId = m.singleCategoryId;
            const tags: string[] = [];
            const addTag = (t: string | null) => { if (t && !tags.includes(t)) tags.push(t); };
            if (m.chapters === "tag" && p.chapterName) addTag(tagOf(p.chapterName, ""));
            for (const t of Array.isArray(page.tags) ? page.tags : []) addTag(tagOf(t?.name, t?.value));
            if (tags.length > 10) { warnings.push(`${tags.length - 10} tags were left out (an article holds 10).`); tags.length = 10; }

            const hash = sha(JSON.stringify([title, body, [...tags].sort(), categoryId]));
            const base: JobItem = { pageId: p.id, title, action: "created", category: categoryName, warnings: warnings.length ? warnings : undefined, images: rehost.found || undefined };

            if (link && article) {
                if (link.content_hash === hash) {
                    if (!ctx.dryRun) await this.setLink(ctx, "page", String(p.id), article.id, p.updatedAt, link.imported_version, hash);
                    this.count(ctx, { ...base, action: "skipped", reason: "BookStack changed it, but the content is the same.", articleId: article.id });
                    return;
                }
                if (link.imported_version !== null && article.version !== link.imported_version && !ctx.opts.overwriteLocalEdits) {
                    this.count(ctx, { ...base, action: "conflict", reason: "Edited here after it was imported, so it was not replaced. Choose to replace edited articles to import it anyway (the old text stays in its history).", articleId: article.id });
                    this.note(ctx, "warn", `"${title}" was edited here; left alone.`);
                    return;
                }
                if (ctx.dryRun) { this.count(ctx, { ...base, action: "updated", articleId: article.id }); return; }
                await this.kb.update(ctx.actor, article.id, { title, body, tags, categoryId, note: `Imported from BookStack (changed ${p.updatedAt || "recently"})` });
                const after = await this.prisma.kb_articles.findUniqueOrThrow({ where: { id: article.id }, select: { version: true } });
                await this.setLink(ctx, "page", String(p.id), article.id, p.updatedAt, after.version, hash);
                this.count(ctx, { ...base, action: "updated", articleId: article.id, versionBefore: article.version, versionAfter: after.version, prevExternalUpdatedAt: link.external_updated_at });
                return;
            }
            if (ctx.dryRun) { this.count(ctx, { ...base, action: "created" }); return; }
            const created = await this.kb.create(ctx.actor, { title, body, tags, categoryId, status: ctx.opts.status, customerVisible: false });
            const v = await this.prisma.kb_articles.findUniqueOrThrow({ where: { id: created.id }, select: { version: true } });
            await this.setLink(ctx, "page", String(p.id), created.id, p.updatedAt, v.version, hash);
            this.count(ctx, { ...base, action: "created", articleId: created.id, versionAfter: v.version });
        } catch (e) {
            this.count(ctx, { pageId: p.id, title: title0, action: "failed", reason: msg(e) });
            this.note(ctx, "error", `"${title0}": ${msg(e)}`);
            if (e instanceof BookstackError && (e.fatal || e.status === 401)) throw e;
        }
    }

    /** Images of BookStack's own uploads in the text are copied here, so the article does not depend on BookStack staying up. */
    private async rehostImages(ctx: Ctx, body: string, warnings: string[]): Promise<{ body: string; found: number }> {
        const re = /!\[[^\]]*\]\(\s*<?([^)\s>]+)>?(?:\s+"[^"]*")?\s*\)|<img\b[^>]*?\bsrc=["']([^"']+)["']/gi;
        const urls = new Map<string, string | null>();
        for (const m of body.matchAll(re)) {
            const raw = m[1] ?? m[2];
            let u: URL;
            try { u = new URL(raw, `${ctx.client.baseUrl}/`); } catch { continue; }
            if (u.origin === ctx.client.origin && /\/uploads\/images\//i.test(u.pathname)) urls.set(raw, u.toString());
        }
        const found = urls.size;
        ctx.progress.images.found += found;
        if (!found || ctx.dryRun || !ctx.opts.downloadImages) {
            if (found && !ctx.dryRun && !ctx.opts.downloadImages) warnings.push(`${found} image${found === 1 ? " is" : "s are"} still linked from BookStack.`);
            return { body, found };
        }
        let out = body;
        let failed = 0;
        let n = 0;
        for (const [raw, abs] of urls) {
            if (++n > MAX_IMAGES_PER_PAGE) { failed++; ctx.progress.images.failed++; continue; }
            const local = await this.saveImage(ctx, abs!);
            if (!local) { failed++; ctx.progress.images.failed++; continue; }
            out = out.split(raw).join(local);
            ctx.progress.images.saved++;
        }
        if (failed) warnings.push(`${failed} image${failed === 1 ? "" : "s"} could not be copied and stay linked from BookStack.`);
        return { body: out, found };
    }

    private async saveImage(ctx: Ctx, url: string): Promise<string | null> {
        const r = await ctx.client.image(url, MAX_IMAGE_BYTES);
        if (!r) return null;
        const kind = IMAGE_TYPES.find((t) => t.test(r.bytes));
        if (!kind) return null; // not a picture the page may show (SVG can carry script, so it is never copied)
        const name = `${sha(r.bytes.toString("latin1")).slice(0, 40)}.${kind.ext}`;
        try {
            await fs.promises.mkdir(this.uploadDir, { recursive: true });
            const file = path.join(this.uploadDir, name);
            if (!fs.existsSync(file)) await fs.promises.writeFile(file, r.bytes, { flag: "wx" }).catch((e) => { if (e?.code !== "EEXIST") throw e; });
            return `/static/uploads/kb/${name}`;
        } catch {
            return null;
        }
    }

    /* ----------------------------------- undo ----------------------------------- */

    /** Puts back what a real run changed: articles it created are deleted, articles it updated go back to their earlier text. Anything edited since is left alone. */
    async undo(orgId: string, userId: string | null, id: string) {
        const job = await this.find(orgId, id);
        if (job.dry_run) throw new BadRequestException("A dry run changed nothing, so there is nothing to undo.");
        if (job.status === "running") throw new ConflictException("Wait for the import to finish, or cancel it, before undoing it.");
        if (job.undone_at) throw new ConflictException("That import was already undone.");
        const summary = (job.summary ?? {}) as { items?: JobItem[]; categories?: { id: string | null; name: string }[] };
        const actor: KbActor = { orgId, userId, canWrite: true };
        const source = (await this.secretsOf(orgId).then((s) => this.sourceOf(s.baseUrl)).catch(() => null));
        const res = { deleted: 0, restored: 0, leftAlone: 0, categoriesRemoved: 0 };
        for (const it of summary.items ?? []) {
            if (!it.articleId) continue;
            const a = await this.prisma.kb_articles.findFirst({ where: { id: it.articleId, organization_id: orgId }, select: { id: true, version: true } });
            if (!a) continue;
            if (it.action === "created") {
                if (a.version !== it.versionAfter) { res.leftAlone++; continue; }
                await this.prisma.kb_articles.delete({ where: { id: a.id } });
                await this.prisma.kb_external_links.deleteMany({ where: { organization_id: orgId, kind: "page", external_id: String(it.pageId), ...(source ? { source } : {}) } });
                res.deleted++;
            } else if (it.action === "updated" && it.versionBefore !== undefined) {
                if (a.version !== it.versionAfter) { res.leftAlone++; continue; }
                await this.kb.restore(actor, a.id, it.versionBefore);
                const now = await this.prisma.kb_articles.findUniqueOrThrow({ where: { id: a.id }, select: { version: true } });
                if (source) await this.prisma.kb_external_links.updateMany({ where: { organization_id: orgId, source, kind: "page", external_id: String(it.pageId) }, data: { imported_version: now.version, external_updated_at: it.prevExternalUpdatedAt ?? null, content_hash: null, updated_at: new Date() } });
                res.restored++;
            }
        }
        for (const c of summary.categories ?? []) {
            if (!c.id) continue;
            const used = await this.prisma.kb_articles.count({ where: { category_id: c.id } });
            if (used === 0) {
                const r = await this.prisma.kb_categories.deleteMany({ where: { id: c.id, organization_id: orgId } });
                if (r.count) { res.categoriesRemoved++; await this.prisma.kb_external_links.deleteMany({ where: { organization_id: orgId, local_id: c.id, kind: { in: ["book", "chapter"] } } }); }
            }
        }
        await this.setJob(id, { undone_at: new Date(), message: `Undone: ${res.deleted} articles deleted, ${res.restored} put back to their earlier text, ${res.leftAlone} left alone because they were edited since.` });
        return { ok: true, ...res };
    }

}
