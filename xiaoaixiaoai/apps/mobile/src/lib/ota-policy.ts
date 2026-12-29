/** One decision per paired origin. A version gap alone says nothing about native compatibility. */
export type CheckPhase = "idle" | "restart" | "checking" | "fetching" | "staged" | "current" | "failed";
export interface UpdateSource { server: string; device: string }

export function createUpdateCheck<R>(deps: {
  paired: () => UpdateSource | null;
  active: () => string | null;
  available: () => Promise<boolean>;
  download: () => Promise<boolean>;
  required: (server: string) => Promise<R | null>;
  set: (phase: CheckPhase, required?: R, manual?: boolean) => void;
}) {
  let running: Promise<void> | undefined;
  let generation = 0;
  let last = 0;
  let staged: string | undefined;
  function reset() {
    generation++;
    last = 0;
    deps.set("idle");
  }
  async function run(manual: boolean, epoch: number) {
    const origin = deps.paired();
    if (!origin || !origin.server.startsWith("https://")) return deps.set("idle");
    const { server, device } = origin;
    const current = () => {
      const now = deps.paired();
      if (epoch !== generation) return false;
      if (now?.server !== server || now.device !== device) { reset(); return false; }
      if (deps.active() !== server) { deps.set("restart"); return false; }
      return true;
    };
    if (!current()) return;
    if (staged === server) return deps.set("staged");
    if (!manual && last && Date.now() - last < 15 * 60_000) return;
    last = Date.now();
    deps.set("checking");
    try {
      const available = await deps.available();
      if (!current()) return;
      if (available) {
        deps.set("fetching");
        const ok = await deps.download();
        if (ok) staged = server;
        if (current()) deps.set(ok ? "staged" : "failed");
        return;
      }
      const release = await deps.required(server);
      if (current()) deps.set("current", release ?? undefined, manual);
    } catch {
      if (current()) deps.set("failed");
    }
  }
  function check(manual = false): Promise<void> {
    if (running) return running;
    const started = generation;
    running = run(manual, started).finally(() => {
      running = undefined;
      if (started !== generation && deps.paired()) return check();
    });
    return running;
  }
  return { check, reset };
}

/** The publisher lists only installed runtimes whose native inputs no longer match. */
export function requiresInstaller(list: string, installed: string, target: string): boolean {
  const stable = /^\d{1,6}\.\d{1,3}\.\d{1,3}$/;
  if (!stable.test(installed) || !stable.test(target)) return false;
  return list.split(/\r?\n/).some(line => line.trim() === "# android-apk-required " + target + " " + installed);
}
