import { useEffect, useMemo, useState } from "react";
import { useAssistant } from "./assistant";
import { viewerSends } from "./assistant-sync";
import { useLive } from "./store";

/** Keep the strip and expanded list on the same viewer scope, including
 * when a grant expires while the screen is open and no frame arrives. */
export function useViewerSends() {
  const items = useAssistant(s => s.items);
  const visibleSends = useAssistant(s => s.visibleSends);
  const grants = useAssistant(s => s.grants);
  const link = useLive(s => s.link);
  const devices = useLive(s => s.devices);
  const agents = useLive(s => s.agents);
  const [now, setNow] = useState(Date.now);
  const view = useMemo(() => viewerSends({ items, visibleSends, grants }, { link, devices, agents }, now),
    [items, visibleSends, grants, link, devices, agents, now]);
  useEffect(() => {
    if (view.expiresAt === undefined) return;
    const delay = Math.min(2_000_000_000, Math.max(0, view.expiresAt - Date.now()));
    const timer = setTimeout(() => setNow(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [view]);
  return view;
}
