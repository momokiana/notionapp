import { createContext, memo, useContext, useMemo, useState } from "react";
import { Image, Pressable, ScrollView, View, type ListRenderItem } from "react-native";
import { Text } from "react-native-paper";
import Markdown from "react-native-markdown-display";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { splitPictures } from "../../lib/attach";
import { splitQuotedPrefix, type ReplyQuote } from "../../lib/quote";
import { formatChatGapLabel } from "../../lib/chat-time";
import { useSettings, type PendingSend } from "../../lib/store";
import { fixCjkEmphasis, hasList } from "../../lib/markdown";
import { usePalette } from "../../theme/theme";
import { brand, fonts, radius, space } from "../../theme/tokens";
import { SendMark } from "../outbox";
import { Sparkle } from "../Mascot";
import { mdStyles, TimeDividerChip, useChatMarkdownRules } from "../chat-ui";
import { MessageActions, QuoteSnippet } from "../quote-ui";
import { ToolCard, ToolGroup } from "./ToolRows";
import type { Row } from "../../lib/chat-timeline";

const clock = (ts: number) => {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
};
/** Small tappable chip that expands into a monospace, height-capped, scrollable block. */
function FoldChip({ label, icon, body, align = "center", a11y }: { label: string; icon: "information-outline" | "paperclip" | "image-outline"; body: string; align?: "center" | "flex-end"; a11y: string }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  return (
    <View style={{ alignItems: open ? "stretch" : align, gap: space.xs }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`${a11y}，${open ? "点按收起" : "点按展开"}`}
        onPress={() => setOpen((v) => !v)}
        hitSlop={6}
        style={({ pressed }) => ({
          alignSelf: open ? (align === "center" ? "center" : "flex-end") : undefined,
          flexDirection: "row",
          alignItems: "center",
          gap: 4,
          maxWidth: "100%",
          minHeight: 30,
          paddingHorizontal: space.md,
          borderRadius: radius.pill,
          backgroundColor: pressed ? p.surface3 : p.surface2,
          borderWidth: 1,
          borderColor: p.divider,
        })}
      >
        <MaterialCommunityIcons name={icon} size={13} color={p.faint} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.faint, fontSize: 12, fontFamily: fonts.bodySemi }}>
          {label}
        </Text>
        <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={14} color={p.faint} />
      </Pressable>
      {open ? (
        <View style={{ backgroundColor: p.surface2, borderRadius: radius.sm, borderWidth: 1, borderColor: p.divider, maxHeight: 280, overflow: "hidden" }}>
          <ScrollView nestedScrollEnabled contentContainerStyle={{ padding: space.md }}>
            <Text selectable style={{ fontFamily: fonts.mono, fontSize: 11.5, lineHeight: 17, color: p.muted }}>
              {body}
            </Text>
          </ScrollView>
        </View>
      ) : null}
    </View>
  );
}

/** `send`: sent from this phone and not in the conversation yet; its state shows under the bubble. */
const UserBubble = memo(function UserBubble({ text, injected, ts, send, agentKey, pictures }: { text: string; injected?: string; ts?: number; send?: PendingSend; agentKey?: string; pictures?: string[] }) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const actions = useContext(MsgActionsCtx);
  // Picture paths sent with a message (and Claude Code's [Image #n] marks) fold into a chip.
  const shown = useMemo(() => splitPictures(text), [text]);
  const parsed = useMemo(() => splitQuotedPrefix(shown.text), [shown.text]);
  const copyValue = parsed.body || shown.text;
  return (
    <View style={{ alignItems: "flex-end", paddingLeft: 48, gap: space.xs }}>
      {shown.text ? (
        <View style={{ backgroundColor: p.bubble, borderRadius: radius.card, borderBottomRightRadius: radius.xs, paddingHorizontal: space.lg, paddingVertical: space.md }}>
          {parsed.quote ? <QuoteSnippet author={parsed.quote.author} text={parsed.quote.text} /> : null}
          <Text selectable style={{ color: p.ink, fontSize: 15.5 * scale, lineHeight: 15.5 * scale * 1.5 }}>
            {parsed.body}
          </Text>
        </View>
      ) : null}
      {pictures?.length ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: space.xs }}>
          {pictures.map((uri, i) => (
            <Image key={i} source={{ uri }} accessibilityLabel={`发送的第 ${i + 1} 张图片`} style={{ width: 64, height: 64, borderRadius: radius.sm, backgroundColor: p.surface2 }} />
          ))}
        </View>
      ) : shown.count ? (
        <FoldChip label={`图片 ×${shown.count}`} icon="image-outline" body={shown.lines.join("\n")} align="flex-end" a11y={`这条消息带了 ${shown.count} 张图片`} />
      ) : null}
      {injected ? <FoldChip label="附加内容" icon="paperclip" body={injected} align="flex-end" a11y="这条消息的附加内容" /> : null}
      <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "flex-end", flexWrap: "wrap", gap: space.sm }}>
        {copyValue ? (
          <MessageActions
            align="right"
            onCopy={actions ? () => actions.copy(copyValue) : undefined}
            onQuote={actions?.quote ? () => actions.quote!({ author: "我", text: copyValue }) : undefined}
          />
        ) : null}
        {send && agentKey ? (
          <SendMark send={send} agentKey={agentKey} time={clock(send.ts)} />
        ) : ts ? (
          <Text style={{ color: p.faint, fontSize: 11 }}>{clock(ts)}</Text>
        ) : null}
      </View>
    </View>
  );
});

export const MsgActionsCtx = createContext<{ copy: (text: string) => void; quote?: (q: ReplyQuote) => void; agentLabel: string } | null>(null);

/** The agent's reply, always in full: folding it behind "展开全文" read as broken. */
const AssistantBlock = memo(function AssistantBlock({ text, ts }: { text: string; ts?: number }) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const actions = useContext(MsgActionsCtx);
  const styles = useMemo(() => mdStyles(p, scale), [p, scale]);
  const rules = useChatMarkdownRules(actions ? () => undefined : undefined);
  const md = useMemo(() => fixCjkEmphasis(text), [text]);
  return (
    <View style={{ alignSelf: "flex-start", gap: 4, ...(hasList(md) ? { width: "94%" as const } : { maxWidth: "94%" as const }) }}>
      <View
        style={{
          backgroundColor: p.surface,
          borderRadius: radius.card,
          borderBottomLeftRadius: 6,
          paddingHorizontal: space.lg,
          paddingVertical: space.xs,
          elevation: p.dark ? 0 : 1,
          shadowColor: p.shadow,
          shadowOpacity: 0.1,
          shadowRadius: 8,
          shadowOffset: { width: 0, height: 3 },
        }}
      >
        <Markdown style={styles} rules={rules}>{md}</Markdown>
      </View>
      {text.trim() || ts ? (
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, flexWrap: "wrap", paddingHorizontal: 4 }}>
          {ts ? <Text style={{ color: p.faint, fontSize: 11 }}>{clock(ts)}</Text> : null}
          {text.trim() ? (
            <MessageActions
              onCopy={actions ? () => actions.copy(text) : undefined}
              onQuote={actions?.quote ? () => actions.quote!({ author: actions.agentLabel, text }) : undefined}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});

function ThinkingPill({ text }: { text: string }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={open ? "收起思考过程" : "展开思考过程"}
      onPress={() => setOpen((v) => !v)}
      style={{ alignSelf: open ? "stretch" : "flex-start", maxWidth: "100%", backgroundColor: p.duskContainer, borderRadius: open ? radius.md : radius.pill, paddingHorizontal: space.md, paddingVertical: space.sm, minHeight: 36, justifyContent: "center" }}
    >
      <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
        <MaterialCommunityIcons name="thought-bubble-outline" size={15} color={p.dusk} />
        <Text numberOfLines={1} style={{ flexShrink: 1, color: p.dusk, fontFamily: fonts.bodySemi, fontSize: 13 }}>
          {open ? "思考过程" : text.trim().split("\n")[0]}
        </Text>
        <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={16} color={p.dusk} />
      </View>
      {open ? <Text selectable style={{ color: p.muted, fontSize: 13.5, lineHeight: 20, marginTop: space.sm }}>{text}</Text> : null}
    </Pressable>
  );
}

function TurnEnd({ ts }: { ts?: number }) {
  const p = usePalette();
  return (
    <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingVertical: space.xs }}>
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
      <Sparkle size={10} color={p.dark ? p.lavender : brand.blush} />
      <Text style={{ color: p.faint, fontSize: 11.5, fontFamily: fonts.cute }}>这一轮结束{ts ? ` · ${clock(ts)}` : ""}</Text>
      <Sparkle size={10} color={p.dark ? p.lavender : brand.blush} />
      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
    </View>
  );
}

export const renderRow: ListRenderItem<Row> = ({ item }) => {
  switch (item.type) {
    case "user":
      return <UserBubble text={item.text} injected={item.injected} ts={item.ts} pictures={item.pictures} />;
    case "pending":
      return <UserBubble text={item.text} pictures={item.pictures} send={item.send} agentKey={item.agentKey} />;
    case "tools":
      return <ToolGroup items={item.items} />;
    case "assistant":
      return <AssistantBlock text={item.text} ts={item.ts} />;
    case "thinking":
      return <ThinkingPill text={item.text} />;
    case "tool":
      return <ToolCard call={item.call} result={item.result} />;
    case "turn_end":
      return <TurnEnd ts={item.ts} />;
    case "time_divider":
      return <TimeDividerChip label={formatChatGapLabel(item.ts)} />;
    case "system":
      return <FoldChip label={item.summary} icon="information-outline" body={item.text} a11y={`系统提醒：${item.summary}`} />;
  }
};
