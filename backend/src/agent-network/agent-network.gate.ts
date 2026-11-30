// backend/src/agent-network/agent-network.gate.ts
// Puts the agent network list in front of everything an agent can reach: the HTTP routes (as Express middleware) and the agent
// WebSockets (as a wrapper round the server's "upgrade" listeners, which Express middleware never sees).
import type { Server } from "node:http";
import type { NextFunction, Request, Response } from "express";
import { agentFamilyOfHttp, agentFamilyOfUpgrade, routePath } from "./agent-network.policy";
import type { AgentNetworkService } from "./agent-network.service";

/** The same answer for every refusal: it must not tell a caller whether a list exists, what is on it, or which address was seen. */
export const REFUSAL_BODY = { statusCode: 403, message: "Forbidden" };

export function createAgentNetworkGate(svc: Pick<AgentNetworkService, "check">) {
    return async (req: Request, res: Response, next: NextFunction) => {
        const url = req.originalUrl || req.url || "";
        const family = agentFamilyOfHttp(url);
        if (!family) return next();
        const { block } = await svc.check(req, family, { method: req.method, path: routePath(url) });
        if (block) {
            res.status(403).json(REFUSAL_BODY);
            return;
        }
        next();
    };
}

/** Wraps the server's upgrade listeners (installed by the WebSocket adapter) so an agent upgrade is judged first. Call after listen(). */
export function installUpgradeGate(server: Pick<Server, "listeners" | "removeAllListeners" | "on">, svc: Pick<AgentNetworkService, "check">) {
    const existing = server.listeners("upgrade") as Array<(...args: any[]) => void>;
    server.removeAllListeners("upgrade");
    server.on("upgrade", (req: any, socket: any, head: Buffer) => {
        const pass = () => { for (const l of existing) l.call(server, req, socket, head); };
        const url = String(req.url ?? "");
        const family = agentFamilyOfUpgrade(url);
        if (!family) return pass();
        socket.on("error", () => undefined); // a socket that dies while we decide must not crash the process
        void svc.check(req, family, { method: "GET", path: routePath(url) }).then(({ block }) => {
            if (!block) return pass();
            try {
                socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\nContent-Length: 0\r\n\r\n");
            } catch { /* already gone */ }
            socket.destroy();
        });
    });
}
