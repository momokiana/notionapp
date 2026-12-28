import { useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { deliveryText, type Delivery } from "@xiaoaixiaoai/protocol";
import { CuteIcon } from "../icons";
import { usePalette } from "../../theme/theme";
import { deliveryEvidence } from "../../lib/delivery-evidence";

/** The same evidence is shown for manual submissions and delegated drafts.
 * Only the relay's affair describes completion. Receipt IDs never imply it. */
export function DeliveryEvidence({ delivery }: { delivery: Delivery }) {
  const p = usePalette();
  const [opened, setOpened] = useState<string>();
  const expanded = opened === delivery.requestId;
  const { normalized, facts } = deliveryEvidence(delivery);
  return (
    <View>
      <Pressable accessibilityRole="button" accessibilityState={{ expanded }}
        accessibilityHint="查看投递依据" onPress={() => setOpened(expanded ? undefined : delivery.requestId)}
        style={({ pressed }) => ({ opacity: pressed ? 0.6 : 1, minHeight: 44, flexDirection: "row", gap: 6, alignItems: "center" })}>
        <Text style={{ flex: 1, fontSize: 14, lineHeight: 21, color: normalized.status === "rejected" ? p.error : p.ink }}>
          {deliveryText(normalized)}
        </Text>
        <Text style={{ color: p.skyText, fontSize: 13 }}>{expanded ? "收起" : "依据"}</Text>
        <CuteIcon name={expanded ? "chevronDown" : "chevronRight"} size={15} color={p.skyText}/>
      </Pressable>
      {expanded ? (
        <Text selectable style={{ fontSize: 13, color: p.muted, lineHeight: 20, paddingBottom: 6 }}>{facts.join("\n")}</Text>
      ) : null}
    </View>
  );
}
