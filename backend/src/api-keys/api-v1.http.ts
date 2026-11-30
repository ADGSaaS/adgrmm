// backend/src/api-keys/api-v1.http.ts
//
// The HTTP plumbing of /api/v1: the guard that accepts only API keys, one error shape for everything, and the audit of every call.
//
//   * Only an API key opens this surface. A console session (cookie, or a session token sent as a bearer) is refused, so the cookie that
//     browsers attach by themselves can never drive it, and no CSRF protection is needed: nothing here is authorised by ambient credentials.
//   * Errors are always { "error": { "code", "message", "details"? }, "requestId" }.
//   * Every call is audited with the key id, the owner, the endpoint and the target; calls refused before they were attributed to a key are
//     audited too (once a minute per address, so a flood of bad keys cannot flood the audit log).
import { CallHandler, CanActivate, ArgumentsHost, Catch, ExceptionFilter, ExecutionContext, HttpException, Injectable, NestInterceptor } from "@nestjs/common";
import { randomUUID } from "node:crypto";
import { Observable } from "rxjs";
import { tap } from "rxjs/operators";
import { AuditService } from "../audit/audit.service";
import { clientIpOf } from "../audit/audit.util";
import { ApiAuthError, ApiKeysService, type ApiPrincipal } from "./api-keys.service";
import { SlidingWindow } from "./api-key.util";

/** An error a caller can act on: a stable `code`, and a message for a person. */
export class ApiError extends HttpException {
    constructor(status: number, readonly code: string, message: string, readonly details?: unknown) {
        super({ code, message, details }, status);
    }
}

const CODE_FOR_STATUS: Record<number, string> = {
    400: "invalid_request", 401: "unauthorized", 403: "forbidden", 404: "not_found", 409: "conflict", 413: "payload_too_large", 422: "unprocessable", 429: "rate_limited",
};

@Catch()
export class ApiV1ExceptionFilter implements ExceptionFilter {
    catch(exception: unknown, host: ArgumentsHost) {
        const http = host.switchToHttp();
        const res = http.getResponse<any>();
        const req = http.getRequest<any>();
        const requestId: string = req?.apiRequestId ?? randomUUID();

        let status = 500;
        let code = "internal_error";
        let message = "Something went wrong on the server.";
        let details: unknown;

        if (exception instanceof ApiError) {
            status = exception.getStatus();
            code = exception.code;
            message = exception.message;
            details = exception.details;
        } else if (exception instanceof HttpException) {
            status = exception.getStatus();
            code = CODE_FOR_STATUS[status] ?? "error";
            const body: any = exception.getResponse();
            const text = typeof body === "string" ? body : body?.message;
            if (Array.isArray(text)) { message = "The request is not valid."; details = text; }
            else message = String(text ?? exception.message);
        }
        res.status(status).json({ error: { code, message, ...(details !== undefined ? { details } : {}) }, requestId });
    }
}

const BEARER = /^Bearer\s+(\S+)\s*$/i;

@Injectable()
export class ApiKeyGuard implements CanActivate {
    private readonly perKey = new SlidingWindow(60_000);
    private readonly failures = new SlidingWindow(60_000);
    private readonly lastFailureAudit = new Map<string, number>();

    constructor(private readonly keys: ApiKeysService) { }

    async canActivate(ctx: ExecutionContext): Promise<boolean> {
        const http = ctx.switchToHttp();
        const req = http.getRequest<any>();
        const res = http.getResponse<any>();
        req.apiRequestId = randomUUID();
        res.setHeader?.("X-Request-Id", req.apiRequestId);

        // Whatever the console's cookie middleware decided about this request is of no use here.
        delete req.user;
        delete req.jti;

        const ip = clientIpOf(req);
        const ipKey = ip ?? "unknown";

        const fail = async (err: ApiAuthError | ApiError) => {
            const counted = this.failures.take(`fail:${ipKey}`, 30);
            const code = err instanceof ApiAuthError ? err.code : (err as ApiError).code;
            const now = Date.now();
            const last = this.lastFailureAudit.get(ipKey) ?? 0;
            if (err instanceof ApiAuthError && err.keyRowId) {
                // attributed to a real key: always audited
                void this.keys.recordFailure(req, code, ip, err.keyRowId, err.userId);
            } else if (now - last > 60_000) {
                if (this.lastFailureAudit.size > 5_000) this.lastFailureAudit.clear();
                this.lastFailureAudit.set(ipKey, now);
                void this.keys.recordFailure(req, code, ip);
            }
            if (!counted.allowed) {
                res.setHeader?.("Retry-After", String(counted.resetSeconds));
                throw new ApiError(429, "rate_limited", "Too many failed attempts from this address. Try again in a minute.");
            }
            throw err instanceof ApiAuthError ? new ApiError(err.status, err.code, err.message) : err;
        };

        // Too many bad keys from one address: stop looking at its keys at all for a minute.
        const prior = this.failures.peekCount(`fail:${ipKey}`);
        if (prior >= 30) {
            res.setHeader?.("Retry-After", "60");
            throw new ApiError(429, "rate_limited", "Too many failed attempts from this address. Try again in a minute.");
        }

        const auth = typeof req.headers?.authorization === "string" ? req.headers.authorization : "";
        const header = typeof req.headers?.["x-api-key"] === "string" ? String(req.headers["x-api-key"]).trim() : "";
        let token = "";
        if (header) token = header;
        else if (auth) {
            const m = BEARER.exec(auth);
            if (!m) return fail(new ApiError(401, "invalid_api_key", "Send the key as: Authorization: Bearer <key>."));
            token = m[1];
        }
        if (!token) {
            const hasCookie = typeof req.headers?.cookie === "string" && req.headers.cookie.length > 0;
            return fail(new ApiError(401, "api_key_required", hasCookie ? "This API accepts API keys only, not a console sign-in. Send Authorization: Bearer <key>." : "Send your API key as: Authorization: Bearer <key>."));
        }

        let principal: ApiPrincipal;
        try {
            principal = await this.keys.authenticate(token, ip);
        } catch (e) {
            if (e instanceof ApiAuthError) return fail(e);
            throw e;
        }

        const taken = this.perKey.take(principal.keyRowId, principal.rateLimitPerMin);
        res.setHeader?.("X-RateLimit-Limit", String(principal.rateLimitPerMin));
        res.setHeader?.("X-RateLimit-Remaining", String(taken.remaining));
        res.setHeader?.("X-RateLimit-Reset", String(taken.resetSeconds));
        if (!taken.allowed) {
            res.setHeader?.("Retry-After", String(taken.resetSeconds));
            void this.keys.recordFailure(req, "rate_limited", ip, principal.keyRowId, principal.userId);
            throw new ApiError(429, "rate_limited", `This key may make ${principal.rateLimitPerMin} calls a minute. Try again in ${taken.resetSeconds} seconds.`);
        }

        req.apiKey = principal;
        req.apiKeyIp = ip;
        return true;
    }
}

/** What a handler says about its call, for the audit row: set with `describe(req, ...)`. */
export type ApiAudit = { action?: string; targetType?: string; targetId?: string | null; targetLabel?: string | null; details?: Record<string, unknown> };
export const describe = (req: any, audit: ApiAudit) => { req.apiAudit = { ...(req.apiAudit ?? {}), ...audit }; };

@Injectable()
export class ApiV1AuditInterceptor implements NestInterceptor {
    constructor(private readonly audit: AuditService) { }

    intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
        const http = context.switchToHttp();
        const req = http.getRequest<any>();
        const res = http.getResponse<any>();
        const principal: ApiPrincipal | undefined = req.apiKey;
        if (!principal) return next.handle();

        const write = (outcome: "success" | "failure", status: number) => {
            const a: ApiAudit = req.apiAudit ?? {};
            void this.audit.record({
                action: a.action ?? `api.v1.${String(req.method).toLowerCase()}`,
                category: "api",
                outcome,
                actorUserId: principal.userId,
                actorEmail: principal.userEmail,
                targetType: a.targetType ?? null,
                targetId: a.targetId ?? null,
                targetLabel: a.targetLabel ?? null,
                req,
                details: {
                    keyId: principal.keyId,
                    keyName: principal.name,
                    method: String(req.method),
                    endpoint: String(req.route?.path ?? req.originalUrl ?? "").split("?")[0],
                    status,
                    ...(a.details ?? {}),
                },
            });
        };
        return next.handle().pipe(
            tap({
                next: () => write(Number(res?.statusCode) >= 400 ? "failure" : "success", Number(res?.statusCode) || 200),
                error: (err) => write("failure", typeof err?.getStatus === "function" ? err.getStatus() : 500),
            }),
        );
    }
}
