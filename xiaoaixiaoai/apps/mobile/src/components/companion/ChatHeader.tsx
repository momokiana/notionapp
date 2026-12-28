import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { useContext, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Button, Dialog, Portal, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router } from "expo-router";
import { CuteIcon } from "../icons";
import { IconTile } from "../ui";
import { SnowSignal } from "./SnowSignal";
import { Shoreline } from "./OrbitPage";
import { WorkStrip } from "./WorkStrip";
import { Decisions } from "../../lib/attention";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { clearAssistant, setAssistantReplyMode, useAssistant } from "../../lib/assistant";
import { stopAssistantSpeech } from "../../lib/chat-voice";
import { isMockServer } from "../../lib/mock";
import { presence } from "../../lib/companion";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

export function ChatHeader({ latest, speaking, pttState, quiet, inCall, onError }: {
  latest?: AssistantItem;
  speaking: boolean; pttState: "idle" | "recording" | "transcribing";
  quiet: boolean; inCall: boolean; onError: (message: string) => void;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const [menu, setMenu] = useState(false);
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
  const hints = useContext(Decisions);
  const decisions = allAgents(useLive(s => s.agents)).filter(a => hints.has(a.key));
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
      <View style={{ paddingTop: insets.top + 8, paddingHorizontal: space.lg, paddingBottom: 4, flexDirection: "row", alignItems: "center", gap: 4 }}>
        <Pressable onPress={() => setMenu(true)} accessibilityRole="button" accessibilityLabel={`${NAME}的记忆、设备与设置`}
          style={({ pressed }) => ({ flex: 1, flexDirection: "row", gap: 10, alignItems: "center", opacity: pressed ? 0.7 : 1 })}>
          {latest ? <SnowSignal phase={status.phase} size={46} /> : null}
          <View style={{ flex: 1 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
              <Text numberOfLines={1} style={{ flexShrink: 1, fontFamily: fonts.cute, fontSize: latest ? 24 : 30, color: p.ink }}>{NAME}</Text>
              <CuteIcon name="chevronDown" size={14} color={p.muted} />
            </View>
            <Text numberOfLines={1} style={{ fontSize: 13, color: p.muted }}>{status.line}</Text>
          </View>
        </Pressable>
        {chatVoiceCapable ? (
          <IconTile icon={replyMode === "voice" ? "volume" : "volumeOff"} active={replyMode === "voice"}
            tone="plain" size={40} onPress={() => void toggleReplyMode()}
            a11y={replyMode === "voice" ? "切换为纯文字回复" : "切换为语音加文字双轨回复"} />
        ) : null}
        <IconTile icon="newChat" tone="plain" size={40} onPress={() => setConfirmClear(true)} a11y="开始新对话" />
      </View>
      <Shoreline />
      <WorkStrip onError={onError} />
      {!quiet && decisions[0] ? (
        <Pressable
          accessibilityRole="button"
          onPress={() => {
            const a = decisions[0]!;
            const event = hints.get(a.key)?.event;
            router.push(
              decisions.length === 1 && a.sessionKey
                ? { pathname: "/conversation", params: { agent: a.key, session: a.sessionKey, event: event ?? "" } }
                : "/messages",
            );
          }}
          style={({ pressed }) => ({
            alignItems: "center",
            gap: 9,
            flexDirection: "row",
            marginHorizontal: 16,
            paddingVertical: 6,
            paddingHorizontal: 14,
            minHeight: 44,
            borderRadius: 16,
            backgroundColor: pressed ? p.accentContainer : "transparent",
          })}
        >
          <CuteIcon name="alert" size={17} color={p.accentText} />
          <Text style={{ flex: 1, color: p.ink, fontSize: 14 }}>
            有 {decisions.length} 件事等你决定
          </Text>
          <Text style={{ color: p.accentText, fontSize: 13 }}>看原话</Text>
          <CuteIcon name="chevronRight" size={14} color={p.accentText} />
        </Pressable>
      ) : null}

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
      <Portal>
        <Dialog visible={menu} onDismiss={() => setMenu(false)}>
          <Dialog.Title>{NAME}</Dialog.Title>
          <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={{ paddingBottom: 16 }}>
            {(
              [
                ["/work", "委托与回执"],
                ["/persona", "人设与长期记忆"],
                ["/projects", "项目分工"],
                ["/devices", "我的设备"],
                ["/settings", "设置"],
              ] as const
            ).map(([path, title]) => (
              <Button
                key={path}
                onPress={() => {
                  setMenu(false);
                  router.push(path);
                }}
              >
                {title}
              </Button>
            ))}
          </ScrollView>
        </Dialog>
      </Portal>

    </>
  );
}
