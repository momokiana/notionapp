import { useCallback, useRef, useState } from "react";
import { Pressable, TextInput, View, type GestureResponderEvent } from "react-native";
import { Text } from "react-native-paper";
import { router, useFocusEffect } from "expo-router";
import { CuteIcon } from "../icons";
import { QuoteComposerBanner } from "../quote-ui";
import { useAssistant } from "../../lib/assistant";
import type { ReplyQuote } from "../../lib/quote";
import { abortVoiceNote, beginVoiceNote, finishVoiceNote, useChatVoice } from "../../lib/chat-voice";
import { holdPosition, showVoiceHold, type VoiceHold } from "../../lib/voice-note";
import { fonts, radius, space } from "../../theme/tokens";
import { usePalette } from "../../theme/theme";

export function Composer({
  text,
  onText,
  quote,
  onClearQuote,
  onSend,
  sending,
  chatVoice,
  inCall,
  pttMode,
  onTogglePtt,
  pttState,
  onToast,
}: {
  text: string;
  onText: (t: string) => void;
  quote: ReplyQuote | null;
  onClearQuote: () => void;
  onSend: () => void;
  sending: boolean;
  chatVoice: boolean;
  inCall: boolean;
  pttMode: boolean;
  onTogglePtt: () => void;
  pttState: "idle" | "recording" | "transcribing";
  onToast: (m: string) => void;
}) {
  const NAME = useAssistant((s) => s.name);
  const p = usePalette();
  const pttLevel = useChatVoice((s) => s.pttLevel);
  const [shortcuts, setShortcuts] = useState(false);
  const [focused, setFocused] = useState(false);
  const empty = !text.trim();
  const showPtt = showVoiceHold(pttMode, chatVoice, inCall);
  const [cancelling, setCancelling] = useState(false);
  const [pressed, setPressed] = useState(false);
  const hold = useRef<VoiceHold | null>(null);
  const cancellingRef = useRef(false);

  const cancelHold = useCallback(() => {
    if (!hold.current) return;
    abortVoiceNote(hold.current);
    hold.current = null;
    setPressed(false);
    cancellingRef.current = false;
    setCancelling(false);
  }, []);

  useFocusEffect(useCallback(() => {
    if (!showPtt) cancelHold();
    return cancelHold;
  }, [cancelHold, showPtt]));

  async function onHoldStart({ nativeEvent: touch }: GestureResponderEvent) {
    if (hold.current || pttState !== "idle" || !showPtt) return;
    const owner = { identifier: touch.identifier, pageY: touch.pageY };
    if (holdPosition(owner, touch) !== "keep") return;
    hold.current = owner;
    setPressed(true);
    const err = await beginVoiceNote(owner);
    if (err) {
      if (hold.current === owner) cancelHold();
      onToast(err);
    }
  }

  function onHoldMove({ nativeEvent }: GestureResponderEvent) {
    if (!hold.current) return;
    const position = holdPosition(hold.current, nativeEvent);
    if (position === "abort") return cancelHold();
    const cancel = position === "cancel";
    if (cancel !== cancellingRef.current) {
      cancellingRef.current = cancel;
      setCancelling(cancel);
    }
  }

  async function onHoldEnd({ nativeEvent }: GestureResponderEvent) {
    const owner = hold.current;
    if (!owner) return;
    if (!showPtt || cancellingRef.current || holdPosition(owner, nativeEvent, true) !== "keep") return cancelHold();
    setPressed(false);
    const err = await finishVoiceNote(owner);
    if (hold.current !== owner) return;
    hold.current = null;
    if (err) onToast(err);
  }

  const bars = Math.max(1, Math.min(5, Math.round(pttLevel * 5)));

  return (
    <View style={{ marginHorizontal: 12, marginBottom: 10, gap: 8 }}>
      {shortcuts ? <View style={{ padding: 8, borderRadius: 22, backgroundColor: p.surface }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {([["/affairs", "记一件事", "bell"], ["/ledger", "记账", "wallet"], ["/messages", "回消息", "chat"]] as const)
            .map(([path, label, icon]) => <Pressable key={path} accessibilityRole="button" onPress={() => { setShortcuts(false); router.push(path); }}
              style={({ pressed }) => ({ minWidth: 76, paddingVertical: 10, flexGrow: 1, gap: 7, alignItems: "center",
                backgroundColor: pressed ? p.surface2 : "transparent", borderRadius: 14 })}>
              <CuteIcon name={icon} size={22} color={p.accentText} />
              <Text style={{ color: p.ink, fontSize: 14 }}>{label}</Text>
            </Pressable>)}
        </View>
      </View> : null}
      {quote ? <QuoteComposerBanner quote={quote} onClear={onClearQuote} inset={false} /> : null}
      {pttState !== "idle" ? (
        <View
          style={{
            alignSelf: "center",
            flexDirection: "row",
            alignItems: "center",
            gap: 8,
            paddingHorizontal: space.md,
            paddingVertical: 6,
            borderRadius: radius.pill,
            backgroundColor: cancelling ? p.errorContainer : p.surface,
            borderWidth: 1,
            borderColor: cancelling ? p.error : p.divider,
          }}
        >
          <CuteIcon name={cancelling ? "close" : "mic"} size={14} color={cancelling ? p.error : p.primary} strokeWidth={2.4} />
          <Text accessibilityLiveRegion="polite" style={{ flexShrink: 1, color: cancelling ? p.error : p.ink, fontSize: 12.5, fontFamily: fonts.bodySemi }}>
            {pttState === "transcribing" ? "正在识别语音…" : cancelling ? "松开手指，取消发送" : "正在听，松开发送 · 上滑取消"}
          </Text>
          {pttState === "recording" && !cancelling ? (
            <View style={{ flexDirection: "row", alignItems: "center", gap: 2 }}>
              {[1, 2, 3, 4, 5].map((i) => (
                <View key={i} style={{ width: 3, height: 6 + i * 2, borderRadius: 2, backgroundColor: i <= bars ? p.primary : p.divider }} />
              ))}
            </View>
          ) : null}
        </View>
      ) : null}

      <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 7 }}>
        <Pressable accessibilityRole="button" accessibilityLabel={shortcuts ? "收起快捷入口" : "打开快捷入口"}
          accessibilityState={{ expanded: shortcuts }} disabled={pttState !== "idle"}
          onPress={() => setShortcuts(v => !v)}
          style={({ pressed }) => ({ width: 44, height: 50, marginBottom: 2, justifyContent: "center", alignItems: "center",
            borderRadius: 22, backgroundColor: shortcuts || pressed ? p.accentContainer : p.surface2 })}>
          <CuteIcon name={shortcuts ? "close" : "plus"} size={22} color={p.accentText} />
        </Pressable>
        <View style={{ flex: 1, flexDirection: "row", alignItems: "flex-end", gap: 4, backgroundColor: p.surface,
          borderRadius: 26, borderColor: focused ? p.accentText : p.divider, borderWidth: 1, paddingLeft: 15, paddingRight: 4,
          paddingVertical: 4, minHeight: 54 }}>
        {showPtt ? (
          <View
            accessible
            accessibilityRole="button"
            accessibilityLabel={`按住给${NAME}发语音消息`}
            accessibilityHint="按住说话，松开发送，上滑后松开取消"
            accessibilityState={{ disabled: pttState === "transcribing", busy: pttState === "transcribing" }}
            onStartShouldSetResponder={(e) => !hold.current && pttState === "idle" && e.nativeEvent.touches.length === 1}
            onResponderGrant={(e) => void onHoldStart(e)}
            onResponderStart={onHoldMove}
            onResponderMove={onHoldMove}
            onResponderRelease={(e) => void onHoldEnd(e)}
            onResponderTerminate={cancelHold}
            onTouchCancel={cancelHold}
            style={{
              flex: 1,
              minHeight: 42,
              borderRadius: radius.card,
              alignItems: "center",
              justifyContent: "center",
              backgroundColor:
                pttState === "transcribing"
                  ? p.surface3
                  : cancelling
                    ? p.errorContainer
                    : pttState === "recording" || pressed
                      ? p.skyContainer
                      : p.surface2,
              borderWidth: 1,
              borderColor: cancelling ? p.error : pttState === "recording" ? p.skyText : p.divider,
            }}
          >
            <Text style={{ color: cancelling ? p.error : p.ink, fontFamily: fonts.bodyBold, fontSize: 15 }}>
              {pttState === "transcribing" ? "正在识别…" : pttState === "recording" ? (cancelling ? "松开取消" : "松开 发送") : "按住 说话"}
            </Text>
          </View>
        ) : (
          <TextInput
            value={text}
            onChangeText={onText}
            placeholder="想跟我说什么？"
            onFocus={() => { setShortcuts(false); setFocused(true); }}
            onBlur={() => setFocused(false)}
            placeholderTextColor={p.faint}
            cursorColor={p.skyText}
            selectionColor={p.skyContainer}
            multiline
            style={{ flex: 1, fontFamily: fonts.body, fontSize: 16, lineHeight: 23, color: p.ink, minHeight: 44, maxHeight: 136, paddingVertical: 10 }}
            accessibilityLabel={`发给${NAME}的消息`}
          />
        )}

        {(showPtt || empty) && chatVoice && !inCall ? (
          <Pressable accessibilityRole="button" accessibilityLabel={pttMode ? "切回键盘输入" : "切换为按住说话"}
            disabled={pttState !== "idle"} onPress={() => { setShortcuts(false); onTogglePtt(); }}
            style={{ width: 44, height: 44, justifyContent: "center", alignItems: "center", borderRadius: 22, backgroundColor: p.accentContainer }}>
            <CuteIcon name={pttMode ? "keyboard" : "mic"} size={21} color={p.accentText} />
          </Pressable>
        ) : <Pressable accessibilityRole="button" accessibilityLabel={sending ? "发送中" : "发送"}
          accessibilityState={{ busy: sending, disabled: empty || sending }} disabled={empty || sending}
          onPress={() => { setShortcuts(false); onSend(); }}
          style={({ pressed }) => ({ width: 44, height: 44, borderRadius: 22, alignItems: "center", justifyContent: "center",
            backgroundColor: empty || sending ? p.surface2 : p.accentText, opacity: pressed ? 0.8 : 1 })}>
            <CuteIcon name="send" size={21} color={empty || sending ? p.muted : p.surface} />
          </Pressable>}
        </View>
      </View>
    </View>
  );
}
