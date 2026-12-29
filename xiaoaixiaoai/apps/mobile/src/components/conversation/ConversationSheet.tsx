import { Modal, Pressable, ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { CuteIcon, type CuteIconName } from "../icons";
import { usePalette } from "../../theme/theme";
import { fonts } from "../../theme/tokens";

type Action = {
  label: string;
  icon?: CuteIconName;
  detail?: string;
  selected?: boolean;
  warning?: boolean;
  onPress: () => void;
};

/** Secondary session actions share one reachable menu on compact phones. */
export function ConversationSheet({ title, actions, dismiss }: {
  title: string;
  actions: Action[];
  dismiss: () => void;
}) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible transparent animationType="fade" onRequestClose={dismiss}>
      <View style={{ flex: 1, justifyContent: "flex-end", backgroundColor: "rgba(21,25,51,0.36)" }}>
        <Pressable accessible={false} onPress={dismiss} style={{ flex: 1 }} />
        <View accessibilityViewIsModal style={{ maxHeight: "80%", backgroundColor: p.surface, paddingHorizontal: 20,
          borderTopLeftRadius: 28, borderTopRightRadius: 28, paddingBottom: insets.bottom + 12, paddingTop: 10 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, marginBottom: 6 }}>
            <Text accessibilityRole="header" style={{ flex: 1, fontFamily: fonts.cute, fontSize: 24, color: p.ink }}>{title}</Text>
            <Pressable accessibilityLabel="关闭菜单" accessibilityRole="button" onPress={dismiss}
              style={{ width: 46, height: 46, alignItems: "center", justifyContent: "center" }}>
              <CuteIcon name="close" size={20} color={p.muted} />
            </Pressable>
          </View>
          <ScrollView keyboardShouldPersistTaps="handled" style={{ flexGrow: 0 }}>
            {actions.map(({ label, icon, detail, selected, warning, onPress }, i) => (
              <Pressable key={i} accessibilityRole="button" accessibilityState={{ selected }}
                onPress={() => { dismiss(); onPress(); }}
                style={({ pressed }) => ({ flexDirection: "row", gap: 14, alignItems: "center",
                  minHeight: 54, paddingVertical: 12, paddingHorizontal: 6, borderRadius: 12,
                  backgroundColor: pressed ? p.accentContainer : "transparent" })}>
                {icon ? <CuteIcon name={icon} size={21} color={warning ? p.error : p.skyText} /> : null}
                <View style={{ flex: 1, gap: 3 }}>
                  <Text style={{ color: warning ? p.error : selected ? p.accentText : p.ink, fontSize: 16,
                    fontWeight: selected ? "600" : "400", lineHeight: 23 }}>{label}</Text>
                  {detail ? <Text style={{ color: p.muted, lineHeight: 21 }}>{detail}</Text> : null}
                </View>
                {selected ? <CuteIcon name="check" size={21} color={p.accentText} /> : null}
              </Pressable>
            ))}
          </ScrollView>
        </View>
      </View>
    </Modal>
  );
}
