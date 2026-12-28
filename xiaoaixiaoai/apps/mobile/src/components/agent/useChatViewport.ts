import { useEffect, useRef, useState } from "react";
import type { FlatList } from "react-native";
import type { Row } from "../../lib/chat-timeline";
import type { useSessionEvents } from "./useSessionEvents";

export function useChatViewport(rows: Row[], history: ReturnType<typeof useSessionEvents>) {
  const { more, loadingOlder, events, loadOlder } = history;
  const listRef = useRef<FlatList<Row>>(null);
  /** Until this time, keep pushing to the top as rows get measured (virtualised list). */
  const toTopUntil = useRef(0);
  const jumpTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(jumpTimer.current), []);
  function stopAlignment() {
    clearTimeout(jumpTimer.current);
    toTopUntil.current = 0;
  }
  function alignTop() {
    if (Date.now() < toTopUntil.current) listRef.current?.scrollToEnd({ animated: false });
  }
  function jumpToLatest() {
    stopAlignment();
    listRef.current?.scrollToOffset({ offset: 0, animated: true });
  }
  const [jumping, setJumping] = useState<{ loaded: number } | null>(null);
  const [capped, setCapped] = useState(false);
  // Inverted list: offset 0 is the newest message.
  const [view, setView] = useState({ y: 0, h: 0, content: 0 });
  const atBottom = view.y < 48;
  const atTop = !more && view.content > 0 && view.y + view.h >= view.content - 48;
  // Unread: the newest row id when the user left the bottom; rows above it are new.
  const [anchorId, setAnchorId] = useState<string | null>(null);
  // Keep this local derived selection in sync before commit, rather than cascading through an effect.
  const nextAnchor = atBottom ? null : anchorId ?? rows[0]?.id ?? null;
  if (anchorId !== nextAnchor) setAnchorId(nextAnchor);
  const unread = anchorId ? Math.max(0, rows.findIndex((r) => r.id === anchorId)) : 0;
  /** Load pages (300 each) until the beginning or ~5000 events, then scroll to the very top. */
  async function jumpToStart() {
    if (loadingOlder || jumping) return;
    setJumping({ loaded: events.length });
    setCapped(false);
    try {
      setCapped(await loadOlder(loaded => setJumping({ loaded })));
    } finally {
      setJumping(null);
      toTopUntil.current = Date.now() + 4000;
      jumpTimer.current = setTimeout(alignTop, 120);
    }
  }
  return { listRef, alignTop, stopAlignment, jumping, capped, setCapped, setView, atBottom, atTop, unread, jumpToStart, jumpToLatest };
}
