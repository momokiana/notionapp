import { Pressable, TextInput, View } from "react-native";
import { ActivityIndicator, Text } from "react-native-paper";
import { usePalette } from "../../theme/theme";
import { CuteIcon } from "../icons";

export type ReplyMode = "self" | "compose" | "follow";
const labels = { self: "自己回复", compose: "请她拟稿", follow: "请她跟进" };

export function ReplyBox({ value, mode, busy, disabled, copyOnly, onChange, changeMode, submit, more }: {
  value: string;
  mode: ReplyMode;
  busy: boolean;
  disabled: boolean;
  copyOnly: boolean;
  onChange: (value: string) => void;
  changeMode: (mode: ReplyMode) => void;
  submit: () => void;
  more: () => void;
}) {
  const p = usePalette();
  const placeholder = mode === "compose" ? "告诉爱弥斯怎么回" : mode === "follow" ? "等什么结果？可留空" :
    copyOnly ? "写好后复制到电脑" : "回复到原窗口";
  const label = mode === "compose" ? "拟稿" : mode === "follow" ? "开始" : copyOnly ? "复制" : "发送";
  return <>
    <View style={{ alignItems: "center", flexDirection: "row", gap: 12 }}>
      {(["self", mode === "follow" ? "follow" : "compose"] as const).map(choice => {
        const selected = mode === choice;
        return <Pressable key={choice} accessibilityRole="tab" accessibilityState={{ selected }} disabled={busy}
          style={({ pressed }) => ({ minHeight: 44, justifyContent: "center", paddingHorizontal: 4,
            flexShrink: 1, opacity: pressed ? 0.6 : 1 })}
          onPress={() => changeMode(choice)}>
          <Text style={{ fontSize: 15, fontWeight: selected ? "600" : "400", color: selected ? p.accentText : p.muted }}>
            {labels[choice]}
          </Text>
          {selected ? <View style={{ position: "absolute", left: 4, right: 4, bottom: 4, height: 2,
            backgroundColor: p.accentText, borderRadius: 3 }} /> : null}
        </Pressable>;
      })}
      <View style={{ flex: 1 }} />
      <Pressable accessibilityRole="button" accessibilityLabel="更多操作和跟进" disabled={busy} onPress={more}
        style={({ pressed }) => ({ flexDirection: "row", minWidth: 46, minHeight: 46, gap: 4, alignItems: "center",
          justifyContent: "center", backgroundColor: pressed ? p.accentContainer : "transparent", borderRadius: 22 })}>
        {[0, 1, 2].map(id => <View key={id} style={{ width: 4, height: 4, borderRadius: 2, backgroundColor: p.ink }} />)}
      </Pressable>
    </View>
    <View style={{ flexDirection: "row", alignItems: "flex-end", gap: 9 }}>
      <TextInput multiline accessibilityLabel={placeholder} editable={!busy}
        value={value} maxLength={mode === "compose" ? 2000 : 4000}
        style={{ flex: 1, minHeight: 48, maxHeight: 110, paddingVertical: 11, paddingHorizontal: 14,
          borderWidth: 1, borderColor: p.outline, borderRadius: 20, color: p.ink, fontSize: 16, lineHeight: 24 }}
        placeholderTextColor={p.faint} placeholder={placeholder} onChangeText={onChange} />
      <Pressable accessibilityRole="button" accessibilityState={{ disabled, busy }}
        accessibilityLabel={mode === "self" && !copyOnly ? "发送原文" : mode === "compose" ? "生成草稿" : mode === "follow" ? "开始观察" : "复制"}
        disabled={disabled} onPress={submit}
        style={({ pressed }) => ({ minHeight: 48, paddingHorizontal: 14, alignItems: "center", justifyContent: "center",
          borderRadius: 20, flexDirection: "row", gap: 4, backgroundColor: disabled ? p.surface3 : p.accentText,
          opacity: pressed ? 0.75 : 1 })}>
        {busy ? <ActivityIndicator size={18} color={p.muted} /> :
          mode === "self" && !copyOnly ? <CuteIcon name="send" size={17} color={disabled ? p.muted : p.surface} /> : null}
        <Text style={{ fontWeight: "600", color: disabled ? p.muted : p.surface, fontSize: 15 }}>{label}</Text>
      </Pressable>
    </View>
  </>;
}
