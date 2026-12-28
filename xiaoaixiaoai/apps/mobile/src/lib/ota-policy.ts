/** One foreground request at a time. A pairing change must never fetch from the previous relay. */
export type OtaPhase = "idle" | "restart" | "checking" | "downloading" | "ready" | "current" | "failed";

export function createOtaCheck(deps: {
  paired: () => string | null;
  active: () => string | null;
  available: () => Promise<boolean>;
  download: () => Promise<boolean>;
  set: (phase: OtaPhase) => void;
}) {
  let busy = false;
  let last = 0;
  let pending = false;
  return async (manual = false) => {
    if (busy) return;
    const server = deps.paired();
    if (!server || !server.startsWith("https://")) return deps.set("idle");
    if (server !== deps.active()) return deps.set("restart");
    if (pending) return deps.set("ready");
    if (!manual && Date.now() - last < 15 * 60_000) return;
    busy = true;
    last = Date.now();
    deps.set("checking");
    try {
      const available = await deps.available();
      if (server !== deps.paired()) return deps.set("idle");
      if (available) {
        deps.set("downloading");
        pending = await deps.download();
      }
      if (server !== deps.paired()) return deps.set("idle");
      deps.set(pending ? "ready" : available ? "failed" : "current");
    } catch {
      deps.set(server === deps.paired() ? "failed" : "idle");
    } finally {
      busy = false;
    }
  };
}
