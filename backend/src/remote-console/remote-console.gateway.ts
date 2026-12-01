// backend/src/remote-console/remote-console.gateway.ts

import { WebSocketGateway, WebSocketServer } from "@nestjs/websockets";
import { Logger, Optional } from "@nestjs/common";
import type { Server as WsServer } from "ws";
import type WebSocket from "ws";

import { RemoteConsoleService } from "./remote-console.service";
import { NetworkAccessService } from "../network-access/network-access.service";

@WebSocketGateway({
    path: "/ws/remote-console",
})
export class RemoteConsoleGateway {
    private readonly logger = new Logger("RemoteConsoleGateway");

    @WebSocketServer()
    server!: WsServer;

    constructor(
        private readonly rc: RemoteConsoleService,
        // The network access list: this socket is shared with the technician's browser, so it is applied when the peer says which side it is
        // (Agents scope for the agent, WebSockets scope for the browser).
        @Optional() private readonly net?: NetworkAccessService,
    ) { }

    handleConnection(client: WebSocket, req?: any) {
        (client as any).__rcAuthed = false;
        (client as any).__rcKind = null;

        this.logger.debug(`remote-console WS connected (awaiting hello)`);

        // One message at a time per socket, so an agent hello that waits for the network check cannot be overtaken by what follows it.
        let chain: Promise<void> = Promise.resolve();
        let netChecked = false;
        (client as any).on?.("message", (data: any, isBinary: boolean) => {
            chain = chain.then(async () => {
                if (!netChecked && this.net && req) {
                    netChecked = true; // the first message decides which side this is; it is judged once
                    let isAgent = false;
                    if (!isBinary) {
                        const text = Buffer.isBuffer(data) ? data.toString("utf8") : typeof data === "string" ? data : "";
                        if (text.includes("agent")) {
                            let hello: any = null;
                            try { hello = JSON.parse(text); } catch { /* not JSON: the service ignores it */ }
                            isAgent = hello?.type === "hello" && hello?.kind === "agent";
                        }
                    }
                    const { block } = await this.net.check(req, isAgent ? "agents" : "websockets", { method: "GET", path: "/ws/remote-console", family: isAgent ? "websocket" : null });
                    if (block) {
                        try { (client as any).close(4403, "Forbidden"); } catch { /* ignore */ }
                        return;
                    }
                }
                await this.rc.handleWsMessage(client, data, Boolean(isBinary));
            }).catch(() => undefined);
        });

        (client as any).on?.("close", () => this.handleDisconnect(client));
        (client as any).on?.("error", () => this.handleDisconnect(client));
    }

    private handleDisconnect(client: WebSocket) {
        try {
            this.rc.handleSocketClosed(client);
        } catch {
            // ignore
        }
    }
}
