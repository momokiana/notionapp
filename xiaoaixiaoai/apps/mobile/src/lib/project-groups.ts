import { useMemo } from "react";
import { sameProjectTarget } from "@xiaoaixiaoai/protocol";
import { projectGroups } from "../../../../packages/protocol/src/project-groups.ts";
import { useAssistant } from "./assistant";
import { useLive } from "./store";

/** A directory snapshot can arrive before or after the host's session list. */
export function useProjectGroups() {
  const directory = useAssistant(s => s.projectDirectory);
  const sessions = useLive(s => s.agents);
  const devices = useLive(s => s.devices);
  const online = useLive(s => s.link === "online");
  return useMemo(() => projectGroups(directory.flatMap(m => {
    if (!online || !devices[m.device]?.online) return [];
    const live = sessions[m.device]?.filter(a => a.key === m.agent);
    return live?.length === 1 && sameProjectTarget(m, live[0]) ? [m] : [];
  })), [directory, sessions, devices, online]);
}
