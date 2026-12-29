import { useCallback, useRef, useState } from "react";
import { Keyboard, KeyboardAvoidingView, Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { Button, Dialog, Portal, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Stack, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { ConversationSheet } from "../components/conversation/ConversationSheet";
import { OriginalMessage } from "../components/conversation/OriginalMessage";
import { ReplyBox, type ReplyMode } from "../components/conversation/ReplyBox";
import { DeskAction } from "../components/Secretary";
import { useKeyboardVisible } from "../lib/useKeyboardVisible";
import { useWatches } from "../lib/useActivity";
import { useOriginalReader } from "../components/conversation/useOriginalReader";
import * as Clipboard from "expo-clipboard";
import { useManualDelivery } from "../components/conversation/useManualDelivery";
import { DeliveryEvidence } from "../components/conversation/DeliveryEvidence";
import { FollowTimePicker, type FollowTime } from "../components/conversation/FollowTime";
import { followDeadline } from "../lib/agenda";
import {
  canReplyToAgent,
  sameProjectTarget,
} from "@xiaoaixiaoai/protocol";
import { useLive, useSettings } from "../lib/store";
import { OrbitPage } from "../components/companion/OrbitPage";
import { originalAuthor } from "../lib/original-author";
import { RuntimeQuestionPrompt } from "../components/RuntimeQuestionPrompt";
import { harnessLook } from "../lib/harness";
import { agentTitle, shortPath } from "../lib/format";
import {
  linkedFollow,
  pendingSendFingerprint,
} from "../lib/inbox";
import { compose, manage, stopSupervision, useAssistant } from "../lib/assistant";
import { fonts, space } from "../theme/tokens";
import { usePalette } from "../theme/theme";

export default function Conversation() {
  const { agent, session, event } = useLocalSearchParams<{ agent: string; session: string; event?: string }>();
  const account = useSettings((s) => JSON.stringify([s.server, s.deviceId, agent, session]));
  const origin = useLive((s) => {
    const a = s.agents[agent?.split("/")[0] ?? ""]?.find((row) => row.key === agent && row.sessionKey === session);
    return JSON.stringify([a?.harness, a?.cwd, a?.where]);
  });
  return (
    <SessionThread
      key={JSON.stringify([account, origin])}
      id={agent}
      session={session}
      event={event}
      account={account}
    />
  );
}
function SessionThread({
  id: key,
  session,
  event,
  account,
}: {
  id: string;
  session: string;
  event?: string;
  account: string;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const [menu, setMenu] = useState<"more" | "details">();
  const [handoff, setHandoff] = useState<{ id: string; kind: "watch" | "follow" }>();
  const typing = useKeyboardVisible();
  const [focused, setFocused] = useState(false);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      return () => setFocused(false);
    }, []),
  );
  const agent = useLive((s) =>
    s.agents[key?.split("/")[0] ?? ""]?.find((a) => a.key === key && a.sessionKey === session),
  );
  const hostId = agent?.deviceId;
  const online = useLive((s) => s.link === "online" && !!s.devices[agent?.deviceId ?? ""]?.online);
  const items = useAssistant((s) => s.items);
  const affairs = useAssistant((s) => s.affairs);
  const link = useAssistant((s) => s.projects.find((l) => sameProjectTarget(l, agent)));
  const tracking = agent && linkedFollow(agent, affairs);
  const { watches, now } = useWatches();
  const watch = watches.find(s => s.agent === key && (s.session ?? s.assignment?.session) === session &&
    !s.endedAt && !s.historyOnly && !s.legacyReceiptOnly && !s.grants?.release && s.expiresAt > now);
  const selfAction = items.findLast(
    (i) => i.action?.agent === key && i.agentSessionKey === session && i.action?.kind === "send",
  );
  const drafts = useRef<Record<string, { text: string; anchor?: string | null }>>({});
  const [draft, setDraft] = useState("");
  const [anchor, setAnchor] = useState<string | null>();
  const [mode, setMode] = useState<ReplyMode>("self");
  const [note, setNote] = useState("");
  const [schedule, setSchedule] = useState<FollowTime>({ time: "", condition: "pending" });
  const [duplicate, setDuplicate] = useState<string>();
  const [submitting, setSubmitting] = useState<typeof mode | "lookup" | "takeover">();
  const busy = !!submitting;
  const lock = useRef(false);
  const {
    page, events, rows, head, reply, before, hasQuestion, hint, loadingEarlier,
    query: q, scroll, visibleArt, jump, locate, measure, latestOffscreen, trackViewport, setQuestionY, more,
  } = useOriginalReader({ account, agent, id: key, session, event, online, focused, onError: setNote });
  const { deliver, pending, ready, uncertain, receipt } = useManualDelivery({
    account, agent: key, session, host: hostId, active: online && focused && !!page && !busy,
    revision: q.dataUpdatedAt, events, onError: setNote,
  });
  const stale = anchor !== undefined && head !== anchor;
  const canSend =
    !!agent?.originalWindow && canReplyToAgent(agent) && !!page?.canSend && !page.pendingQuestions?.length;
  const decision = agent?.status === "blocked" && !agent.errored;
  const decisionId = tracking?.state === "decision" ? tracking.observed : reply?.id;
  const mismatch = !!q.data && !page;
  const pendingDraft = selfAction?.action?.state === "pending" && selfAction;
  const takenOver = tracking?.state === "paused" && tracking.takeover;
  // A deliberate second submission is a new request. Never carry its consent
  // across a different draft, receipt, message, or navigation.
  function duplicateKey(state: Pick<ReturnType<typeof useAssistant.getState>, "items" | "affairs">) {
    const risk = pendingSendFingerprint(agent, state.items, state.affairs, draft);
    return risk && JSON.stringify([risk, head, event, draft]);
  }
  if (duplicate && (!focused || !online || !canSend || q.isError || stale || mode !== "self" ||
      duplicate !== duplicateKey({ items, affairs }))) {
    setDuplicate(undefined);
    setNote("会话或回执有变化，先核对一下。");
  }

  async function submit(lookup = false, confirmed?: string) {
    if (lock.current || !focused || !agent || !page || !online || !ready || (!lookup && q.isError)) return;
    if (confirmed && (confirmed !== duplicate || mode !== "self")) return;
    if (!lookup && mode === "self" && !stale && canSend && !uncertain) {
      const risk = duplicateKey(useAssistant.getState());
      if (confirmed) {
        setDuplicate(undefined);
        if (confirmed !== risk) {
          setNote("回执刚有变化，先核对一下。");
          return;
        }
      } else if (risk) {
        Keyboard.dismiss();
        setDuplicate(risk);
        return;
      }
    }
    lock.current = true;
    setSubmitting(lookup ? "lookup" : mode);
    setNote("");
    try {
      if (!lookup && stale) throw new Error("对话已有变化，请重新核对。");
      if (!lookup && mode === "follow") {
        if (!head || tracking) throw new Error("请先核对最新的原会话和跟进。");
        await manage({
          op: "create",
          kind: "follow",
          ...followDeadline(schedule.time, schedule.condition),
          agent: key,
          session,
          anchor: head ?? undefined,
          text: draft || "等明确结论或需要我决定的问题",
        });
        setSchedule({ time: "", condition: "pending" });
        setMode("self");
        setNote(schedule.time ? "已记下汇报时间，只观察这段对话。" : "已开始观察，不会代发。");
      } else if (!lookup && mode === "compose") {
        if (!reply || reply.truncated) throw new Error("还没有完整回信。");
        await compose(key, session, reply.id, draft);
        router.navigate("/");
      } else {
        if (!lookup && (!canSend || uncertain || !draft.trim())) return;
        const verified = await deliver(lookup ? null : { text: draft, after: head });
        void q.refetch();
        if (verified.status === "rejected") return;
      }
      if (!lookup) {
        delete drafts.current[mode];
        setDraft(mode === "follow" ? drafts.current.self?.text ?? "" : "");
        setAnchor(mode === "follow" ? drafts.current.self?.anchor : undefined);
      }
    } catch (e) {
      setNote((e as Error).message);
    } finally {
      lock.current = false;
      setSubmitting(undefined);
    }
  }

  const select = (next: ReplyMode) => {
    if (mode === next || busy) return;
    drafts.current[mode] = { text: draft, anchor };
    setMode(next);
    setDraft(drafts.current[next]?.text ?? "");
    setAnchor(drafts.current[next]?.anchor);
    setNote("");
  };
  const copy = async () => {
    try {
      await Clipboard.setStringAsync(draft, { android: { isSensitive: true } });
      setNote("已复制，可以到电脑原窗口粘贴。");
    } catch { setNote("没能复制，请长按文字选择。"); }
  };
  const open = (which: typeof menu) => { Keyboard.dismiss(); setMenu(which); };
  const activeFollow = tracking && tracking.state !== "paused" ? tracking : undefined;
  const assignment = watch ? { id: watch.id, kind: "watch" as const } :
    activeFollow ? { id: activeFollow.id, kind: "follow" as const } : undefined;
  const taking = handoff && handoff.id === assignment?.id && handoff.kind === assignment.kind && online && focused && !busy;
  if (handoff && !taking) setHandoff(undefined);
  async function takeOver() {
    if (!taking || !handoff || lock.current) return;
    setHandoff(undefined);
    lock.current = true;
    setSubmitting("takeover");
    try {
      if (handoff.kind === "watch") await stopSupervision(handoff.id);
      else await manage({ op: "pause", id: handoff.id });
      select("self");
      setNote(handoff.kind === "watch" ? "已停止巡查。" : "已暂停跟进。");
    } catch (e) { setNote((e as Error).message); }
    finally { lock.current = false; setSubmitting(undefined); }
  }

  const title = link ? link.project + " · " + link.role : agent ? agentTitle(agent) : "原会话";
  const origin = agent && [harnessLook(agent.harness, false).label, shortPath(agent.cwd) || agent.where].filter(Boolean).join(" · ");
  const hasDecision = decision || tracking?.state === "decision" || hasQuestion;
  const reference = !!event && (rows.at(-1)?.id !== event || hasQuestion) && rows.some(r => r.id === event);
  const copyOnly = mode === "self" && !canSend;
  const message = stale ? "原话已更新。看过新消息再用这份草稿。" :
    note || (mode === "compose" ? !reply || reply.truncated ? "还没有完整回信可以拟稿。" : "根据最新回信拟稿，等你确认再发。" :
    mode === "follow" ? "只观察这段会话，有结果再告诉你。" :
    takenOver ? "电脑上已开始新一轮，跟进已暂停。" :
    copyOnly && !uncertain && !!page && !hasQuestion ? page.readOnlyReason || "此处只读，可以复制到电脑原窗口。" : "");
  const disabled = busy || (copyOnly ? !draft.trim() :
    !ready || stale || !page || q.isError || !online ||
    (mode !== "follow" && !draft.trim()) || (mode === "self" && uncertain) ||
    (mode === "follow" && (!head || !!tracking)) || (mode === "compose" && (!reply || !!reply.truncated)));

  return (
    <OrbitPage>
      <Stack.Screen options={{ headerShown: false, title }} />
      <View style={{ paddingTop: insets.top + 4, paddingHorizontal: 8, paddingBottom: 6,
        borderBottomWidth: 1, borderBottomColor: p.divider, flexDirection: "row", gap: 4, alignItems: "center" }}>
        <DeskAction icon="back" iconOnly label="返回" onPress={() => router.canGoBack() ? router.back() : router.replace("/messages")} />
        <Pressable style={{ flex: 1, gap: 3, minHeight: 48, justifyContent: "center" }} disabled={!agent}
          accessibilityRole="button" accessibilityLabel={title + "，会话信息"} onPress={() => open("details")}>
          <Text numberOfLines={1} style={{ fontFamily: fonts.cute, fontSize: 21, color: p.ink }}>{title}</Text>
          {origin ? <Text numberOfLines={1} ellipsizeMode="middle" style={{ fontSize: 13, color: p.muted }}>{origin}</Text> : null}
        </Pressable>
        {assignment && !busy && online ? <Button compact onPress={() => { Keyboard.dismiss(); setHandoff(assignment); }}>接手</Button> : null}
        {agent ? <DeskAction label="会话信息" icon="tune" iconOnly onPress={() => open("details")} /> : null}
      </View>
      {!agent ? (
        <Text style={{ padding: 20 }}>原会话已关闭或切换，无法继续。</Text>
      ) : (
        <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
          {hint ? <Text style={{ color: p.muted, paddingHorizontal: space.md, paddingVertical: 5 }}>{hint}</Text> : null}
          {hasDecision ? (
            <Pressable accessibilityRole="button" accessibilityHint="定位问题" onPress={() => locate(decisionId)}
              style={{ backgroundColor: p.accentContainer, paddingHorizontal: 16, paddingVertical: 9, minHeight: 46,
                alignItems: "center", flexDirection: "row", gap: 10 }}>
              <Text style={{ flex: 1, color: p.ink, lineHeight: 21 }} numberOfLines={typing ? 1 : 2}>
                {page?.pendingQuestions?.[0]?.questions[0]?.question || (decision && agent.statusNote) || tracking?.latest || "等你决定"}
              </Text>
              <Text style={{ color: p.accentText, fontWeight: "600" }}>定位问题</Text>
            </Pressable>
          ) : null}
          <ScrollView
            ref={scroll} style={{ flex: 1 }} keyboardDismissMode="on-drag" keyboardShouldPersistTaps="handled"
            scrollEventThrottle={180}
            onLayout={({ nativeEvent }) => trackViewport({ height: nativeEvent.layout.height })}
            onContentSizeChange={(_, content) => trackViewport({ content })}
            onScroll={({ nativeEvent }) =>
              trackViewport({
                offset: nativeEvent.contentOffset.y,
                height: nativeEvent.layoutMeasurement.height,
                content: nativeEvent.contentSize.height,
              })
            }
            contentContainerStyle={{ paddingHorizontal: 18, paddingVertical: 21, gap: 22 }}
          >
            {!online || q.isError ? <Text style={{ color: p.error }}>未同步，当前仅供核对。</Text> : null}
            {q.isLoading ? <Text style={{ color: p.muted }}>正在核对原话…</Text> : null}
            {mismatch ? <Text style={{ color: p.error }}>电脑返回的会话已变化，请重新核对后再回复。</Text> : null}
            {q.isError || mismatch ? <Button onPress={() => void q.refetch()}>重新读取</Button> : null}
            {before ? (
              <Button compact disabled={loadingEarlier || !online} loading={loadingEarlier} onPress={() => void more()}>
                更早的原话
              </Button>
            ) : null}
            {page && !rows.length && !page.pendingQuestions?.length ? (
              <Text style={{ color: p.muted }}>这个会话暂时没有可读原话。</Text>
            ) : null}
            {rows.map((row, index) => row.kind === "user_message" || row.kind === "assistant_message"
              ? <OriginalMessage key={row.id} row={row} agentKey={key} session={session}
                  showImage={online && focused && !q.isError && visibleArt.has(row.id)} onToast={setNote}
                  author={originalAuthor(agent, row, events, items, affairs, pending, receipt)}
                  target={event === row.id} latest={!q.isError && online && index === rows.length - 1}
                  measure={measure} /> : null)}
            {page?.pendingQuestions?.length ? (
              <View onLayout={({ nativeEvent }) => setQuestionY(nativeEvent.layout.y)}>
                <RuntimeQuestionPrompt
                  agent={agent}
                  pendingQuestions={page.pendingQuestions}
                  online={online && !q.isError}
                  canSend={!!page.canSend}
                  onAnswered={() => void q.refetch()}
                  onToast={setNote}
                />
              </View>
            ) : null}
          </ScrollView>
          {reference || latestOffscreen ? (
            <View style={{ paddingHorizontal: 16, flexDirection: "row", alignItems: "center", justifyContent: "space-between",
              gap: 10, backgroundColor: p.surface, borderTopWidth: 1, borderTopColor: p.divider }}>
              {reference ? <Pressable accessibilityRole="button" onPress={() => locate(event, true)}
                style={{ minHeight: 46, justifyContent: "center", flexShrink: 1 }}>
                <Text style={{ fontWeight: "600", color: p.skyText }}>当时原话</Text>
              </Pressable> : <View />}
              <Pressable accessibilityRole="button" onPress={jump}
                style={{ minHeight: 46, justifyContent: "center", flexShrink: 1 }}>
                <Text style={{ color: p.accentText, fontWeight: "600" }}>{hasQuestion ? "查看当前问题" : "回到最新"}</Text>
              </Pressable>
            </View>
          ) : null}
          <View style={{ paddingHorizontal: 14, paddingBottom: (typing ? 0 : insets.bottom) + 9,
            borderTopWidth: 1, borderTopColor: p.divider, backgroundColor: p.surface }}>
            <ScrollView style={{ flexGrow: 0, maxHeight: Math.min(height * 0.24, typing ? 80 : 156) }}
              keyboardShouldPersistTaps="handled">
              {submitting === "self" || submitting === "lookup" ? (
                <Text accessibilityLiveRegion="polite" style={{ color: p.muted }}>
                  {submitting === "self" ? "正在发送，等原会话回执…" : "正在核对原请求，不会重发…"}
                </Text>
              ) : receipt ? <DeliveryEvidence delivery={receipt} /> : null}
              {uncertain && !busy ? <Button compact onPress={() => void submit(true)}>核对原请求 · 不重发</Button> : null}
              {pendingDraft ? <Button compact onPress={() => router.navigate("/")}>有一份草稿等你核对</Button> : null}
              {message && !busy ? (
                <View style={{ flexDirection: "row", alignItems: "center", gap: 6, paddingTop: 8 }}>
                  <Text accessibilityLiveRegion="polite" style={{ color: p.muted, fontSize: 14, lineHeight: 21, flex: 1 }}>{message}</Text>
                  {stale ? <Button compact disabled={!page || !online || q.isError}
                    onPress={() => { setAnchor(head); setNote("已按最新原话重新核对。"); }}>已核对新消息</Button> : null}
                </View>
              ) : null}
              {mode === "follow" && !tracking ? (
                <FollowTimePicker disabled={busy} value={schedule} onChange={value => {
                  setSchedule(value);
                  if (value.time && anchor === undefined) setAnchor(head);
                  if (!value.time && !draft) setAnchor(undefined);
                }} />
              ) : null}
            </ScrollView>
            <ReplyBox value={draft} mode={mode} busy={busy} disabled={disabled} copyOnly={copyOnly}
              changeMode={select} more={() => open("more")} submit={() => void (copyOnly ? copy() : submit())}
              onChange={v => {
                setDraft(v);
                setAnchor(v || (mode === "follow" && schedule.time) ? (anchor === undefined ? head : anchor) : undefined);
              }} />
          </View>
        </KeyboardAvoidingView>
      )}
      {menu && agent ? <ConversationSheet title={menu === "details" ? "会话信息" : "更多操作"} dismiss={() => setMenu(undefined)}
        actions={menu === "details" ? [
          { label: "查看完整上下文", detail: [title, origin].filter(Boolean).join("\n"), icon: "screens",
            onPress: () => router.push({ pathname: "/agent/[key]", params: { key } }) },
          { label: link ? "查看项目分工" : "关联项目", icon: "grid",
            onPress: () => router.push({ pathname: "/projects", params: { agent: key, session } }) },
        ] : [
          ...(watch ? [{ label: "托管详情", detail: watch.goal, icon: "review" as const,
            onPress: () => router.push({ pathname: "/progress", params: { kind: "watch", id: watch.id } }) }] : []),
          { label: tracking ? "查看跟进" : "请她跟进", icon: "bell", detail: tracking ? undefined : "只观察原会话，可以约好汇报时间。",
            onPress: () => tracking ? router.navigate({ pathname: "/affairs", params: { affair: tracking.id } }) : select("follow") },
          ...(draft ? [{ label: "复制当前草稿", icon: "copy" as const, onPress: () => void copy() }] : []),
          { label: "回到最新", icon: "chevronDown", onPress: jump },
        ]} /> : null}
      {taking ? <ConversationSheet title="现在接手吗？" dismiss={() => setHandoff(undefined)} actions={[
        { label: watch ? "停止托管，自己接手" : "暂停跟进，自己接手", warning: true, icon: "pause",
          detail: watch ? "爱弥斯将停止巡查。已提交的原话无法撤回。" : "暂停观察，之后可以在跟进详情里恢复。",
          onPress: () => void takeOver() },
        { label: "保持原来的安排", onPress: () => setHandoff(undefined) },
      ]} /> : null}
      <Portal>
        <Dialog visible={!!duplicate} onDismiss={() => setDuplicate(undefined)} style={{ backgroundColor: p.surface }}>
          <Dialog.Title style={{ fontFamily: fonts.cute, color: p.ink }}>再发一次吗？</Dialog.Title>
          <Dialog.Content>
            <Text style={{ color: p.ink, lineHeight: 23 }}>
              这段话我已经提交了，还没确认电脑收到。现在再发，对方可能会收到两次。
            </Text>
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setDuplicate(undefined)}>先等等</Button>
            <Button disabled={!duplicate || busy} onPress={() => duplicate && void submit(false, duplicate)}>
              仍要发送
            </Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
    </OrbitPage>
  );
}
