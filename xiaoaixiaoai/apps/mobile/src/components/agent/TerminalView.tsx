import { memo, useCallback, useEffect, useMemo, useRef, useState, type ComponentRef } from "react";
import { Pressable, ScrollView, View, type TextStyle } from "react-native";
import { ActivityIndicator, Button, IconButton, Text } from "react-native-paper";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQuery } from "@tanstack/react-query";
import { type Agent, type TerminalStreamParams } from "@xiaoaixiaoai/protocol";
import { call, subscribe } from "../../lib/relay";
import { onQueueEvent } from "../../lib/outbox";
import { useLive } from "../../lib/store";
import { TERM_BG, TERM_FG } from "../../lib/ansi";
import { TermScreen, type ScreenView, type ShownRow } from "../../lib/termscreen";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";
import { EmptyState } from "../ui";

const TERM_PAD = 12;
const READ_SIZE = 12.5;

/** Per-font-size cell metrics, measured once from the real fonts (mono cell, CJK fallback glyph). */
function useCellMetrics() {
  const [m, setM] = useState<{ cell: number; cjk: number } | null>(null);
  const probe = (
    <View pointerEvents="none" style={{ position: "absolute", opacity: 0, left: -9999, top: 0 }}>
      <ScrollView horizontal>
        <View>
          <Text style={{ fontFamily: fonts.mono, fontSize: 20 }} onTextLayout={(e) => setM((x) => ({ cjk: x?.cjk ?? 20, cell: (e.nativeEvent.lines[0]?.width ?? 120) / 10 / 20 }))}>
            MMMMMMMMMM
          </Text>
          <Text style={{ fontFamily: fonts.mono, fontSize: 20 }} onTextLayout={(e) => setM((x) => ({ cell: x?.cell ?? 0.6, cjk: (e.nativeEvent.lines[0]?.width ?? 200) / 10 / 20 }))}>
            中中中中中中中中中中
          </Text>
        </View>
      </ScrollView>
    </View>
  );
  // Ratios per 1pt of font size; fall back to Maple Mono-ish values until measured.
  return { cellRatio: m?.cell ?? 0.6, cjkRatio: m?.cjk ?? 1, probe };
}

/** One terminal line. Rendered again only when its own content (or the font) changes. */
const TermRow = memo(function TermRow({ row, style, wideGap }: { row: ShownRow; style: TextStyle; wideGap: number }) {
  return (
    <Text selectable style={style}>
      {row.runs.map((r, j) => (
        <Text
          key={j}
          style={{
            color: r.fg,
            backgroundColor: r.bg,
            fontFamily: r.bold ? fonts.monoBold : fonts.mono,
            fontStyle: r.italic ? "italic" : "normal",
            textDecorationLine: r.underline ? "underline" : "none",
            letterSpacing: r.wide ? wideGap : 0,
          }}
        >
          {r.text}
        </Text>
      ))}
    </Text>
  );
});

/** Lines keyed by an id that moves with them, so a scroll mounts the new lines and moves the rest. */
const TermRows = memo(function TermRows({ view, style, wideGap }: { view: ScreenView; style: TextStyle; wideGap: number }) {
  return (
    <View>
      {view.rows.map((r) => (
        <TermRow key={r.id} row={r.row} style={style} wideGap={wideGap} />
      ))}
    </View>
  );
});

type LiveState = "connecting" | "live" | "stale" | "error";

export function TerminalView({ agent, active }: { agent: Agent; active: boolean }) {
  const p = usePalette();
  const scroller = useRef<ComponentRef<typeof ScrollView>>(null);
  const [follow, setFollow] = useState(true);
  const [copied, setCopied] = useState(false);
  const [width, setWidth] = useState(0);
  const [modePick, setMode] = useState<"fit" | "read" | null>(null);
  const [zoom, setZoom] = useState(READ_SIZE);
  const [liveState, setLiveStateNow] = useState<LiveState>("connecting");
  const liveRef = useRef<LiveState>("connecting");
  const setLiveState = useCallback((s: LiveState) => {
    if (liveRef.current === s) return;
    liveRef.current = s;
    setLiveStateNow(s);
  }, []);
  /** A screen came on the current stream. */
  const [gotLive, setGotLive] = useState(false);
  const gotLiveRef = useRef(false);
  /** The stream gave nothing for a while after subscribing. */
  const [slow, setSlow] = useState(false);
  const [attempt, setAttempt] = useState(0);
  const failures = useRef(0);
  const pinch = useRef<{ d: number; size: number } | null>(null);
  const busy = agent.status === "working" || agent.status === "blocked";
  const [screen] = useState(() => new TermScreen());
  const [view, setView] = useState<ScreenView | null>(null);
  const frame = useRef<number | null>(null);
  // However many paints arrive, the view renders at most once per display frame, with the latest.
  const show = useCallback(() => {
    if (frame.current !== null) return;
    frame.current = requestAnimationFrame(() => {
      frame.current = null;
      setView(screen.view());
    });
  }, [screen]);
  useEffect(
    () => () => {
      if (frame.current !== null) cancelAnimationFrame(frame.current);
    },
    [],
  );
  // Polling is the recovery path: only while the stream is down or has not delivered yet.
  const poll = active && (liveState === "error" || liveState === "stale" || (!gotLive && slow));
  const q = useQuery({
    queryKey: ["terminal.read", agent.key],
    queryFn: () => call(agent.deviceId, "terminal.read", { agent: agent.key, lines: 120 }),
    enabled: poll,
    staleTime: 10_000,
    refetchInterval: poll ? (busy ? 5000 : 12000) : false,
    retry: 1,
  });
  useEffect(() => {
    // A polled (or cached) screen only while the stream has given nothing newer.
    if (!q.data || (gotLiveRef.current && liveRef.current === "live")) return;
    screen.screen(q.data);
    show();
  }, [q.data, screen, show]);
  useEffect(() => {
    if (!active) return;
    setLiveState("connecting");
    gotLiveRef.current = false;
    // eslint-disable-next-line react-hooks/set-state-in-effect -- A new external terminal subscription invalidates delivery state before its callbacks arrive.
    setGotLive(false);
    setSlow(false);
    screen.restart();
    let retry: ReturnType<typeof setTimeout> | undefined;
    const again = (ms: number) => {
      retry ??= setTimeout(() => setAttempt((n) => n + 1), ms);
    };
    const slowTimer = setTimeout(() => setSlow(true), 1500);
    const got = () => {
      if (!gotLiveRef.current) {
        gotLiveRef.current = true;
        setGotLive(true);
      }
      setLiveState("live");
      show();
    };
    const params: TerminalStreamParams = { agent: agent.key, history: 120, rows: true };
    const stop = subscribe(
      agent.deviceId,
      "terminal",
      params,
      (event) => {
        if (event?.kind === "terminal_rows") {
          // A missed change: subscribe again, which starts with a whole screen.
          if (screen.rows(event)) got();
          else again(0);
        } else if (event?.kind === "terminal" && event.screen) {
          // Computers before row changes send the whole screen each time.
          screen.screen(event.screen);
          got();
        } else if (event?.kind === "stale") setLiveState("stale");
        else if (event?.kind === "queue") onQueueEvent(agent.key, event);
      },
      (state) => {
        if (state.status === "open") {
          failures.current = 0;
          setLiveState("live");
        } else {
          // Refused or ended (the computer went away): poll meanwhile and try the stream again.
          setLiveState("error");
          again(Math.min(30_000, 3000 * 2 ** failures.current++));
        }
      },
    );
    // An unchanged screen sends nothing: silence is not a lost stream.
    return () => {
      clearTimeout(retry);
      clearTimeout(slowTimer);
      stop();
    };
  }, [active, agent.deviceId, agent.key, attempt, screen, show, setLiveState]);
  const linkOnline = useLive((s) => s.link === "online");
  const shown: LiveState = !linkOnline ? "stale" : liveState;
  const { cellRatio, cjkRatio, probe } = useCellMetrics();
  const cols = Math.max(view?.cols ?? 0, view?.widest ?? 0, 20);
  // Wide terminals (e.g. 191 cols) are unreadable when squeezed: default to readable size + horizontal scroll.
  const mode = modePick ?? (cols <= 100 ? "fit" : "read");
  const fitSize = width ? Math.max(5, Math.min(16, (width - TERM_PAD * 2) / (cols * cellRatio))) : READ_SIZE;
  const fontSize = mode === "fit" ? fitSize : zoom;
  const cellW = fontSize * cellRatio;
  // Wide chars render in the system CJK font; pad each to exactly two mono cells.
  const wideGap = 2 * cellW - fontSize * cjkRatio;
  const lineHeight = Math.round(fontSize * 1.38);
  const rowStyle = useMemo<TextStyle>(() => ({ fontFamily: fonts.mono, fontSize, lineHeight, height: lineHeight, color: TERM_FG }), [fontSize, lineHeight]);

  useEffect(() => {
    if (follow) requestAnimationFrame(() => scroller.current?.scrollToEnd({ animated: false }));
  }, [follow, fontSize]);

  if (!view && q.isError) {
    return <EmptyState mood="waiting" title="终端画面没拿到" body={(q.error as Error).message} action={<Button textColor={p.accentText} onPress={() => q.refetch()}>再试一次</Button>} />;
  }
  if (!view) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
        <ActivityIndicator />
        <Text style={{ color: p.faint, fontSize: 12 }}>正在接收终端画面…</Text>
      </View>
    );
  }
  const empty = view.rows.length === 0;
  return (
    <View
      style={{ flex: 1, marginHorizontal: space.lg, marginTop: space.md, marginBottom: space.sm, borderRadius: radius.card, backgroundColor: TERM_BG, overflow: "hidden" }}
      onTouchStart={(e) => {
        const t = e.nativeEvent.touches;
        if (t.length === 2) pinch.current = { d: Math.hypot(t[0]!.pageX - t[1]!.pageX, t[0]!.pageY - t[1]!.pageY), size: fontSize };
      }}
      onTouchMove={(e) => {
        const t = e.nativeEvent.touches;
        if (t.length !== 2 || !pinch.current) return;
        const d = Math.hypot(t[0]!.pageX - t[1]!.pageX, t[0]!.pageY - t[1]!.pageY);
        const next = Math.round(Math.max(5, Math.min(22, (pinch.current.size * d) / pinch.current.d)) * 2) / 2;
        if (next !== zoom || mode !== "read") {
          setMode("read");
          setZoom(next);
        }
      }}
      onTouchEnd={(e) => {
        if (e.nativeEvent.touches.length < 2) pinch.current = null;
      }}
    >
      {probe}
      <View style={{ flexDirection: "row", alignItems: "center", paddingLeft: space.lg, paddingRight: space.xs, minHeight: 44, backgroundColor: "#211B2C" }}>
        <Text style={{ flex: 1, fontFamily: fonts.mono, fontSize: 12, color: "#CFC5DA" }} numberOfLines={1}>
          {agent.localId} · {agent.where ?? agent.harness}
          {view.cols ? `  ${view.cols}×${view.height ?? view.rows.length}` : ""}
        </Text>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 4, marginRight: 4 }}>
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: shown === "live" ? "#5ED6A7" : shown === "stale" ? "#F0B85A" : "#E9819E" }} />
          <Text style={{ color: "#CFC5DA", fontSize: 10 }}>{shown === "live" ? "实时" : shown === "stale" ? "重连中" : shown === "connecting" ? "连接中" : "轮询"}</Text>
        </View>
        {q.isFetching ? <ActivityIndicator size={12} color="#CFC5DA" style={{ marginRight: 8 }} /> : null}
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={mode === "fit" ? "切换到正常字号，可以左右滑动" : "切换到适应宽度"}
          onPress={() => {
            if (mode === "fit") {
              setZoom(READ_SIZE);
              setMode("read");
            } else setMode("fit");
          }}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 4, minHeight: 36, paddingHorizontal: 10, borderRadius: radius.pill, backgroundColor: pressed ? "#3A3148" : "#2C2439" })}
        >
          <MaterialCommunityIcons name={mode === "fit" ? "arrow-expand-horizontal" : "format-size"} size={15} color="#EDE6F3" />
          <Text style={{ color: "#EDE6F3", fontSize: 12, fontFamily: fonts.bodySemi }}>{mode === "fit" ? "适应宽度" : `${fontSize} 号字`}</Text>
        </Pressable>
        <IconButton
          icon={copied ? "check" : "content-copy"}
          size={18}
          iconColor="#EDE6F3"
          accessibilityLabel="复制终端内容"
          onPress={async () => {
            await Clipboard.setStringAsync(screen.plain());
            setCopied(true);
            setTimeout(() => setCopied(false), 1500);
          }}
        />
      </View>
      <ScrollView
        ref={scroller}
        onLayout={(e) => {
          setWidth(e.nativeEvent.layout.width);
          // A keyboard opening below shrinks the screen: keep the newest lines in view.
          if (follow) requestAnimationFrame(() => scroller.current?.scrollToEnd({ animated: false }));
        }}
        // Only when the content grows or shrinks: a scroll of a full history keeps its height and stays at the bottom.
        onContentSizeChange={() => {
          if (follow) scroller.current?.scrollToEnd({ animated: false });
        }}
        onScrollBeginDrag={() => setFollow(false)}
        onMomentumScrollEnd={(e) => {
          const { contentOffset, contentSize, layoutMeasurement } = e.nativeEvent;
          setFollow(contentOffset.y + layoutMeasurement.height >= contentSize.height - 24);
        }}
        contentContainerStyle={{ paddingVertical: TERM_PAD }}
      >
        <ScrollView horizontal showsHorizontalScrollIndicator={mode !== "fit"} contentContainerStyle={{ paddingHorizontal: TERM_PAD }}>
          {empty ? <Text style={rowStyle}>（屏幕是空的）</Text> : <TermRows view={view} style={rowStyle} wideGap={wideGap} />}
        </ScrollView>
      </ScrollView>
      {!follow ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel="跳到最新"
          onPress={() => setFollow(true)}
          style={{ position: "absolute", right: space.md, bottom: space.md, flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: p.lavenderContainer, borderRadius: radius.pill, paddingHorizontal: space.md, minHeight: 40 }}
        >
          <MaterialCommunityIcons name="arrow-collapse-down" size={16} color={p.onLavender} />
          <Text style={{ fontFamily: fonts.bodyBold, color: p.onLavender, fontSize: 13.5 }}>到最新</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
