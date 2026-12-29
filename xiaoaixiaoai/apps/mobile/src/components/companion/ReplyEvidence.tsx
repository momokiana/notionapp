import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { replyLayout } from "../../lib/chat-presentation";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";
import { BriefBody, OriginalLinks } from "../Secretary";
import { CuteIcon } from "../icons";

/** A detail link is supplied only when this exact work item is still
 * visible. Expanding the evidence never leaves the conversation. */
export function ReplyEvidence({ layout, scale, onDetail }: {
  layout: ReturnType<typeof replyLayout>;
  scale: number;
  onDetail?: () => void;
}) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  const { warning, disclosure, evidence, attachedSources, steps } = layout;
  if (!warning && !onDetail && !disclosure) return null;
  const button = { minHeight: 46, flexDirection: "row", alignItems: "center", gap: 4 } as const;
  const label = { fontFamily: fonts.bodySemi, fontSize: 13 * scale };
  return (
    <View style={{ gap: 4 }}>
      {warning ? <Text style={{ ...label, color: p.error }}>{warning}</Text> : null}
      {onDetail || disclosure ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center",
          columnGap: space.xl, borderTopColor: p.divider, borderTopWidth: 1 }}>
          {onDetail ? (
            <Pressable accessibilityRole="button" onPress={onDetail}
              style={({ pressed }) => ({ ...button, opacity: pressed ? 0.55 : 1 })}>
              <Text style={{ ...label, color: p.accentText }}>查看进展</Text>
              <CuteIcon name="chevronRight" size={15} color={p.accentText} />
            </Pressable>
          ) : null}
          {disclosure ? (
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }}
              onPress={() => setOpen(v => !v)}
              style={({ pressed }) => ({ ...button, opacity: pressed ? 0.55 : 1 })}>
              <Text style={{ ...label, color: p.muted }}>{open ? "收起记录" : disclosure}</Text>
              <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={16} color={p.muted} />
            </Pressable>
          ) : null}
        </View>
      ) : null}
      {open && disclosure ? (
        <View style={{ backgroundColor: p.surface2, borderRadius: radius.sm, padding: space.md, gap: space.md }}>
          {evidence ? <BriefBody text={evidence} sources={attachedSources ?? []} scale={scale} />
            : <OriginalLinks sources={attachedSources} />}
          {steps.length ? (
            <View style={{ gap: space.xs }}>
              <Text style={{ ...label, color: p.skyText }}>操作过程</Text>
              {steps.map((step, i) => (
                <View key={i} style={{ flexDirection: "row", gap: space.sm }}>
                  <Text style={{ ...label, color: p.faint }}>{i + 1}</Text>
                  <Text selectable style={{ flex: 1, color: p.muted, fontSize: 13.5 * scale, lineHeight: 20 * scale }}>{step}</Text>
                </View>
              ))}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
