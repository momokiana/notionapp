import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { useState } from "react";
import { Modal, Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { Portrait } from "../Mascot";
import { Button, Dialog, Portal, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router } from "expo-router";
import { CuteIcon } from "../icons";
import { IconTile } from "../ui";
import { SnowSignal } from "./SnowSignal";
import { Shoreline } from "./OrbitPage";
import { WorkStrip } from "./WorkStrip";
import { useLive, useSettings } from "../../lib/store";
import { clearAssistant, setAssistantReplyMode, useAssistant } from "../../lib/assistant";
import { stopAssistantSpeech } from "../../lib/chat-voice";
import { isMockServer } from "../../lib/mock";
import { hasPortraitRoom, presence } from "../../lib/companion";
import { useKeyboardVisible } from "../../lib/useKeyboardVisible";
import { usePalette } from "../../theme/theme";
import { fonts, radius } from "../../theme/tokens";

export function ChatHeader({ latest, speaking, pttState, quiet, inCall, onError, onCall, watching, readingHeight }: {
  readingHeight: number;
  latest?: AssistantItem;
  onCall?: () => void;
  watching: number;
  speaking: boolean; pttState: "idle" | "recording" | "transcribing";
  quiet: boolean; inCall: boolean; onError: (message: string) => void;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const [menu, setMenu] = useState(false);
  const [near, setNear] = useState(false);
  const [confirmClear, setConfirmClear] = useState(false);
  const NAME = useAssistant(s => s.name);
  const replyMode = useAssistant(s => s.replyMode);
  const link = useLive(s => s.link);
  const demo = isMockServer(useSettings(s => s.server));
  const chatVoiceCapable = useAssistant(s => s.chatVoice) || demo;
  const status = presence({
    online: link === "online" || demo,
    loaded: useAssistant(s => s.loaded),
    ready: useAssistant(s => s.ready),
    demo, inCall, speaking, quiet,
    recording: pttState === "recording",
    thinking: useAssistant(s => s.busy) || pttState === "transcribing",
    latest,
    follows: useAssistant(s => s.affairs),
  });
  const { width, fontScale, height } = useWindowDimensions();
  const compact = width / fontScale < 355;
  const keyboard = useKeyboardVisible();
  const portrait = Math.min(168, height * .2);
  const canExpand = !!latest && !inCall && hasPortraitRoom(readingHeight, fontScale, portrait, near, keyboard);
  const expanded = near && canExpand;
  // Keep it folded after the keyboard closes, until the owner opens it again.
  if (near && !canExpand) setNear(false);
  const phase = status.phase === "speaking" || status.phase === "thinking" || status.phase === "listening" ? status.phase : "idle";
  async function toggleReplyMode() {
    const next = replyMode === "voice" ? "text" : "voice";
    if (next === "text") stopAssistantSpeech();
    try {
      await setAssistantReplyMode(next);
    } catch (e) {
      onError((e as Error).message);
    }
  }

  return (
    <>
      <View style={{ paddingTop: insets.top + 6, paddingHorizontal: 12, paddingBottom: 6, flexDirection: "row", alignItems: "center", gap: 7 }}>
        <Pressable accessibilityRole="button" accessibilityLabel="打开侧边栏" onPress={() => setMenu(true)}
          style={{ width: 44, height: 48, alignItems: "center", justifyContent: "center" }}>
          <CuteIcon name="menu" size={22} color={p.ink} />
        </Pressable>
        <Pressable disabled={!!latest && !canExpand} onPress={() => canExpand ? setNear(v => !v) : setMenu(true)}
          accessibilityRole={latest && !canExpand ? "header" : "button"} accessibilityState={canExpand ? { expanded } : undefined}
          accessibilityLabel={expanded ? "收起陪伴画面" : canExpand ? "展开陪伴画面" : latest ? NAME + "，" + status.line : "我的偏好"}
          style={({ pressed }) => ({ flex: 1, minHeight: 50, flexDirection: "row", gap: 10, alignItems: "center", opacity: pressed ? 0.7 : 1 })}>
          {latest && !expanded ? <Portrait framing="avatar" phase={phase} size={compact ? 36 : 46} /> : null}
          <View style={{ flex: 1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.cute, fontSize: 24, color: p.ink }}>{NAME}</Text>
              {canExpand ? <CuteIcon name={expanded ? "close" : "chevronDown"} size={14} color={p.muted} /> : null}
            </View>
            {!expanded && !(keyboard && compact) ? <Text numberOfLines={2} style={{ fontSize: 12.5, color: p.muted }}>{status.line}</Text> : null}
          </View>
        </Pressable>
        {chatVoiceCapable && !compact ? (
          <Pressable accessibilityRole="button" onPress={() => void toggleReplyMode()}
            accessibilityLabel={replyMode === "voice" ? "切换为纯文字回复" : "切换为语音加文字双轨回复"}
            style={{ width: 44, height: 46, justifyContent: "center", alignItems: "center" }}>
            <CuteIcon name={replyMode === "voice" ? "volume" : "volumeOff"} color={p.ink} size={21} />
          </Pressable>
        ) : null}
        {onCall ? <IconTile icon="phoneCall" tone="primary" size={46} onPress={onCall} a11y={`和${NAME}实时语音通话`} /> : null}
      </View>
      {expanded ? <View style={{ flexDirection: "row", paddingHorizontal: 20, gap: 18, alignItems: "center", paddingBottom: 10 }}>
        <Portrait framing="halfBody" size={portrait} phase={phase} />
        <View style={{ flex: 1, gap: 8 }}>
          <SnowSignal phase={status.phase} size={36} />
          <Text accessibilityLiveRegion="polite" style={{ color: p.ink, fontSize: 19, fontFamily: fonts.cute }}>{status.line}</Text>
          {watching ? <Pressable accessibilityRole="button" style={{ minHeight: 44, justifyContent: "center" }}
            onPress={() => router.navigate("/activity")}>
            <Text style={{ color: p.accentText, fontSize: 14 }}>{watching} 件托管 · {quiet ? "巡查暂停" : "看看进展"}</Text>
          </Pressable> : null}
        </View>
      </View> : null}
      <Shoreline />
      <WorkStrip onError={onError} />
      <Portal>
        <Dialog
          visible={confirmClear}
          onDismiss={() => setConfirmClear(false)}
          style={{ borderRadius: radius.xl, backgroundColor: p.surface }}
        >
          <Dialog.Title style={{ fontFamily: fonts.cute, color: p.ink }}>开始新对话？</Dialog.Title>
          <Dialog.Content>
            <Text style={{ color: p.muted, lineHeight: 22 }}>将清空聊天记录和未办完的委托，待确认的草稿也会失效。已保存的事务仍然保留，已提交的消息无法撤回。</Text>
          </Dialog.Content>
          <Dialog.Actions>
            <Button onPress={() => setConfirmClear(false)} textColor={p.ink}>
              取消
            </Button>
            <Button
              textColor={p.accentText}
              onPress={async () => {
                setConfirmClear(false);
                try {
                  await clearAssistant();
                } catch (e) {
                  onError((e as Error).message);
                }
              }}
            >
              清空
            </Button>
          </Dialog.Actions>
        </Dialog>
      </Portal>
      <Modal transparent visible={menu} onRequestClose={() => setMenu(false)} animationType="fade" statusBarTranslucent>
        <View style={{ flex: 1, flexDirection: "row", backgroundColor: "rgba(24,20,48,0.38)" }}>
          <ScrollView accessibilityViewIsModal style={{ width: Math.min(340, width * 0.84), flexGrow: 0, backgroundColor: p.page }}
            contentContainerStyle={{ paddingTop: insets.top + 24, paddingHorizontal: 20, paddingBottom: insets.bottom + 24 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 12, marginBottom: 16 }}>
              <SnowSignal phase={status.phase} size={64} />
              <View style={{ flex: 1 }}>
                <Text style={{ color: p.ink, fontFamily: fonts.cute, fontSize: 26 }}>{NAME}</Text>
                <Text style={{ color: p.muted }}>{status.line}</Text>
              </View>
              <IconTile icon="close" tone="plain" size={44} a11y="收起侧边栏" onPress={() => setMenu(false)} />
            </View>
            <Shoreline />
            <View style={{ marginTop: 18, gap: 8 }}>
              {([["/messages", "原会话", "chat", "看进展、回消息，或亲自接手"],
                 ["/affairs", "今天的安排", "bell", "提醒、待办和跟进"]] as const).map(([path, title, icon, detail]) => (
                <Pressable key={path} accessibilityRole="button" onPress={() => { setMenu(false); router.push(path); }}
                  style={({ pressed }) => ({ backgroundColor: pressed ? p.surface2 : p.surface, borderRadius: 18, padding: 15,
                    flexDirection: "row", alignItems: "center", gap: 12 })}>
                  <CuteIcon name={icon} color={p.accentText} size={22} />
                  <View style={{ flex: 1, gap: 4 }}>
                    <Text style={{ fontSize: 17, fontWeight: "600", color: p.ink }}>{title}</Text>
                    <Text style={{ fontSize: 13, lineHeight: 20, color: p.muted }}>{detail}</Text>
                  </View>
                </Pressable>
              ))}
            </View>
            <View style={{ paddingVertical: 12 }}>
              {([["/ledger", "账本", "wallet"], ["/persona", "记忆与性格", "review"],
                ["/projects", "项目分工", "grid"], ["/devices", "我的设备", "laptop"], ["/settings", "设置", "gear"]] as const)
                .map(([path, title, icon]) => (
                  <Pressable key={path} accessibilityRole="button" onPress={() => { setMenu(false); router.push(path); }}
                    style={({ pressed }) => ({ minHeight: 52, alignItems: "center", flexDirection: "row", gap: 15,
                      borderRadius: 14, paddingHorizontal: 10, backgroundColor: pressed ? p.surface2 : "transparent" })}>
                    <CuteIcon name={icon} color={p.muted} size={20} />
                    <Text style={{ color: p.ink, fontSize: 16 }}>{title}</Text>
                  </Pressable>
                ))}
            </View>
            {compact && chatVoiceCapable ? <Button mode="contained-tonal" onPress={() => void toggleReplyMode()}>
              {replyMode === "voice" ? "切换为文字回复" : "也读给我听"}</Button> : null}
            <Button textColor={p.muted} style={{ marginTop: 12 }} onPress={() => { setMenu(false); setConfirmClear(true); }}>清空聊天，重新开始</Button>
          </ScrollView>
          <Pressable style={{ flex: 1 }} accessibilityRole="button" accessibilityLabel="关闭" onPress={() => setMenu(false)} />
        </View>
      </Modal>

    </>
  );
}
