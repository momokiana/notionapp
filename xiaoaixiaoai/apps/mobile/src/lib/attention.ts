import { createContext, useCallback, useMemo, useSyncExternalStore } from "react";
import { useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { Agent, BriefSource } from "@xiaoaixiaoai/protocol";
import { allAgents, useLive, useSettings } from "./store";
import { useAssistant } from "./assistant";
import { decisionFor, linkedFollow, originalKey, previewKey, type DecisionHint, type ObservedPage } from "./inbox";

/** Read the same cache for the tab badge and row preview. A newer direct
 * read must take precedence over a list request which is still fresh. */
export function latestObservation(client: QueryClient, server: string | null, viewer: string | null, a: Agent) {
  const account = JSON.stringify([server, viewer, a.key, a.sessionKey]);
  const preview = client.getQueryState<ObservedPage>(previewKey(JSON.stringify([server, viewer]), a));
  const detail = client.getQueryState<ObservedPage>(originalKey(account, a));
  return Math.max(detail?.dataUpdatedAt ?? 0, detail?.errorUpdatedAt ?? 0) >
    Math.max(preview?.dataUpdatedAt ?? 0, preview?.errorUpdatedAt ?? 0) ? detail : preview;
}

export const Decisions = createContext<ReadonlyMap<string, DecisionHint>>(new Map());

/** The tab badge and chat share the latest evidence held by this viewer.
 * Looking at a chat never starts an extra RPC or fetches a project's history. */
export function useDecisionQueue() {
  const client = useQueryClient();
  const server = useSettings((s) => s.server);
  const viewer = useSettings((s) => s.deviceId);
  const affairs = useAssistant((s) => s.affairs);
  const items = useAssistant((s) => s.items);
  const sessions = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const online = useLive((s) => s.link === "online");
  const reports = useMemo(() => {
    const byAgent = new Map<string, BriefSource>();
    for (const item of items) {
      for (const s of item.sources ?? []) if (s.review) byAgent.set(s.agent, s);
    }
    return byAgent;
  }, [items]);
  const subscribe = useCallback(
    (listener: () => void) =>
      client.getQueryCache().subscribe((e) => {
        if (e.query.queryKey[0] !== "preview" && e.query.queryKey[0] !== "original") return;
        if (
          e.type === "removed" ||
          (e.type === "updated" && (e.action.type === "success" || e.action.type === "error"))
        )
          listener();
      }),
    [client],
  );
  // A primitive snapshot avoids rebuilding the tab navigator when polling
  // produced the same decision or changed a completely unrelated query.
  const snapshot = useCallback(() => {
    const entries: [string, DecisionHint][] = [];
    for (const a of allAgents(sessions)) {
      if (a.isShell || a.errored) continue;
      const reachable = online && !!devices[a.deviceId]?.online;
      let page: ObservedPage | undefined;
      if (reachable && a.sessionKey) {
        const last = latestObservation(client, server, viewer, a);
        if (last?.status === "success") page = last.data;
      }
      const ref = decisionFor(
        a,
        linkedFollow(a, affairs),
        reachable ? reports.get(a.key) : undefined,
        page,
      );
      if (ref) entries.push([a.key, { event: ref.event, quote: ref.quote?.slice(0, 220) }]);
    }
    return JSON.stringify(entries);
  }, [client, server, viewer, affairs, sessions, reports, online, devices]);
  const raw = useSyncExternalStore(subscribe, snapshot, snapshot);
  return useMemo(() => new Map<string, DecisionHint>(JSON.parse(raw)), [raw]);
}
