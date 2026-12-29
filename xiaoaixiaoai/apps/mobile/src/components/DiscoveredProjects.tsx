import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { router } from "expo-router";
import { projectStatus } from "../../../../packages/protocol/src/project-groups.ts";
import type { useProjectGroups } from "../lib/project-groups";
import { fonts } from "../theme/tokens";
import { usePalette } from "../theme/theme";
import { HarnessAvatar } from "./ui";

export function DiscoveredProjects({ groups }: { groups: ReturnType<typeof useProjectGroups> }) {
  const p = usePalette();
  const [expanded, select] = useState<string>();
  if (!groups.length) return null;
  return (
    <View style={{ gap: 10 }}>
      <Text style={{ color: p.muted, lineHeight: 22 }}>我按电脑上的项目整理了会话。点开看看，重要进展我会在聊天里告诉你。</Text>
      {groups.map(({ id, title, members, summary }) => {
        const open = (expanded ?? groups[0]?.id) === id;
        return (
          <View key={id} style={{ backgroundColor: p.surface, borderRadius: 18, overflow: "hidden" }}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
              onPress={() => select(open ? "" : id)} style={{ padding: 16, gap: 6 }}>
              <Text style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 18 }}>{title}</Text>
              <Text style={{ color: p.muted, lineHeight: 20 }}>{summary} · {open ? "收起" : "展开"}</Text>
            </Pressable>
            {open && members.map(m => (
              <Pressable key={m.agent} accessibilityRole="button"
                onPress={() => router.push({ pathname: "/conversation", params: { agent: m.agent, session: m.session } })}
                style={({ pressed }) => ({
                  flexDirection: "row", alignItems: "center", gap: 12, padding: 14,
                  borderTopWidth: 1, borderColor: p.divider, backgroundColor: pressed ? p.accentContainer : p.surface,
                })}>
                <HarnessAvatar size={28} harness={m.harness} isShell={false} />
                <Text numberOfLines={2} style={{ flex: 1, color: p.ink, lineHeight: 22 }}>{m.title}</Text>
                <Text style={{ color: m.status === "blocked" ? p.error : p.skyText }}>{projectStatus[m.status]}</Text>
              </Pressable>
            ))}
          </View>
        );
      })}
    </View>
  );
}
