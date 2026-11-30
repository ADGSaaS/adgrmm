// adgrmm-minimal-e2e/backend/src/common/agent-token.util.ts
import { Injectable, CanActivate, ExecutionContext, UnauthorizedException } from "@nestjs/common";
import type { Request } from "express";
import { createHash } from "node:crypto";
import { PrismaService } from "../storage/prisma.service";

/** Agent tokens are stored only as this hash, and every lookup goes through it. */
export function hashAgentToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

/** The token in "Bearer <token>" (white space between the two is allowed), or null. Linear time, unlike /^Bearer\s+(.+)$/. */
export function bearerToken(header: string): string | null {
  if (!header.startsWith("Bearer")) return null;
  let i = 6;
  while (i < header.length && /\s/.test(header[i])) i++;
  if (i === 6) return null;
  const token = header.slice(i);
  return token && !/[\r\n\u2028\u2029]/.test(token) ? token : null;
}

export type AgentAuthContext = {
  id: string; // uuid
  deviceId?: string; // uuid (string)
  token?: string; // raw agent token
};

export function getAgentFromRequest(req: any): AgentAuthContext {
  return (req as any).agent as AgentAuthContext;
}

/**
 * Presence: a device is online when its agent was heard from recently. Any authenticated call from the agent (task polling,
 * check results, software reports) proves it is alive, not only the heartbeat, so a stalled heartbeat loop alone does not make a
 * working agent look offline. Written at most once per interval per agent.
 */
export const PRESENCE_TOUCH_EVERY_MS = 30_000;
const lastTouch = new Map<string, number>();

export function shouldTouchPresence(agentId: string, now: number, lastMap: Map<string, number> = lastTouch): boolean {
  const last = lastMap.get(agentId) ?? 0;
  if (now - last < PRESENCE_TOUCH_EVERY_MS) return false;
  lastMap.set(agentId, now);
  if (lastMap.size > 20_000) for (const k of lastMap.keys()) { lastMap.delete(k); if (lastMap.size < 10_000) break; }
  return true;
}

@Injectable()
export class AgentTokenGuard implements CanActivate {
  constructor(private readonly prisma: PrismaService) {}

  async canActivate(context: ExecutionContext): Promise<boolean> {
    const req = context.switchToHttp().getRequest<Request>();

    const authHeader = req.headers["authorization"];
    if (!authHeader || Array.isArray(authHeader)) {
      throw new UnauthorizedException("Missing Authorization header");
    }

    const token = bearerToken(authHeader);
    if (!token) {
      throw new UnauthorizedException("Invalid Authorization header format");
    }

    const row = await this.prisma.agents.findFirst({
      where: { agent_token: hashAgentToken(token) },
      select: { id: true, device_id: true },
    });

    if (!row) {
      throw new UnauthorizedException("Invalid or unknown agent token");
    }

    // The ping route records its own check-in (with the facts); every other agent route just proves the agent is alive.
    const path = String((req as any).originalUrl ?? (req as any).url ?? "");
    if (!/\/ping(\?|$)/.test(path) && shouldTouchPresence(row.id, Date.now())) {
      const now = new Date();
      try { Promise.resolve(this.prisma.agents.updateMany({ where: { id: row.id }, data: { last_check_in_at: now } })).catch(() => { /* presence is best effort */ }); } catch { /* best effort */ }
    }

    (req as any).agent = {
      id: row.id,
      deviceId: row.device_id ?? undefined,
      token,
    } as AgentAuthContext;

    return true;
  }
}
