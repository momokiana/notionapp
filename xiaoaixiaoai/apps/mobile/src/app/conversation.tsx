import { useCallback, useEffect, useRef, useState } from "react";
import { Keyboard, KeyboardAvoidingView, ScrollView, View } from "react-native";
import { Button, Dialog, Portal, Text, TextInput } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Stack, router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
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
import { compose, manage, useAssistant } from "../lib/assistant";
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
  const headerHeight = useHeaderHeight();
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", () => setTyping(true));
    const hide = Keyboard.addListener("keyboardDidHide", () => setTyping(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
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
  const selfAction = items.findLast(
    (i) => i.action?.agent === key && i.agentSessionKey === session && i.action?.kind === "send",
  );
  const drafts = useRef<Record<string, { text: string; anchor?: string | null }>>({});
  const [draft, setDraft] = useState("");
  const [anchor, setAnchor] = useState<string | null>();
  const [mode, setMode] = useState<"self" | "compose" | "follow">("self");
  const [note, setNote] = useState("");
  const [schedule, setSchedule] = useState<FollowTime>({ time: "", condition: "pending" });
  const [duplicate, setDuplicate] = useState<string>();
  const [submitting, setSubmitting] = useState<typeof mode | "lookup">();
  const busy = !!submitting;
  const lock = useRef(false);
  const {
    page, events, rows, head, reply, before, hasQuestion, hint, loadingEarlier,
    query: q, scroll, jump, locate, measure, latestOffscreen, trackViewport, setQuestionY, more,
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
  const pendingDraft = selfAction?.action?.state === "pending";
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
  return (
    <OrbitPage>
      <Stack.Screen
        options={{ title: link ? link.project + " · " + link.role : agent ? agentTitle(agent) : "原会话" }}
      />
      {!agent ? (
        <Text style={{ padding: 20 }}>原会话已关闭或切换，无法继续。</Text>
      ) : (
        <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={headerHeight}>
          <View style={{ display: typing ? "none" : "flex", flexDirection: "row", paddingHorizontal: space.md, alignItems: "center", gap: 4 }}>
            <Text numberOfLines={1} ellipsizeMode="middle" style={{ color: p.muted, flex: 1, fontSize: 13 }}>
              {harnessLook(agent.harness, false).label} · {shortPath(agent.cwd) || agent.where || agentTitle(agent)}
            </Text>
            <Button compact onPress={() => router.push({ pathname: "/projects", params: { agent: key, session } })}>
              {link ? "分工" : "关联项目"}
            </Button>
            <Button compact onPress={() => router.push({ pathname: "/agent/[key]", params: { key } })}>
              上下文
            </Button>
          </View>
          {hint ? <Text style={{ color: p.muted, paddingHorizontal: space.md, paddingVertical: 4 }}>{hint}</Text> : null}
          {decision || tracking?.state === "decision" || page?.pendingQuestions?.length ? (
            <View
              style={{
                backgroundColor: p.errorContainer,
                paddingHorizontal: 14,
                minHeight: 42,
                alignItems: "center",
                flexDirection: "row",
                gap: 8,
              }}
            >
              <Text style={{ flex: 1, color: p.error, fontFamily: fonts.bodySemi }} numberOfLines={2}>
                {hasQuestion
                  ? page?.pendingQuestions?.[0]?.questions[0]?.question || "等你决定"
                  : (decision && agent.statusNote) || tracking?.latest || "等你决定"}
              </Text>
              <Button
                compact
                textColor={p.error}
                onPress={() => locate(decisionId)}
              >
                定位问题
              </Button>
            </View>
          ) : null}
          <ScrollView
            ref={scroll}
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
            contentContainerStyle={{ padding: space.md, gap: 12 }}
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
            {rows.map((e) => {
              if (e.kind !== "user_message" && e.kind !== "assistant_message") return null;
              const mine = e.kind === "user_message";
              const author = originalAuthor(agent, e, events, items, affairs, pending, receipt);
              return (
                <View
                  key={e.id}
                  onLayout={(ev) => {
                    const { y, height } = ev.nativeEvent.layout;
                    measure(e.id, y, height);
                  }}
                  style={{
                    alignSelf: mine ? "flex-end" : "flex-start",
                    maxWidth: "94%",
                    backgroundColor: mine ? p.accentContainer : p.surface,
                    padding: 14,
                    borderRadius: 18,
                    borderBottomLeftRadius: mine ? 18 : 5,
                    borderBottomRightRadius: mine ? 5 : 18,
                    borderWidth: event === e.id ? 1.5 : 0,
                    borderColor: p.skyText,
                    gap: 6,
                  }}
                >
                  <Text style={{ color: mine ? p.accentText : p.skyText, fontSize: 12, fontFamily: fonts.bodySemi }}>
                    {author} ·{" "}
                    {new Date(e.ts).toLocaleString("zh-CN", {
                      month: "numeric",
                      day: "numeric",
                      hour: "2-digit",
                      minute: "2-digit",
                      hourCycle: "h23",
                    })}
                  </Text>
                  <Text selectable style={{ color: p.ink, lineHeight: 23, fontSize: 16 }}>
                    {e.text}
                  </Text>
                  {e.partial || e.truncated ? <Text style={{ color: p.error }}>原文不完整</Text> : null}
                </View>
              );
            })}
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
          {latestOffscreen ? (
            <Button compact onPress={jump} style={{ alignSelf: "flex-end", backgroundColor: p.surface, margin: 6 }}>
              回到最新
            </Button>
          ) : null}
          <View
            style={{
              paddingHorizontal: space.md,
              paddingBottom: (typing ? 0 : insets.bottom) + 8,
              paddingTop: 6,
              gap: 5,
              backgroundColor: p.surface,
            }}
          >
            {takenOver ? (
              <Text style={{ color: p.skyText, lineHeight: 21 }}>电脑上已开始新一轮。我暂停了跟进。</Text>
            ) : null}
            {pendingDraft ? (
              <Button compact onPress={() => router.navigate("/")}>
                有一份草稿等你核对
              </Button>
            ) : null}
            {submitting === "self" || submitting === "lookup" ? (
              <Text accessibilityLiveRegion="polite" style={{ color: p.muted }}>
                {submitting === "self" ? "正在发送，等原会话回执…" : "正在核对原请求，不会重发…"}
              </Text>
            ) : receipt ? (
              <DeliveryEvidence delivery={receipt} />
            ) : null}
            {uncertain && !busy ? (
              <Button compact disabled={busy} onPress={() => void submit(true)}>
                核对原请求 · 不重发
              </Button>
            ) : null}
            <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
              {(["self", "compose", "follow"] as const).map((id, i) => (
                <Button
                  key={id}
                  compact
                  mode={mode === id ? "contained-tonal" : "text"}
                  onPress={() => {
                    if (id === "follow" && tracking)
                      return router.navigate({ pathname: "/affairs", params: { affair: tracking.id } });
                    if (id === mode || busy) return;
                    drafts.current[mode] = { text: draft, anchor };
                    setMode(id);
                    setDraft(drafts.current[id]?.text ?? "");
                    setAnchor(drafts.current[id]?.anchor);
                    setNote("");
                  }}
                >
                  {["自己回复", "请她拟稿", tracking ? "查看跟进" : "交给她跟进"][i]}
                </Button>
              ))}
            </View>
            {!busy &&
            (note ||
              stale ||
              (!canSend && !uncertain && mode === "self" && !!page && !page.pendingQuestions?.length &&
                (!takenOver || !!page.readOnlyReason))) ? (
              <Text style={{ color: p.muted }}>
                {stale
                  ? "原话已更新，请先核对再使用这份草稿。"
                  : note || page?.readOnlyReason || "当前可复制草稿，请在电脑原窗口接手。"}
              </Text>
            ) : null}
            {mode === "follow" && !tracking ? (
              <FollowTimePicker disabled={busy} value={schedule} onChange={value => {
                setSchedule(value);
                if (value.time && anchor === undefined) setAnchor(head);
                if (!value.time && !draft) setAnchor(undefined);
              }} />
            ) : null}
            <TextInput
              dense
              multiline
              editable={!busy}
              mode="outlined"
              value={draft}
              maxLength={mode === "compose" ? 2000 : 4000}
              style={{ maxHeight: 130 }}
              placeholderTextColor={p.faint}
              placeholder={
                mode === "compose" ? "告诉她怎么回复" : mode === "follow" ? "等什么结果？默认仅观察" : "写下回复"
              }
              onChangeText={(v) => {
                setDraft(v);
                setAnchor(v || (mode === "follow" && schedule.time) ? (anchor === undefined ? head : anchor) : undefined);
              }}
            />
            <View style={{ flexDirection: "row", justifyContent: "flex-end" }}>
              {stale && !busy ? (
                <Button
                  compact
                  disabled={busy || !page || !online}
                  onPress={() => {
                    setAnchor(head);
                    setNote("已按最新原话重新核对。");
                  }}
                >
                  已核对新消息
                </Button>
              ) : null}
              <Button
                compact
                disabled={!draft}
                onPress={() => void Clipboard.setStringAsync(draft, { android: { isSensitive: true } }).then(() => setNote("已复制"))}
              >
                复制
              </Button>
              {mode !== "self" || canSend ? (
                <Button
                  compact
                  loading={busy}
                  disabled={
                    !ready ||
                    busy ||
                    stale ||
                    !page ||
                    q.isError ||
                    !online ||
                    (mode !== "follow" && !draft.trim()) ||
                    (mode === "self" && !!uncertain) ||
                    (mode === "follow" && (!head || !!tracking)) ||
                    (mode === "compose" && (!reply || !!reply.truncated))
                  }
                  onPress={() => void submit()}
                >
                  {mode === "compose" ? "生成草稿" : mode === "follow" ? "开始观察" : "发送原文"}
                </Button>
              ) : null}
            </View>
          </View>
        </KeyboardAvoidingView>
      )}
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
