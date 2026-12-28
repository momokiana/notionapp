import { useEffect, useMemo, useRef, useReducer, useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { effectiveAgentStatus, type Agent, type ConvEvent } from "@xiaoaixiaoai/protocol";
import { call, subscribe } from "../../lib/relay";
import { useLive, useSettings } from "../../lib/store";
import { checkedPage, initialHistory, JUMP_CAP, nextCursor, reduceHistory, visibleHistory } from "../../lib/chat-history";

export function useSessionEvents(agent: Agent, sub: string | undefined, active: boolean, childCount: number | undefined) {
  const [history, dispatch] = useReducer(reduceHistory, initialHistory);
  const session = sub || agent.sessionKey;
  const account = useSettings(s => JSON.stringify([s.server, s.deviceId]));
  const [loadingOlder, setLoadingOlder] = useState(false);

  const effWorking = effectiveAgentStatus(agent) === "working";
  const q = useQuery({
    queryKey: ["session.events", agent.key, sub ?? null, account, session],
    // One screenful first; older pages load as the list is scrolled up.
    queryFn: async () => checkedPage(session, await call(agent.deviceId, "session.events", { agent: agent.key, sub, limit: 60 })),
    enabled: active,
    refetchInterval: active && (sub || effWorking) ? 8000 : active ? 20_000 : false,
  });
  // Everything received for this conversation, by id. The newest page slides forward as the agent works;
  // without this, events between the older pages and the current page would silently disappear.
  const [streamState, setStreamState] = useState<"connecting" | "live" | "stale" | "error">("connecting");
  const linkOnline = useLive((s) => s.link === "online");
  const refetch = q.refetch;
  useEffect(() => {
    if (linkOnline && active) void refetch();
  }, [linkOnline, active, refetch]);
  useEffect(() => {
    const page = q.data?.events;
    if (!page?.length) return;
    dispatch({ kind: "snapshot", events: page });
  }, [q.data]);
  const [attempt, setAttempt] = useState(0);
  const failures = useRef(0);
  useEffect(() => {
    if (!active) return;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- Synchronize the status of a newly opened external session stream before delivery callbacks.
    setStreamState("connecting");
    let opened = false;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const stop = subscribe(agent.deviceId, "session", { agent: agent.key, sub }, (event) => {
      if (event?.kind === "session" && event.event) {
        const e = event.event as ConvEvent;
        if (!session || e.session !== session) return;
        dispatch({ kind: "stream", event: e });
        setStreamState("live");
      } else if (event?.kind === "stale") setStreamState("stale");
      else if (event?.kind === "alive") setStreamState("live");
    }, (state) => {
      setStreamState(state.status === "open" ? "live" : "error");
      // A stream that reopens after a drop may have missed events; the page query fills them in.
      if (state.status === "open") {
        failures.current = 0;
        clearTimeout(retry);
        retry = undefined;
        if (opened) void refetch();
        opened = true;
      } else {
        // Refused, or ended because the computer went away: try again a little later.
        retry ??= setTimeout(() => setAttempt((n) => n + 1), Math.min(30_000, 3000 * 2 ** failures.current++));
      }
    });
    return () => {
      clearTimeout(retry);
      stop();
    };
  }, [active, agent.deviceId, agent.key, sub, attempt, refetch, session]);
  const kids = useQuery({
    queryKey: ["session.children", agent.key, sub ?? null],
    queryFn: () => call(agent.deviceId, "session.children", { agent: agent.key, sub }),
    enabled: active && (childCount ?? 0) > 0,
    refetchInterval: active && (sub || effWorking) ? 3000 : active ? 10_000 : false,
    retry: false,
  });
  const events = useMemo(() => visibleHistory(history), [history]);
  const more = history.before === undefined ? !!q.data?.more : history.before !== null;
  const busy = useRef(false);
  const revision = useRef(0);
  useEffect(() => {
    revision.current = history.revision;
    return () => { revision.current = -1; };
  }, [history.revision]);

  // A scroll asks for a single page. A jump reports progress until the
  // beginning, the cap, or the first failed/obsolete page.
  async function loadOlder(progress?: (count: number) => void) {
    let cursor = more ? history.before ?? q.data?.nextBefore ?? events[0]?.pos : null;
    if (!cursor || busy.current || !session) return false;
    busy.current = true;
    setLoadingOlder(true);
    const visited = new Set<string>();
    let count = events.length;
    try {
      while (cursor && (!progress || count < JUMP_CAP)) {
        if (visited.has(cursor)) break;
        visited.add(cursor);
        const page = checkedPage(session, await call(agent.deviceId, "session.events", {
          agent: agent.key, sub, before: cursor, limit: progress ? 300 : 120,
        }));
        if (revision.current !== history.revision) return false;
        cursor = nextCursor(cursor, page);
        dispatch({ kind: "earlier", events: page.events, before: cursor, revision: history.revision });
        if (!progress) return false;
        count += page.events.length;
        progress(count);
      }
      return !!cursor && count >= JUMP_CAP;
    } catch {
      return false; // Retain the cursor. Next scroll retries.
    } finally {
      busy.current = false;
      setLoadingOlder(false);
    }
  }
  return { events, more, streamState, linkOnline, effWorking, q, kids, loadingOlder, loadOlder };
}
