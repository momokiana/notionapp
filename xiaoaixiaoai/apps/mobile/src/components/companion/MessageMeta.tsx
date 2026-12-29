import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { assistantPassageName, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { usePalette } from "../../theme/theme";
import { MessageActions } from "../quote-ui";
import { CuteIcon } from "../icons";

function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export function MessageMeta({
  item,
  label,
  speaking,
  speakLabel = "朗读",
  onToggleSpeak,
  onCopy,
  onQuote,
  selections,
  onExclude,
}: {
  item: AssistantItem;
  label?: string;
  speaking?: boolean;
  speakLabel?: string;
  onToggleSpeak?: () => void;
  onCopy?: () => void;
  onQuote?: () => void;
  selections?: { label: string; onCopy: () => void; onQuote?: () => void }[];
  onExclude?: () => void;
}) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  const parts = selections ?? [{ label: "", onCopy, onQuote }];
  const actions = [parts.some(p => p.onCopy) && "复制", parts.some(p => p.onQuote) && "引用",
    onToggleSpeak && speakLabel, onExclude && "标错"].filter(Boolean);
  const canAct = actions.length > 0;
  function act(handler?: () => void) {
    if (!handler) return undefined;
    return () => { setOpen(false); handler(); };
  }
  return (
    <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 4, paddingHorizontal: 4 }}>
      {label ? <CuteIcon name="bell" size={12} color={p.faint} strokeWidth={2.4} /> : null}
      {item.via === "voice" ? <CuteIcon name="mic" size={12} color={p.faint} strokeWidth={2.4} /> : null}
      <Text style={{ color: p.faint, fontSize: 11 }}>{clock(item.ts)}{label ? " · " + label : ""}</Text>
      {canAct ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={open ? "收起消息操作" : "消息操作，" + actions.join("、")}
          accessibilityState={{ expanded: open }}
          hitSlop={6}
          onPress={() => setOpen(v => !v)}
          style={{ width: 42, height: 32, justifyContent: "center", alignItems: "center" }}
        >
          <MaterialCommunityIcons name={open ? "chevron-up" : "dots-horizontal"} color={p.muted} size={18} />
        </Pressable>
      ) : null}
      {open ? parts.map(part => (
        <MessageActions key={part.label} label={part.label} onCopy={act(part.onCopy)} onQuote={act(part.onQuote)} />
      )) : null}
      {open && onExclude ? (
        <Pressable onPress={act(onExclude)} hitSlop={6} accessibilityRole="button" style={{ paddingHorizontal: 6 }}>
          <Text style={{ fontSize: 12, color: p.error }}>
            {item.dialogue?.start ? assistantPassageName(item.dialogue) + "不准" : "这句不准"}
          </Text>
        </Pressable>
      ) : null}
      {onToggleSpeak && (open || speaking) ? (
        <Pressable onPress={act(onToggleSpeak)} hitSlop={6} accessibilityRole="button"
          style={{ flexDirection: "row", alignItems: "center", paddingHorizontal: 6, gap: 4 }}>
          <CuteIcon name={speaking ? "volumeOff" : "volume"} size={14} color={p.skyText} />
          <Text style={{ fontSize: 12, color: p.skyText }}>{speaking ? "停止" : speakLabel}</Text>
        </Pressable>
      ) : null}
    </View>
  );
}
