import { useCallback, useEffect, useMemo, useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { ActivityIndicator, Button, Snackbar, Text } from "react-native-paper";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { type Agent, type SubSession } from "@xiaoaixiaoai/protocol";
import { type ReplyQuote } from "../lib/quote";
import { followSends, forget } from "../lib/outbox";
import { usePending } from "../lib/store";
import { openSub, type Crumb } from "../lib/subnav";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, statusColors } from "../theme/tokens";
import { EmptyState, TypingDots } from "./ui";
import { ReplyDots } from "./outbox";
import { BusyMascot } from "./Mascot";
import { useSessionEvents } from "./agent/useSessionEvents";
import { useChatViewport } from "./agent/useChatViewport";
import { SubCtx } from "./agent/ToolRows";
import { renderRow, MsgActionsCtx } from "./agent/ChatRows";
import { foldEvents, timelineRows } from "../lib/chat-timeline";
import { JUMP_CAP } from "../lib/chat-history";

interface ChatViewProps {
  agent: Agent;
  active: boolean;
  bottomInset: number;
  onNoSession: () => void;
  /** Quote a message into the parent's composer (undefined on read-only subagent view). */
  onQuote?: (q: ReplyQuote) => void;
  /** Read a subagent session of this agent instead of its own. */
  sub?: string;
  /** Known number of children of the session on screen (enables `session.children`). */
  childCount?: number;
  trail?: Crumb[];
}

export function ChatView(props: ChatViewProps) {
  // A new conversation owns a new event buffer, pagination and scroll position.
  return <SessionChatView key={JSON.stringify([props.agent.key, props.sub ?? null])} {...props} />;
}

function SessionChatView({
  agent,
  active,
  bottomInset,
  onNoSession,
  onQuote,
  sub,
  childCount,
  trail = [],
}: ChatViewProps) {
  const p = usePalette();
  const [copiedToast, setCopiedToast] = useState(false);
  const copyMsg = useCallback((value: string) => {
    Haptics.selectionAsync().catch(() => undefined);
    void Clipboard.setStringAsync(value).then(() => setCopiedToast(true));
  }, []);
  const agentLabel = agent.name?.trim() || agent.title?.trim() || "agent";
  const msgActions = useMemo(
    () => ({ copy: copyMsg, quote: onQuote, agentLabel }),
    [copyMsg, onQuote, agentLabel],
  );
  const history = useSessionEvents(agent, sub, active, childCount);
  const { events, more, streamState, linkOnline, effWorking, q, kids, loadingOlder, loadOlder } = history;
  const subCtx = useMemo(() => {
    const byCall = new Map<string, SubSession>();
    for (const s of kids.data?.sessions ?? []) if (s.parentCall) byCall.set(s.parentCall, s);
    return { byCall, open: (s: SubSession) => openSub(agent.key, trail, s) };
  }, [kids.data, agent.key, trail]);
  // Messages sent from this phone show at once and give way to the session's own copy (lib/outbox).
  const sendsAll = usePending((s) => (sub ? undefined : s.byAgent[agent.key]));
  const patchSend = usePending((s) => s.update);
  const [nowTick, setNowTick] = useState(() => Date.now());
  useEffect(() => {
    if (!sendsAll?.length && !effWorking) return;
    const t = setInterval(() => setNowTick(Date.now()), 5000);
    return () => clearInterval(t);
  }, [sendsAll?.length, effWorking]);
  const folded = useMemo(() => foldEvents(events), [events]);
  const sends = useMemo(() => followSends(sendsAll ?? [], folded, { status: agent.status, queued: agent.queued }, nowTick), [sendsAll, folded, agent.status, agent.queued, nowTick]);
  useEffect(() => {
    for (const x of sends.patches) patchSend(agent.key, x.id, x.patch);
    if (sends.drop.length) forget(agent.key, sends.drop);
  }, [sends, patchSend, agent.key]);
  const rows = useMemo(() => timelineRows(folded, sends, agent.key), [folded, sends, agent.key]);
  const { listRef, alignTop, stopAlignment, jumping, capped, setCapped, setView, atBottom, atTop, unread, jumpToStart, jumpToLatest } = useChatViewport(rows, history);
  // The stream can deliver the first events before the recovery query returns.
  // Do not hide a live conversation behind a slow/unavailable snapshot request.
  if (q.isLoading && !events.length) {
    return (
      <View style={{ flex: 1, alignItems: "center", justifyContent: "center", gap: space.sm }}>
        <ActivityIndicator />
        <Text style={{ color: p.faint, fontSize: 12 }}>正在接收对话…</Text>
      </View>
    );
  }
  if (q.isError && !events.length) {
    return <EmptyState mood="waiting" title="对话没加载出来" body={(q.error as Error).message} action={<Button textColor={p.accentText} onPress={() => q.refetch()}>再试一次</Button>} />;
  }
  if (q.data && !q.data.sessionKey && !events.length) {
    return (
      <EmptyState
        mood="waiting"
        title="还没找到它的对话记录"
        body={sub ? "这个子 agent 的会话暂时读不到。" : "这台电脑的 Uniflo 里没有和它对应的会话。可以先看终端画面。"}
        action={
          sub ? undefined : <Button mode="contained-tonal" icon="console" onPress={onNoSession} style={{ borderRadius: radius.pill }}>
            看终端
          </Button>
        }
      />
    );
  }
  if (!rows.length) return <EmptyState mood="sleepy" title="还没有对话" body={streamState === "error" || streamState === "stale" ? "实时连接暂时中断，正在重试；也可以点刷新。" : "它开始干活后，这里会实时更新。"} action={<Button textColor={p.accentText} onPress={() => q.refetch()}>刷新对话</Button>} />;

  return (
    <SubCtx.Provider value={subCtx}>
      <MsgActionsCtx.Provider value={msgActions}>
      <View style={{ flex: 1 }}>
        <FlatList
          ref={listRef}
          inverted
          data={rows}
          keyExtractor={(r) => r.id}
          renderItem={renderRow}
          ItemSeparatorComponent={() => <View style={{ height: space.md }} />}
          contentContainerStyle={{ paddingHorizontal: space.lg, paddingTop: bottomInset + space.md, paddingBottom: space.lg }}
          // Inverted: the list "end" is the top of the conversation. Older pages append there,
          // so the visible content keeps its offset from the bottom and nothing jumps.
          onEndReached={() => void loadOlder()}
          onEndReachedThreshold={1.5}
          onScroll={(e) => {
            const { contentOffset, layoutMeasurement, contentSize } = e.nativeEvent;
            setView({ y: contentOffset.y, h: layoutMeasurement.height, content: contentSize.height });
          }}
          scrollEventThrottle={64}
          onContentSizeChange={alignTop}
          onScrollBeginDrag={stopAlignment}
          ListFooterComponent={
            more ? (
              <View style={{ alignItems: "center", paddingVertical: space.md, minHeight: 40 }}>
                {loadingOlder ? <ActivityIndicator size={16} /> : null}
              </View>
            ) : (
              <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.md }}>
                <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
                <Text style={{ color: p.faint, fontSize: 11.5 }}>对话开头</Text>
                <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
              </View>
            )
          }
          ListHeaderComponent={
            // Inverted list: the header sits under the newest message. One at a time: working, or about to answer.
            !sub && effWorking ? (
              <WorkingBadge
                since={agent.statusSince}
                now={nowTick}
                label={agent.status !== "working" && (agent.subagentsWorking ?? 0) > 0 ? `子 agent 在干活（${agent.subagentsWorking} 个）` : undefined}
              />
            ) : sends.awaiting ? (
              <ReplyDots />
            ) : undefined
          }
          keyboardDismissMode="interactive"
          extraData={subCtx}
        />
        <View pointerEvents="box-none" style={{ position: "absolute", right: space.lg, bottom: bottomInset + space.md, alignItems: "flex-end", gap: space.sm }}>
          {jumping ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6, backgroundColor: p.surface, borderRadius: radius.pill, paddingHorizontal: space.md, minHeight: 36, borderWidth: 1, borderColor: p.divider }}>
              <ActivityIndicator size={12} />
              <Text style={{ color: p.muted, fontSize: 12.5 }}>正在往前翻，已载入 {jumping.loaded} 条</Text>
            </View>
          ) : null}
          {!atBottom && !atTop && !jumping ? (
            <JumpButton icon="arrow-collapse-up" label="到开头" onPress={jumpToStart} />
          ) : null}
          {!atBottom ? (
            <JumpButton
              icon="arrow-collapse-down"
              label={unread ? `到最新，${unread} 条新消息` : "到最新"}
              badge={unread}
              onPress={jumpToLatest}
            />
          ) : null}
        </View>
        {/* Quiet is not broken: only say so when the link is down or the computer reports it cannot read the session. */}
        {!linkOnline || streamState === "stale" || streamState === "error" ? (
          <View pointerEvents="none" style={{ position: "absolute", top: 4, alignSelf: "center", paddingHorizontal: 10, minHeight: 24, justifyContent: "center", borderRadius: radius.pill, backgroundColor: p.surface2 }}>
            <Text style={{ color: p.faint, fontSize: 11 }}>{!linkOnline ? "和服务器断开了，正在重连" : "实时更新暂时中断，每隔几秒自动刷新"}</Text>
          </View>
        ) : null}
        <Snackbar visible={capped} onDismiss={() => setCapped(false)} duration={4000}>
          对话太长，只载入了最近约 {JUMP_CAP} 条，这里是已载入部分的开头
        </Snackbar>
        <Snackbar visible={copiedToast} onDismiss={() => setCopiedToast(false)} duration={1600}>
          已复制
        </Snackbar>
      </View>
      </MsgActionsCtx.Provider>
    </SubCtx.Provider>
  );
}

function workedFor(ms: number): string {
  const s = Math.max(0, Math.round(ms / 1000));
  if (s < 60) return "刚开始";
  const m = Math.floor(s / 60);
  return m < 60 ? `${m} 分钟` : m % 60 ? `${Math.floor(m / 60)} 小时 ${m % 60} 分` : `${Math.floor(m / 60)} 小时`;
}

/** Under the newest message while the agent works: the busy mascot on a soft card, and for how long. */
function WorkingBadge({ since, now, label }: { since?: number; now: number; label?: string }) {
  const p = usePalette();
  const c = statusColors("working", p.dark);
  return (
    <View accessibilityLiveRegion="polite" style={{ flexDirection: "row", paddingTop: space.md }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: space.md,
          backgroundColor: p.surface,
          borderRadius: radius.card,
          paddingLeft: space.sm,
          paddingRight: space.lg,
          paddingVertical: 6,
          borderWidth: 1,
          borderColor: p.dark ? p.surface3 : "#F6DDE8",
          elevation: p.dark ? 0 : 1,
          shadowColor: p.shadow,
          shadowOpacity: 0.1,
          shadowRadius: 8,
          shadowOffset: { width: 0, height: 3 },
        }}
      >
        <BusyMascot size={44} />
        <View style={{ width: 1, alignSelf: "stretch", marginVertical: 4, backgroundColor: p.divider }} />
        <View style={{ gap: 1 }}>
          <Text style={{ fontFamily: fonts.cute, fontSize: 15.5, color: p.accentText }}>{label ?? "正在干活"}</Text>
          <Text style={{ color: p.muted, fontSize: 12, fontFamily: fonts.bodySemi }}>{since ? workedFor(now - since) : "刚开始"}</Text>
        </View>
        <View style={{ marginLeft: space.xs }}>
          <TypingDots color={c.fg} />
        </View>
      </View>
    </View>
  );
}

/** Small round floating button for the chat's "到开头 / 到最新" jumps. */
function JumpButton({ icon, label, badge, onPress }: { icon: "arrow-collapse-up" | "arrow-collapse-down"; label: string; badge?: number; onPress: () => void }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      onPress={onPress}
      hitSlop={4}
      style={({ pressed }) => ({
        width: 44,
        height: 44,
        borderRadius: 22,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: pressed ? p.surface3 : p.surface,
        borderWidth: 1,
        borderColor: p.divider,
        shadowColor: p.shadow,
        shadowOpacity: p.dark ? 0 : 0.18,
        shadowRadius: 8,
        shadowOffset: { width: 0, height: 3 },
        elevation: p.dark ? 0 : 3,
      })}
    >
      <MaterialCommunityIcons name={icon} size={20} color={p.ink} />
      {badge ? (
        <View style={{ position: "absolute", top: -6, right: -6, minWidth: 20, height: 20, borderRadius: 10, paddingHorizontal: 5, alignItems: "center", justifyContent: "center", backgroundColor: p.primary }}>
          <Text style={{ color: p.onPrimary, fontFamily: fonts.bodyBold, fontSize: 11 }}>{badge > 99 ? "99+" : badge}</Text>
        </View>
      ) : null}
    </Pressable>
  );
}
