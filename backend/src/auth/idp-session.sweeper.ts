// Checks provider-backed sessions that nobody is using, so a session the provider ended does not stay open just because its browser is idle.
import { Injectable, Logger, OnModuleDestroy, OnModuleInit } from "@nestjs/common";
import { IdpSessionService } from "./idp-session.service";

const EVERY_MS = 60_000;

@Injectable()
export class IdpSessionSweeper implements OnModuleInit, OnModuleDestroy {
    private readonly log = new Logger(IdpSessionSweeper.name);
    private timer: NodeJS.Timeout | null = null;
    private running = false;

    constructor(private readonly idp: IdpSessionService) { }

    onModuleInit() {
        if (process.env.IDP_SESSION_SWEEP === "off") return;
        this.timer = setInterval(() => void this.runOnce(), EVERY_MS);
        this.timer.unref?.();
    }

    onModuleDestroy() {
        if (this.timer) clearInterval(this.timer);
        this.timer = null;
    }

    async runOnce(): Promise<void> {
        if (this.running) return;
        this.running = true;
        try {
            const r = await this.idp.sweep();
            if (r.ended > 0) this.log.log(`Ended ${r.ended} single sign-on session(s) after checking ${r.checked} with the identity provider.`);
        } catch (e: any) {
            this.log.warn(`Identity provider session check failed: ${e?.code ?? e?.name ?? "error"}`);
        } finally {
            this.running = false;
        }
    }
}
