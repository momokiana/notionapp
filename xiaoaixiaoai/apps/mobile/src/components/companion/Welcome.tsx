import { Pressable, ScrollView, View, useWindowDimensions } from "react-native";
import { Text } from "react-native-paper";
import { router } from "expo-router";
import type { AssistantState, Affair } from "@xiaoaixiaoai/protocol";
import { fonts } from "../../theme/tokens";
import { usePalette } from "../../theme/theme";
import { greeting } from "../../lib/companion";
import { useAssistant } from "../../lib/assistant";
import { CuteIcon } from "../icons";
import { SkyWindow } from "./SkyWindow";
import { activityTime } from "../../lib/activity";

function upcoming(affairs: Affair[], now: number) {
  return affairs.filter(a => a.kind === "reminder" && a.state === "waiting" && a.dueAt && a.dueAt >= now)
    .sort((a, b) => a.dueAt! - b.dueAt!)[0];
}

export function Welcome({ quiet, now, cue }: { quiet: boolean; now: number; cue?: AssistantState["welcome"] }) {
  const p = usePalette();
  const { width, height } = useWindowDimensions();
  const date = new Date(now);
  const hour = date.getHours();
  const affairs = useAssistant(s => s.affairs);
  const next = upcoming(affairs, now);
  const [hello, invitation] = greeting(hour, quiet, cue, now);
  return (
    <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexGrow: 1, padding: 20, justifyContent: "center", gap: 20 }}>
      <View style={{ width: "100%", maxWidth: 430, alignSelf: "center", gap: 8 }}>
        <Text style={{ color: p.accentText, fontSize: 14, fontFamily: fonts.bodySemi }}>
          {date.getMonth() + 1} 月 {date.getDate()} 日　星期{"日一二三四五六"[date.getDay()]}
        </Text>
        <Text accessibilityRole="header" style={{ fontFamily: fonts.cute, fontSize: 30, lineHeight: 42, color: p.ink }}>{hello}</Text>
        <Text style={{ color: p.ink, fontSize: 17, lineHeight: 26 }}>{invitation}</Text>
      </View>
      <View style={{ alignSelf: "center", width: Math.max(180, Math.min(width - 40, height * 0.44, 390)) }}>
        <SkyWindow hour={hour} />
      </View>
      <View style={{ width: "100%", maxWidth: 430, alignSelf: "center", gap: 8 }}>
        <Pressable accessibilityRole="button" onPress={() => router.push(next && !quiet ?
          { pathname: "/affairs", params: { affair: next.id } } : "/affairs")}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 54,
            borderBottomWidth: 1, borderColor: p.divider, opacity: pressed ? 0.65 : 1 })}>
          <CuteIcon name="bell" size={20} color={p.accentText} />
          <Text style={{ flex: 1, color: p.ink, lineHeight: 22, fontSize: 16 }}>
            {next && !quiet ? "下个提醒 · " + activityTime(next.dueAt!) : "看看今天的安排"}
          </Text>
          <CuteIcon name="chevronRight" size={17} color={p.muted} />
        </Pressable>
        <Pressable accessibilityRole="button" onPress={() => router.push("/messages")}
          style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 12, minHeight: 48, opacity: pressed ? 0.65 : 1 })}>
          <CuteIcon name="chat" size={20} color={p.skyText} />
          <Text style={{ flex: 1, color: p.ink, lineHeight: 22, fontSize: 16 }}>接着电脑里的话聊</Text>
          <CuteIcon name="chevronRight" size={17} color={p.muted} />
        </Pressable>
      </View>
    </ScrollView>
  );
}
