import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { ScrollView } from "react-native";
import { useQuery } from "@tanstack/react-query";
import { conversationHead, latestAgentTurn, type Agent, type ConvEvent } from "@xiaoaixiaoai/protocol";
import { call } from "../../lib/relay";
import { manage, useAssistant } from "../../lib/assistant";
import { originalKey } from "../../lib/inbox";
import { automaticPages, conversationTarget } from "../../lib/conversation-target";
import { canAdvanceReading, readingPosition } from "../../lib/reading";

/** Seek, page and mark only the exact visible transcript. This reader
 * never has the draft or the authority to send on the user's behalf. */
export function useOriginalReader({
  account, agent, id: key, session, event, online, focused, onError,
}: {
  account: string; agent?: Agent; id: string; session: string; event?: string;
  online: boolean; focused: boolean; onError: (message: string) => void;
}) {
  const hostId = agent?.deviceId;
  const reading = useAssistant((s) => s.reading[JSON.stringify([key, session])]);
  const [earlier, setEarlier] = useState<{ events: ConvEvent[]; before?: string | null }>();
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [latestOffscreen, setLatestOffscreen] = useState(false);
  const scroll = useRef<React.ComponentRef<typeof ScrollView>>(null);
  const positioned = useRef(false);
  const [initialReading] = useState(reading);
  const [questionY, setQuestionY] = useState<number>();
  const lastPublished = useRef<string | undefined>(undefined);
  const viewport = useRef({ offset: 0, height: 0, content: 0 });
  const [seekPages, setSeekPages] = useState(0);
  const [atLatest, setAtLatest] = useState(false);
  const [visible, setVisible] = useState<string>();
  const [visibleArt, showArt] = useState<Set<string>>(() => new Set());
  const positions = useRef(new Map<string, { y: number; height: number }>());
  // Android can deliver a second alert into a mounted route. Keep its
  // draft, but seek the new alert even if that row already has layout.
  const [seekingEvent, setSeekingEvent] = useState(event);
  if (seekingEvent !== event) {
    setSeekingEvent(event);
    setSeekPages(0);
    setAtLatest(false);
    setVisible(undefined);
  }
  useLayoutEffect(() => {
    positioned.current = false;
  }, [event]);
  const q = useQuery({
    queryKey: originalKey(account, agent),
    enabled: !!agent && online && focused,
    retry: false,
    refetchInterval: focused ? 6000 : false,
    queryFn: async () => ({
      ...(await call(agent!.deviceId, "session.events", { agent: key, limit: 100 })),
      revision: agent!.updatedAt,
    }),
  });
  const page =
    q.data && q.data.sessionKey === session && q.data.events.every((e) => e.session === session) ? q.data : undefined;
  const hasQuestion = !!page?.pendingQuestions?.length;
  if (!hasQuestion && questionY !== undefined) setQuestionY(undefined);
  const current = page?.events ?? [];
  const events =
    earlier && page ? [...new Map([...earlier.events, ...current].map((e) => [e.id, e])).values()] : current;
  const head = conversationHead(current);
  const { reply } = latestAgentTurn(current);
  const before = earlier ? earlier.before : page?.nextBefore;
  const rows = events.filter((e) => e.kind === "assistant_message" || (e.kind === "user_message" && !e.synthetic));
  const { first, seeking, focus, question, hint } = conversationTarget({
    event: atLatest ? undefined : event,
    // A bare link from a handoff asks for today's state. The inbox sends
    // an explicit empty event when it wants to resume the last read page.
    preferLatest: atLatest || event === undefined,
    initialReading,
    rows,
    ready: !!page,
    hasQuestion,
    before,
    seekPages,
    loadingEarlier,
    canSeek: online && !q.isError,
  });
  const more = useCallback(async () => {
    if (!before || !hostId || loadingEarlier || !online) return;
    setLoadingEarlier(true);
    try {
      const older = await call(hostId, "session.events", { agent: key, before, limit: 100 });
      if (older.sessionKey !== session || older.events.some((e) => e.session !== session))
        throw new Error("原会话已经切换。");
      if (older.nextBefore === before) throw new Error("暂时无法继续向前读取。");
      setEarlier((previous) => ({ events: [...older.events, ...(previous?.events ?? [])], before: older.nextBefore }));
    } catch (e) {
      setSeekPages(automaticPages);
      onError((e as Error).message);
    } finally {
      setLoadingEarlier(false);
    }
  }, [before, hostId, loadingEarlier, online, key, session, onError]);
  // Keep opening a notice cheap even after a very long tool trace. Give
  // the reader manual paging if three historical pages were insufficient.
  useEffect(() => {
    if (!seeking || loadingEarlier || !online || !focused || q.isError) return;
    const timer = setTimeout(() => {
      setSeekPages((n) => n + 1);
      void more();
    }, 120);
    return () => clearTimeout(timer);
  }, [seeking, loadingEarlier, online, focused, q.isError, more]);
  // When manual paging finally finds the requested row, align it once
  // even if we already showed the fallback at the end of the transcript.
  const foundTarget = !!first && first === focus;
  const frame = useRef<number | undefined>(undefined);
  useLayoutEffect(() => {
    if (foundTarget) positioned.current = false;
    return () => {
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    };
  }, [event, foundTarget]);
  function align(id: string) {
    if (positioned.current || id !== focus || !positions.current.has(id)) return;
    positioned.current = true;
    frame.current = requestAnimationFrame(() => {
      frame.current = undefined;
      const rect = positions.current.get(id);
      if (rect && positioned.current) scroll.current?.scrollTo({ y: Math.max(rect.y - 20, 0), animated: false });
    });
  }
  useLayoutEffect(() => {
    if (focus) align(focus);
  });
  const trackViewport = (change: Partial<typeof viewport.current>) => {
    const v = Object.assign(viewport.current, change);
    if (!positioned.current || !v.height) return;
    const near = rows.flatMap(row => {
      const box = row.artifacts?.length && positions.current.get(row.id);
      return box && box.y <= v.offset + v.height + 180 && box.y + box.height >= v.offset - 180 ? [row.id] : [];
    });
    showArt(last => last.size === near.length && near.every(id => last.has(id)) ? last : new Set(near));
    setLatestOffscreen(v.content - v.offset - v.height > 75);
    const id = readingPosition(rows, positions.current, v.offset, v.height);
    setVisible(id);
  };
  const jump = useCallback(() => {
    if (hasQuestion && questionY !== undefined) {
      scroll.current?.scrollTo({ y: Math.max(questionY - 12, 0), animated: false });
    } else scroll.current?.scrollToEnd({ animated: false });
    setLatestOffscreen(false);
  }, [hasQuestion, questionY]);
  const goLatest = () => {
    setAtLatest(true);
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    positioned.current = true;
    jump();
  };
  // The question may already have been measured before history finishes
  // loading. Recheck both signals without inventing a visible message id.
  useLayoutEffect(() => {
    if (!question || questionY === undefined || positioned.current) return;
    const frame = requestAnimationFrame(() => {
      if (positioned.current) return;
      positioned.current = true;
      jump();
    });
    return () => cancelAnimationFrame(frame);
  }, [event, question, questionY, jump]);
  const readable = canAdvanceReading(rows, reading, visible);
  const canRead = !!page && !!agent && online && focused && !q.isError && !seeking;
  useEffect(() => {
    if (!visible || !canRead) return;
    // Publish a local movement once. Remote viewer state may change under
    // a stationary viewport and must not start a read-receipt ping-pong.
    if (reading === visible) {
      lastPublished.current = visible;
      return;
    }
    if (!readable || lastPublished.current === visible) return;
    const timer = setTimeout(() => {
      lastPublished.current = visible;
      void manage({ op: "read", agent: key, session, event: visible, previous: reading ?? null }).catch(() => {
        if (lastPublished.current === visible) lastPublished.current = undefined;
      });
    }, 700);
    return () => clearTimeout(timer);
  }, [visible, readable, reading, key, session, canRead]);

  function measure(id: string, y: number, height: number) {
    positions.current.set(id, { y, height });
    align(id);
    // Android can deliver content size before measuring the last bubble.
    trackViewport({});
  }
  function locate(id?: string, exact = false) {
    if (hasQuestion && !exact) return goLatest();
    const rect = id && positions.current.get(id);
    if (!rect) return onError("还没找到这条原话，请向前翻看。");
    scroll.current?.scrollTo({ y: Math.max(rect.y - 12, 0), animated: false });
  }
  return {
    page, events, rows, head, reply, before, hasQuestion, hint, loadingEarlier,
    query: q, scroll, visibleArt, jump: goLatest, locate, measure, latestOffscreen, trackViewport, setQuestionY, more,
  };
}
