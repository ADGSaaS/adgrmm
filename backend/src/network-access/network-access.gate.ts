// backend/src/network-access/network-access.gate.ts
// Puts the network access list in front of everything the API serves: the HTTP routes (as Express middleware) and every WebSocket
// (as a wrapper round the server's "upgrade" listeners, which Express middleware never sees).
import type { Server } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { classifyHttp, classifyUpgrade, routePath } from "./network-access.policy";
import type { NetworkAccessService } from "./network-access.service";

/** The same answer for every refusal: it must not tell a caller whether a list exists, what is on it, or which address was seen. */
export const REFUSAL_BODY = { statusCode: 403, message: "Forbidden" };

type Checker = Pick<NetworkAccessService, "check">;

export function createNetworkAccessGate(svc: Checker) {
    return async (req: Request, res: Response, next: NextFunction) => {
        const url = req.originalUrl || req.url || "";
        const c = classifyHttp(url);
        if (c.internal) return next(); // the web app's own question; its controller only answers callers on this machine or network
        const { block } = await svc.check(req, c.scope, { method: req.method, path: routePath(url), family: c.family, health: c.health });
        if (block) {
            res.status(403).json(REFUSAL_BODY);
            return;
        }
        next();
    };
}

/** Wraps the server's upgrade listeners (installed by the WebSocket adapter) so every upgrade is judged first. Call after listen(). */
export function installUpgradeGate(server: Pick<Server, "listeners" | "removeAllListeners" | "on">, svc: Checker) {
    const existing = server.listeners("upgrade") as Array<(...args: any[]) => void>;
    server.removeAllListeners("upgrade");
    server.on("upgrade", (req: any, socket: any, head: Buffer) => {
        const pass = () => { for (const l of existing) l.call(server, req, socket, head); };
        const url = String(req.url ?? "");
        const c = classifyUpgrade(url);
        socket.on("error", () => undefined); // a socket that dies while we decide must not crash the process
        const refuse = () => {
            try {
                socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            } catch { /* already gone */ }
            socket.destroy();
        };
        void (async () => {
            const path = routePath(url);
            const via = { method: "GET", path, family: c.family ? ("websocket" as const) : null };
            if (c.ambiguous) {
                // The technician's console and the agent share /ws/remote-console: refuse early only when both readings refuse it.
                // Otherwise the peer's first message decides, and the gateway asks again (remote-console.gateway.ts).
                const asBrowser = await svc.check(req, "websockets", { ...via, dry: true });
                const asAgent = await svc.check(req, "agents", { ...via, dry: true });
                if (!asBrowser.block || !asAgent.block) return pass();
                await svc.check(req, "websockets", via); // records the refusal
                return refuse();
            }
            const { block } = await svc.check(req, c.scope, via);
            if (!block) return pass();
            refuse();
        })().catch(() => pass()); // never block on an internal error
    });
}
