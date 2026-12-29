import { useMemo, useSyncExternalStore } from "react";
import { AppState } from "react-native";
import { activityRows, authorizedWatches } from "./activity";
import { useAssistant } from "./assistant";
import { useLive } from "./store";
import { useViewerSends } from "./useViewerSends";

// Directory and grant changes need a fresh clock too. A timestamp from the
// last timer could briefly reveal a grant that expired before reconnection.
function watchAccess(read: (now: number) => ReturnType<typeof authorizedWatches>) {
  let cached: (ReturnType<typeof authorizedWatches> & { now: number }) | undefined;
  const snapshot = () => {
    const now = Date.now();
    if (!cached || now >= cached.deadline) cached = { ...read(now), now };
    return cached;
  };
  const subscribe = (notify: () => void) => {
    let timer: ReturnType<typeof setTimeout>;
    const schedule = () => {
      const { deadline } = snapshot();
      if (Number.isFinite(deadline))
        timer = setTimeout(refresh, Math.min(2_000_000_000, Math.max(1, deadline - Date.now())));
    };
    const refresh = () => {
      clearTimeout(timer);
      cached = undefined;
      schedule();
      notify();
    };
    const sub = AppState.addEventListener("change", state => { if (state === "active") refresh(); });
    schedule();
    return () => { sub.remove(); clearTimeout(timer); };
  };
  return { subscribe, snapshot };
}

export function useWatches() {
  const active = useAssistant(s => s.supervisions);
  const history = useAssistant(s => s.supervisionHistory);
  const grants = useAssistant(s => s.grants);
  const projects = useAssistant(s => s.projects);
  const link = useLive(s => s.link);
  const devices = useLive(s => s.devices);
  const agents = useLive(s => s.agents);
  const access = useMemo(() => watchAccess(now =>
    authorizedWatches([...active, ...history], grants, { link, devices, agents, projects }, now)),
  [active, history, grants, link, devices, agents, projects]);
  return useSyncExternalStore(access.subscribe, access.snapshot, access.snapshot);
}

export function useActivity() {
  const { watches, now } = useWatches();
  const { items: sends, available } = useViewerSends();
  const { works, items, affairs, error, loaded } = useAssistant();
  const rows = useMemo(() => activityRows({ watches, works, items, affairs, sends, now }),
    [watches, works, items, affairs, sends, now]);
  return { now, watches, items, works, rows, available, error, loaded };
}
