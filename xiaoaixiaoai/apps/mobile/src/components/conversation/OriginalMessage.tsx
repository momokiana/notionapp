import { useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import Markdown, { type RenderRules } from "react-native-markdown-display";
import { Text } from "react-native-paper";
import type { ConvEvent } from "@xiaoaixiaoai/protocol";
import { usePalette } from "../../theme/theme";
import { messageTime } from "../../lib/inbox";
import { useSettings } from "../../lib/store";
import { fixCjkEmphasis, hasList } from "../../lib/markdown";
import { mdStyles, useChatMarkdownRules } from "../chat-ui";

function Formatted({ text, scale }: { text: string; scale: number }) {
  const p = usePalette();
  const styles = useMemo(() => mdStyles(p, scale), [p, scale]);
  const base = useChatMarkdownRules();
  const rules = useMemo<RenderRules>(() => ({
    ...base,
    // Untrusted transcript content cannot load remote images or open routes.
    image: node => <Text key={node.key} style={{ color: p.muted }}>{node.content || node.attributes.alt || "图片"}</Text>,
  }), [base, p.muted]);
  return <Markdown style={styles} rules={rules} onLinkPress={() => false}>{fixCjkEmphasis(text)}</Markdown>;
}

export function OriginalMessage({ row, author, target, latest, measure }: {
  row: Extract<ConvEvent, { kind: "user_message" | "assistant_message" }>;
  author: string;
  target: boolean;
  latest: boolean;
  measure: (id: string, y: number, height: number) => void;
}) {
  const p = usePalette();
  const scale = useSettings(s => s.textScale);
  const mine = row.kind === "user_message";
  const progress = !mine && row.phase === "commentary";
  const role = progress ? "公开进度" : !mine && row.phase === "final_answer" ? "本轮答复" : author;
  const accent = mine ? p.accentText : p.skyText;
  const incomplete = row.truncated || (row.partial && !progress);
  const [literal, setLiteral] = useState(false);
  const formatted = !mine && !incomplete && (hasList(row.text) || /\*\*|\x60|^#{1,6} /m.test(row.text));
  return (
    <View onLayout={({ nativeEvent: { layout } }) => measure(row.id, layout.y, layout.height)}
      style={{ alignSelf: mine ? "flex-end" : "stretch", maxWidth: mine ? "92%" : "100%",
        paddingHorizontal: mine || target ? 14 : 2, paddingVertical: mine || target ? 13 : 4, gap: 8,
        borderRadius: 17, borderBottomRightRadius: mine ? 5 : 17,
        borderWidth: target ? 1.5 : 0, borderColor: p.skyText,
        backgroundColor: mine ? p.accentContainer : target ? p.surface : "transparent" }}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 7 }}>
        <Text style={{ color: accent, fontSize: 13, fontWeight: "600" }}>
          {target && !latest ? "当时原话 · " : latest ? "最新 · " : ""}{role}
        </Text>
        <Text style={{ color: p.muted, fontSize: 13, fontVariant: ["tabular-nums"] }}>{messageTime(row.ts)}</Text>
        {formatted ? <Pressable accessibilityRole="button" onPress={() => setLiteral(v => !v)}
          style={{ minHeight: 44, minWidth: 48, marginLeft: "auto", justifyContent: "center" }}>
          <Text style={{ color: p.accentText, fontSize: 13, textAlign: "right" }}>{literal ? "看排版" : "看原文"}</Text>
        </Pressable> : null}
      </View>
      {formatted && !literal ? <Formatted text={row.text} scale={scale} /> :
        <Text selectable style={{ color: p.ink, fontSize: 16 * scale, lineHeight: 26 * scale }}>{row.text}</Text>}
      {incomplete ? <Text style={{ color: p.error }}>原文不完整</Text> : null}
    </View>
  );
}
