import { useRef, useState } from "react";
import { Pressable, View } from "react-native";
import { Button, Text } from "react-native-paper";
import { router } from "expo-router";
import { interruptQuestion, useAssistant } from "../../lib/assistant";
import { workOverview } from "../../lib/assistant-work";
import { useViewerSends } from "../../lib/useViewerSends";
import { usePalette } from "../../theme/theme";
import { fonts, space } from "../../theme/tokens";
import { CuteIcon } from "../icons";

/** Keep the chat usable during a turn. The stop target comes exclusively
 * from the authenticated snapshot, not the most recent visible user row. */
export function WorkStrip({ onError, onMinimize }: { onError?: (message: string) => void; onMinimize?: () => void }) {
  const p = usePalette();
  const question = useAssistant(s => onError && s.activeQuestion);
  const works = useAssistant(s => s.works);
  const { items } = useViewerSends();
  const label = workOverview(works, items).label;
  const lock = useRef(false);
  const [stopping, setStopping] = useState(false);
  if (!question && !label && !onMinimize) return null;

  async function stop(id: string) {
    if (lock.current) return;
    lock.current = true;
    setStopping(true);
    try {
      await interruptQuestion(id);
    } catch (e) {
      onError?.((e as Error).message);
    } finally {
      setStopping(false);
      lock.current = false;
    }
  }

  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.lg }}>
      <Pressable accessibilityRole="button" accessibilityLabel={`查看本机委托与回执 ${label}`}
        onPress={() => { onMinimize?.(); router.push("/work"); }}
        style={({ pressed }) => ({ flex: 1, flexDirection: "row", alignItems: "center", minHeight: 44, gap: 5, opacity: pressed ? 0.65 : 1 })}>
        <CuteIcon name="review" size={16} color={p.accentText} />
        <Text numberOfLines={2} style={{ flexShrink: 1, color: p.accentText, fontSize: 13, fontFamily: fonts.bodySemi }}>
          {label ? "本机 · " + label : "查看委托与回执"}
        </Text>
        <CuteIcon name="chevronRight" size={15} color={p.accentText} />
      </Pressable>
      {question ? (
        <Button compact mode="outlined" loading={stopping} disabled={stopping} onPress={() => void stop(question)}
          accessibilityHint="停止本轮接下来的操作，保留已提交的结果">停止本轮</Button>
      ) : null}
    </View>
  );
}
