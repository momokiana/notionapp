import { router } from "expo-router";
import { useCallback, useEffect, useMemo, useState } from "react";
import { Pressable, ScrollView, TextInput as RNTextInput, View } from "react-native";
import { Button, Snackbar, Text } from "react-native-paper";
import * as Haptics from "expo-haptics";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { RUNTIME_SESSION_TEXT_LIMIT, type Agent, type TerminalStreamParams } from "@xiaoaixiaoai/protocol";
import { call, subscribe } from "../lib/relay";
import { checkedPage } from "../lib/chat-history";
import { onQueueEvent, sendOut, type QueueEvent } from "../lib/outbox";
import { useLive, usePending, useSettings } from "../lib/store";
import { normalizeTermKeyLayout, visibleTermKeys } from "../lib/termkeys";
import { formatQuotedMessage, type ReplyQuote } from "../lib/quote";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, statusColors } from "../theme/tokens";
import { QuoteComposerBanner } from "./quote-ui";
import { RuntimeQuestionPrompt } from "./RuntimeQuestionPrompt";
import { TermKeyboard } from "./TermKeyboard";
import { IconTile, SendPill } from "./ui";
import { KeyLayoutDialog, useDirectTyping } from "./agent/TerminalInput";
import { DraftPictures, useDraftPictures } from "./agent/DraftPictures";
import { WaitingCard } from "./agent/WaitingCard";

/**
 * `chat`: a message box (keys behind a toggle). `terminal`: the key bar only, so the screen gets the room;
 * the keyboard button types straight into the terminal (older hosts: a one-line box).
 */
export function Composer({
  agent,
  bottomInset,
  mode,
  onOpenTerminal,
  quote,
  onClearQuote,
}: {
  agent: Agent;
  bottomInset: number;
  mode: "chat" | "terminal";
  onOpenTerminal?: () => void;
  quote?: ReplyQuote | null;
  onClearQuote?: () => void;
}) {
  const p = usePalette();
  const qc = useQueryClient();
  const [text, setText] = useState("");
  const [extra, setExtra] = useState(false);
  const [toast, setToast] = useState<string | null>(null);
  const { pictures, picking, attach, remove } = useDraftPictures(setToast);
  /** The host cannot take direct typing: fall back to the one-line box. */
  const [boxOnly, setBoxOnly] = useState(false);
  /** The phone's own key panel is open (terminal only). */
  const [pad, setPad] = useState(false);
  const termInput = useSettings((x) => x.termInput);
  const setSettings = useSettings((x) => x.set);
  const direct = useDirectTyping(agent, (message, unsupported) => {
    if (unsupported) {
      setBoxOnly(true);
      setExtra(true);
      setPad(false);
      setToast("这台电脑的 hostd 还不支持直接打字，先用输入框发送");
    } else setToast(message);
  });
  // Switching between chat and terminal folds the extras and puts the keyboard away.
  const [shownMode, setShownMode] = useState(mode);
  if (shownMode !== mode) {
    setShownMode(mode);
    setExtra(false);
    setPad(false);
  }
  const stopDirect = direct.stop;
  useEffect(() => stopDirect, [mode, stopDirect]);
  const isRuntime = agent.source === "runtime";
  const online = useLive((s) => s.devices[agent.deviceId]?.online ?? false);
  const account = useSettings(s => JSON.stringify([s.server, s.deviceId]));
  const sessionQuery = useQuery({
    queryKey: ["session.events", agent.key, null, account, agent.sessionKey],
    queryFn: async () => checkedPage(agent.sessionKey, await call(agent.deviceId, "session.events", { agent: agent.key, limit: 60 })),
    enabled: isRuntime && online,
    staleTime: 2000,
  });
  const effectiveCanSend = isRuntime ? (sessionQuery.data?.canSend ?? agent.canSend) !== false : true;
  const effectiveReadOnlyReason = isRuntime ? (sessionQuery.data?.readOnlyReason ?? agent.readOnlyReason) : undefined;
  const pendingQuestions = isRuntime ? (sessionQuery.data?.pendingQuestions ?? []) : [];
  const showKeys = !isRuntime && (mode === "terminal" || extra);
  const showInput = !isRuntime && agent.status !== "blocked" && (mode === "chat" || (extra && boxOnly));
  /** A key press or "让它继续" on its way (messages go out on their own, see lib/outbox). */
  const [sending, setSending] = useState(false);
  /** This phone's messages that wait in the agent's input box: their bubbles say "排队中" already. */
  const mineWaiting = usePending((s) => (s.byAgent[agent.key] ?? []).filter((x) => x.state === "queued" && x.waiting && !x.echo).length);
  const textScale = useSettings((x) => x.textScale);
  const [tuning, setTuning] = useState(false);
  const termKeys = useSettings((x) => x.termKeys);
  const keys = useMemo(() => visibleTermKeys(normalizeTermKeyLayout(termKeys)), [termKeys]);
  const coral = statusColors("blocked", p.dark).fg;

  useEffect(() => {
    if (!online || mode === "terminal" || isRuntime) return;
    // The computer's send queue moves the marks on the bubbles of messages sent from here.
    const onEvent = (event: QueueEvent & { kind: string }) => {
      if (event?.kind === "queue" && event.queueId) onQueueEvent(agent.key, event);
    };
    // The open terminal reports queue updates directly to the outbox.
    // No screen needed. Computers before `screen: false` still send one; `history: 1` keeps it small
    // (they read a 0 as the default 120).
    const params: TerminalStreamParams = { agent: agent.key, screen: false, history: 1 };
    return subscribe(agent.deviceId, "terminal", params, onEvent);
  }, [agent.deviceId, agent.key, online, mode, isRuntime]);

  function refreshSoon() {
    setTimeout(() => {
      qc.invalidateQueries({ queryKey: ["terminal.read", agent.key] });
      qc.invalidateQueries({ queryKey: ["session.events", agent.key] });
    }, 1000);
  }

  function send() {
    const t = text.trim();
    const pics = mode === "chat" ? pictures : [];
    if (!t && !pics.length) return;
    const activeQuote = mode === "chat" ? quote : null;
    const payload = activeQuote ? formatQuotedMessage(activeQuote, t) : t;
    // The message shows in the conversation at once, with its own state; the box is free for the next one.
    setText("");
    if (activeQuote) onClearQuote?.();
    if (pics.length) remove(pics);
    Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light).catch(() => undefined);
    void sendOut(agent, payload, pics).then((r) => {
      if (r.ok) refreshSoon();
      // Beside the terminal there is no bubble to show the failure on.
      else if (mode === "terminal") setToast(r.message);
    });
  }

  async function press(key: string, haptic: "select" | "heavy" = "select") {
    if (haptic === "heavy") Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
    else Haptics.selectionAsync().catch(() => undefined);
    setSending(true);
    try {
      await call(agent.deviceId, "terminal.keys", { agent: agent.key, keys: [key] });
      refreshSoon();
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  /** After an error (a dropped connection, a model that failed): ask it to carry on. */
  async function retry() {
    Haptics.selectionAsync().catch(() => undefined);
    setSending(true);
    const r = await sendOut(agent, "继续");
    setSending(false);
    if (r.ok) refreshSoon();
    else if (mode === "terminal") setToast(r.message);
  }

  async function interrupt() {
    if (!online || sending) return;
    Haptics.notificationAsync(Haptics.NotificationFeedbackType.Warning).catch(() => undefined);
    setSending(true);
    try {
      const r = await call(agent.deviceId, "terminal.interrupt", { agent: agent.key });
      if (r.report) setToast(r.report);
      refreshSoon();
    } catch (e) {
      setToast((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  const keyStyle = { borderRadius: radius.pill, minHeight: 40, minWidth: 48, paddingHorizontal: 14, alignItems: "center" as const, justifyContent: "center" as const };
  const padOpen = mode === "terminal" && pad && online && !boxOnly;
  const closePad = useCallback(() => setPad(false), []);
  /** Keyboard button: closes whichever keyboard is up, else opens the one used last. */
  function toggleKeyboard() {
    if (boxOnly) return setExtra((v) => !v);
    if (padOpen || direct.on) {
      setPad(false);
      direct.stop();
    } else if (termInput === "system") direct.start();
    else setPad(true);
  }
  function switchToSystem() {
    setPad(false);
    setSettings({ termInput: "system" });
    direct.start();
  }
  function switchToPad() {
    direct.stop();
    setSettings({ termInput: "pad" });
    setPad(true);
  }

  return (
    <View style={{ paddingBottom: bottomInset + space.sm, paddingTop: space.xs }}>
      {mode === "terminal" && !boxOnly ? direct.input : null}
      {mode === "terminal" && direct.on ? (
        <View accessibilityLiveRegion="polite" style={{ marginHorizontal: space.lg, marginBottom: space.xs, paddingLeft: space.md, paddingRight: 4, minHeight: 32, borderRadius: radius.pill, backgroundColor: p.accentContainer, flexDirection: "row", alignItems: "center", gap: 6 }}>
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p.primary }} />
          <Text style={{ color: p.accentText, fontSize: 12.5, flex: 1 }} numberOfLines={1}>
            直接输入中，打的字会马上出现在终端里
          </Text>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="换回小键盘，占的地方更少"
            onPress={switchToPad}
            style={({ pressed }) => ({ height: 26, paddingHorizontal: 10, borderRadius: radius.pill, justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface })}
          >
            <Text style={{ fontFamily: fonts.bodySemi, fontSize: 12, color: p.accentText }}>小键盘</Text>
          </Pressable>
        </View>
      ) : null}
      {!isRuntime && agent.status === "blocked" && online ? <WaitingCard agent={agent} busy={sending} onKey={(k) => press(k)} onRetry={retry} compact={mode === "terminal"} onOpenTerminal={onOpenTerminal} /> : null}
      {isRuntime && agent.sessionKey && !pendingQuestions.length ? (
        <Pressable accessibilityRole="button" style={{ padding: space.md }} onPress={() => router.push({pathname:"/conversation",params:{agent:agent.key,session:agent.sessionKey!}})}>
          <Text style={{color:p.accentText,textAlign:"center"}}>{agent.originalWindow ? "到原会话回复" : "看原话 · 拟稿与复制"}</Text>
        </Pressable>
      ) : null}
      {isRuntime && pendingQuestions.length > 0 && online ? (
        <RuntimeQuestionPrompt
          agent={agent}
          pendingQuestions={pendingQuestions}
          canSend={effectiveCanSend}
          online={online}
          onAnswered={refreshSoon}
          onToast={(msg) => setToast(msg)}
        />
      ) : null}
      {showKeys ? (
      <View style={{ flexDirection: "row", alignItems: "center" }}>
      <ScrollView horizontal style={{ flex: 1 }} showsHorizontalScrollIndicator={false} contentContainerStyle={{ gap: space.sm, paddingLeft: space.lg, paddingRight: space.xs, paddingVertical: space.xs }} keyboardShouldPersistTaps="always">
        {mode === "terminal" ? (
          <IconTile
            icon={(boxOnly ? extra : direct.on || padOpen) ? "keyboardDown" : "keyboard"}
            size={40}
            disabled={!online}
            active={boxOnly ? extra : direct.on || padOpen}
            onPress={toggleKeyboard}
            a11y={boxOnly ? (extra ? "收起输入框" : "打字输入到终端") : direct.on || padOpen ? "收起键盘" : "直接在终端里打字"}
          />
        ) : null}
        <IconTile icon="tune" size={40} tone="plain" onPress={() => setTuning(true)} a11y="调整按键" />
        {keys.map((k) => (
          <Pressable
            key={k.key}
            disabled={!online}
            onPress={() => press(k.key)}
            accessibilityRole="button"
            accessibilityLabel={k.a11y}
            style={({ pressed }) => [keyStyle, { backgroundColor: pressed ? p.accentContainer : p.surface, borderWidth: 1, borderColor: p.dark ? p.surface3 : "#F6DDE8", opacity: online ? 1 : 0.5, transform: [{ scale: pressed ? 0.94 : 1 }] }]}
          >
            <Text style={{ fontFamily: k.mono ? fonts.mono : fonts.bodySemi, fontSize: 13.5, color: p.ink }}>{k.label}</Text>
          </Pressable>
        ))}

      </ScrollView>
        <View style={{ paddingRight: space.lg, paddingLeft: space.xs }}>
        <Pressable
            disabled={!online}
            delayLongPress={500}
            onLongPress={() => press("ctrl+c", "heavy")}
            onPress={() => setToast("长按 0.5 秒发送 Ctrl+C，会打断它正在做的事")}
            accessibilityRole="button"
            accessibilityLabel="Ctrl+C，长按发送中断"
            style={({ pressed }) => [keyStyle, { borderWidth: 1.5, borderColor: coral, backgroundColor: pressed ? statusColors("blocked", p.dark).bg : p.surface, opacity: online ? 1 : 0.5 }]}
          >
            <Text style={{ fontFamily: fonts.monoBold, fontSize: 13, color: coral }}>Ctrl+C</Text>
          </Pressable>
        </View>
      </View>
      ) : null}
      {agent.queued && !(mode === "chat" && mineWaiting >= agent.queued) ? (
        <View
          accessibilityLiveRegion="polite"
          accessibilityLabel={`排队中，${agent.queued} 条消息在它的输入框里，这一轮完了才会处理`}
          style={{ marginHorizontal: space.lg, marginTop: space.xs, paddingHorizontal: space.md, minHeight: 30, borderRadius: radius.pill, backgroundColor: p.accentContainer, flexDirection: "row", alignItems: "center", gap: 6 }}
        >
          <View style={{ width: 7, height: 7, borderRadius: 4, backgroundColor: p.primary }} />
          <Text style={{ color: p.accentText, fontSize: 12.5, flex: 1 }} numberOfLines={1}>
            {`排队中 · ${agent.queued} 条在它输入框里，这一轮完了才会处理${agent.queuedText ? `：${agent.queuedText}` : ""}`}
          </Text>
        </View>
      ) : null}
      {padOpen ? (
        <TermKeyboard onSend={direct.push} onSystem={switchToSystem} onClose={closePad} />
      ) : null}
      {mode === "chat" && pictures.length ? <DraftPictures pictures={pictures} remove={remove} /> : null}
      {showInput && mode === "chat" && quote && onClearQuote ? <QuoteComposerBanner quote={quote} onClear={onClearQuote} /> : null}
      {showInput ? (
      <View
        style={{
          // Chat: the words get the full width and a toolbar sits under them. Terminal box: one row.
          flexDirection: mode === "chat" ? "column" : "row",
          gap: mode === "chat" ? 2 : space.sm,
          marginHorizontal: space.lg,
          marginTop: space.xs,
          backgroundColor: p.surface,
          borderRadius: radius.xl,
          // The send button stays at the bottom while a long line grows upward.
          alignItems: mode === "chat" ? "stretch" : "flex-end",
          paddingLeft: mode === "chat" ? 6 : space.lg,
          paddingRight: 6,
          paddingTop: mode === "chat" ? 2 : 6,
          paddingBottom: 6,
          borderWidth: 1,
          borderColor: p.dark ? p.surface3 : "#FBE3EC",
          shadowColor: p.shadow,
          shadowOpacity: p.dark ? 0 : 0.12,
          shadowRadius: 12,
          shadowOffset: { width: 0, height: 4 },
          elevation: p.dark ? 0 : 2,
        }}
      >
        <RNTextInput
          value={text}
          onChangeText={setText}
          placeholder={!online ? "这台电脑离线了" : mode === "chat" ? "回它一句…" : "输入到终端，发送时带回车"}
          placeholderTextColor={p.faint}
          editable={online}
          maxLength={isRuntime ? RUNTIME_SESSION_TEXT_LIMIT : undefined}
          multiline={mode === "chat"}
          autoFocus={mode === "terminal"}
          autoCapitalize={mode === "terminal" ? "none" : undefined}
          autoCorrect={mode === "chat"}
          onSubmitEditing={mode === "terminal" ? send : undefined}
          style={
            mode === "chat"
              ? // Grows to about six lines, then scrolls.
                { fontFamily: fonts.body, fontSize: 15.5 * textScale, color: p.ink, minHeight: 44, maxHeight: Math.round(15.5 * textScale * 1.4 * 6) + 18, paddingHorizontal: 10, paddingTop: 10, paddingBottom: 8 }
              : { flex: 1, fontFamily: fonts.mono, fontSize: 14, color: p.ink, maxHeight: 120, paddingVertical: 9 }
          }
          accessibilityLabel="发送给 agent 的内容"
        />
        {mode === "chat" ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
            {!isRuntime ? (
              <>
                <IconTile
                  icon={extra ? "keyboardDown" : "keyboard"}
                  size={42}
                  active={extra}
                  onPress={() => setExtra((v) => !v)}
                  a11y={extra ? "收起快捷按键" : "显示回车、Esc、方向键等快捷按键"}
                />
                <IconTile icon="image" size={42} disabled={!online || picking} onPress={attach} a11y="添加图片，和消息一起发给它" />
              </>
            ) : null}
            <View style={{ flex: 1 }} />
            {agent.status === "working" ? (
              <Button mode="outlined" compact disabled={!online || sending} loading={sending} onPress={interrupt} style={{ borderRadius: radius.pill, borderColor: p.error }} textColor={p.error}>
                停止
              </Button>
            ) : null}
            <SendPill disabled={(!text.trim() && !pictures.length) || !online} onPress={send} />
          </View>
        ) : (
          <SendPill disabled={!text.trim() || !online} onPress={send} />
        )}
      </View>
      ) : null}
      {isRuntime && !effectiveCanSend ? (
        <View
          style={{
            marginHorizontal: space.lg,
            marginTop: space.xs,
            paddingHorizontal: space.md,
            paddingVertical: 10,
            borderRadius: radius.pill,
            backgroundColor: p.surface2,
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "center",
            gap: 8,
          }}
        >
          <MaterialCommunityIcons name="eye-outline" size={16} color={p.muted} />
          <Text style={{ flex: 1, color: p.muted, fontSize: 12.5 }}>{effectiveReadOnlyReason ?? "当前会话仅支持查看消息记录"}</Text>
          {agent.status === "working" ? (
            <Button mode="outlined" compact disabled={!online || sending} loading={sending} onPress={interrupt} style={{ borderRadius: radius.pill, borderColor: p.error }} textColor={p.error}>
              停止
            </Button>
          ) : null}
        </View>
      ) : null}
      <KeyLayoutDialog visible={tuning} onDismiss={() => setTuning(false)} />
      <Snackbar visible={!!toast} onDismiss={() => setToast(null)} duration={2500} wrapperStyle={{ bottom: 140 }}>
        {toast ?? ""}
      </Snackbar>
    </View>
  );
}
