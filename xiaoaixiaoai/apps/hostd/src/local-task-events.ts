import { randomUUID } from "node:crypto";
import { RUNTIME_TASK_EVENTS_LIMIT, type RuntimeTaskEvent } from "@xiaoaixiaoai/protocol";

export type LocalTask = ReturnType<LocalTaskEvents["observe"]>;

/** Local child processes can disappear without ever reporting a turn end.
 * Fence the older on-disk transcript until that turn or a newer one is visible. */
export class LocalTaskEvents {
  private readonly gaps = new Map<string, { at: number; turnId?: string }>();
  private recent: Array<{ event: RuntimeTaskEvent; expiresAt: number }> = [];
  private readonly ttlMs: number;
  private closed = false;

  constructor(ttlMs: number) {
    this.ttlMs = ttlMs;
  }

  private record(requestId: string | undefined, kind: RuntimeTaskEvent["kind"]) {
    if (!requestId || this.closed) return;
    const event = { eventId: randomUUID(), requestId, kind };
    this.recent.push({ event, expiresAt: Date.now() + this.ttlMs });
    if (this.recent.length > RUNTIME_TASK_EVENTS_LIMIT) this.recent.shift();
  }

  list() {
    const now = Date.now();
    this.recent = this.recent.filter(item => item.expiresAt > now);
    return this.recent.map(item => item.event);
  }

  observe(sessionId: string, requestId: string | undefined, cleanup: () => void, turnId?: string) {
    let progress = false;
    let closed = false;
    let resolve!: (stopped: boolean | undefined) => void;
    const stopped = new Promise<boolean | undefined>(done => { resolve = done; });
    return {
      sessionId,
      turnId,
      get closed() { return closed; },
      progress: () => {
        if (!closed && !progress) this.record(requestId, "progress");
        progress = true;
      },
      close: (kind?: "completed" | "stopped" | "attention") => {
        if (closed) return;
        closed = true;
        if (!this.closed && (!kind || kind === "attention")) this.gaps.set(sessionId, { at: Date.now(), turnId });
        if (kind) this.record(requestId, kind);
        resolve(kind === "stopped" ? true : kind === "completed" ? false : undefined);
        cleanup();
      },
      async interrupted() {
        let timer: NodeJS.Timeout | undefined;
        try {
          return await Promise.race([
            stopped,
            new Promise<undefined>(done => { timer = setTimeout(() => done(undefined), 5_000); }),
          ]);
        } finally {
          clearTimeout(timer);
        }
      },
    };
  }

  /** Only compare actual lifecycle events. A file mtime alone proves nothing. */
  missing(sessionId: string, eventAt?: number, turnId?: string) {
    const gap = this.gaps.get(sessionId);
    if (!gap) return false;
    if ((turnId && gap.turnId === turnId) || (eventAt && eventAt > gap.at)) {
      this.gaps.delete(sessionId);
      return false;
    }
    return true;
  }

  close() {
    this.closed = true;
    this.recent = [];
    this.gaps.clear();
  }
}
