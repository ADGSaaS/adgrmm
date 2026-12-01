// A console session ended on the server (provider sign-out, an administrator, a policy). Sockets opened with that session listen
// here and close, so a live connection does not outlast the sign-in it was opened with. Per process, like the socket registries.
import { EventEmitter } from "node:events";

const bus = new EventEmitter();
bus.setMaxListeners(50);

const EVENT = "sessions-ended";

export type SessionsEnded = { sessionIds: string[] };

/** Tell every listener that these sessions are over. Never throws: ending a session must not fail because a socket would not close. */
export function announceSessionsEnded(sessionIds: string[]): void {
    if (sessionIds.length === 0) return;
    try {
        bus.emit(EVENT, { sessionIds } satisfies SessionsEnded);
    } catch {
        // a listener's problem is not the caller's
    }
}

/** Returns a function that stops listening. */
export function onSessionsEnded(listener: (e: SessionsEnded) => void): () => void {
    bus.on(EVENT, listener);
    return () => bus.off(EVENT, listener);
}
