import type { AssistantOptions } from "./assistant-ports.ts";

const WAKE_CONCURRENCY = 2;

interface Ports {
  now: () => number;
  opts: Pick<AssistantOptions, "wakesPerHour" | "wakesPerDay">;
}

export class WakeBudget {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  private wakeTimes: number[] = [];
  private wakesRunning = 0;
  private wakeQueue: Array<() => void> = [];
  /** Hourly and daily ceilings on wake-ups, including failed attempts. */
  mayWake(): boolean {
    const t = this.ports.now();
    this.wakeTimes = this.wakeTimes.filter((x) => t - x < 86_400_000);
    if (this.wakeTimes.length >= (this.ports.opts.wakesPerDay ?? 200)) return false;
    if (this.wakeTimes.filter((x) => t - x < 3_600_000).length >= (this.ports.opts.wakesPerHour ?? 30)) return false;
    this.wakeTimes.push(t);
    return true;
  }

  async acquire() {
    if (this.wakesRunning >= WAKE_CONCURRENCY) {
      await new Promise<void>((resolve) => this.wakeQueue.push(resolve));
    } else this.wakesRunning++;
  }

  release() {
    const next = this.wakeQueue.shift();
    if (next) next();
    else this.wakesRunning--;
  }
}
