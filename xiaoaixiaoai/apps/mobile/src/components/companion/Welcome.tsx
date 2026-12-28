import { ScrollView, View } from "react-native";
import { Text } from "react-native-paper";
import { fonts } from "../../theme/tokens";
import { usePalette } from "../../theme/theme";
import { greeting } from "../../lib/companion";
import type { AssistantState } from "@xiaoaixiaoai/protocol";
import { SkyWindow } from "./SkyWindow";

export function Welcome({ quiet, now, cue }: { quiet: boolean; now: number; cue?: AssistantState["welcome"] }) {
  const p = usePalette();
  const hour = new Date(now).getHours();
  const [hello, invitation] = greeting(hour, quiet, cue, now);
  return (
    <ScrollView style={{ flex: 1 }} keyboardShouldPersistTaps="handled"
      contentContainerStyle={{ flexGrow: 1, justifyContent: "center", gap: 20, padding: 16 }}>
      <SkyWindow hour={hour} />
      <View style={{ alignSelf: "center", width: "100%", maxWidth: 430, paddingHorizontal: 4, gap: 8 }}>
        <Text style={{ fontFamily: fonts.cute, fontSize: 28, lineHeight: 39, color: p.ink }}>{hello}</Text>
        <Text style={{ color: p.muted, fontSize: 16, lineHeight: 24 }}>{invitation}</Text>
      </View>
    </ScrollView>
  );
}
