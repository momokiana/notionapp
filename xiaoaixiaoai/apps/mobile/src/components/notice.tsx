/**
 * Something the assistant tells the person without being asked: an agent
 * finished, needs them, or a reminder is due. In the chat it reads as the
 * assistant talking — its sentence first — not as a system card.
 */
import { memo, useMemo } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { router } from "expo-router";
import Markdown from "react-native-markdown-display";
import type { AssistantItem, Notice, NoticeHighlight } from "@xiaoaixiaoai/protocol";
import { findAgent, useSettings } from "../lib/store";
import type { ReplyQuote } from "../lib/quote";
import { fixCjkEmphasis } from "../lib/markdown";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, statusColors, type Palette } from "../theme/tokens";
import { mdStyles } from "./chat";
import { CuteIcon, type CuteIconName } from "./icons";
import { ArtworkGallery } from "./media";
import { MessageActions } from "./quote-ui";

export interface NoticeLook {
  icon: CuteIconName;
  fg: string;
  bg: string;
  accent: string;
  label: string;
}

/** Icon, colours, and category label for what the assistant found; older notices only carry their kind. */
export function noticeLook(n: Pick<Notice, "kind" | "verdict" | "stage">, p: Palette): NoticeLook {
  const verdict = n.verdict ?? (n.kind === "blocked" ? "decide" : n.kind === "done" ? "ok" : n.kind === "progress" ? "working" : undefined);
  let look: NoticeLook;
  switch (verdict) {
    case "ok": {
      const c = statusColors("working", p.dark);
      look = { icon: "done", ...c, accent: p.dark ? "#5CD3AC" : "#229A77", label: "已跑通" };
      break;
    }
    case "partial":
      look = {
        icon: "partial",
        fg: p.dark ? "#F7CB77" : "#9E5E0B",
        bg: p.dark ? "#43341D" : "#FFF2D6",
        accent: p.dark ? "#F7CB77" : "#D98218",
        label: "部分完成",
      };
      break;
    case "review":
      look = {
        icon: "review",
        fg: p.skyText,
        bg: p.skyContainer,
        accent: p.sky,
        label: "待验收",
      };
      break;
    case "working":
      look = {
        icon: "working",
        fg: p.dusk,
        bg: p.duskContainer,
        accent: p.lavender,
        label: "阶段进展",
      };
      break;
    case "decide": {
      const c = statusColors("blocked", p.dark);
      look = { icon: "blocked", ...c, accent: p.primary, label: "等你拍板" };
      break;
    }
    case "failed":
      look = { icon: "alert", fg: p.error, bg: p.errorContainer, accent: p.error, label: "报错卡住" };
      break;
    case "quota":
      look = {
        icon: "quota",
        fg: p.dark ? "#FFB88C" : "#B34B16",
        bg: p.dark ? "#472C20" : "#FFE9DC",
        accent: p.dark ? "#FFB88C" : "#E06D32",
        label: "限流停机",
      };
      break;
    case "stopped": {
      const c = statusColors("idle", p.dark);
      look = { icon: "pause", ...c, accent: p.outline, label: "中途停下" };
      break;
    }
    default:
      look = { icon: "bell", fg: p.dusk, bg: p.duskContainer, accent: p.lavender, label: "提醒" };
      break;
  }
  return n.stage?.trim() ? { ...look, label: n.stage.trim() } : look;
}

function highlightColors(tone: NoticeHighlight["tone"], p: Palette): { fg: string; bg: string; border: string } {
  switch (tone) {
    case "ok":
      return {
        fg: p.dark ? "#7DDBC0" : "#186B57",
        bg: p.dark ? "#1F3A33" : "#DDF5EE",
        border: p.dark ? "#2E5B4E" : "#B6E6D8",
      };
    case "warn":
      return {
        fg: p.dark ? "#F7CB77" : "#9E5E0B",
        bg: p.dark ? "#43341D" : "#FFF3DA",
        border: p.dark ? "#5E4725" : "#F5DFB0",
      };
    case "error":
      return {
        fg: p.error,
        bg: p.errorContainer,
        border: p.dark ? "#693542" : "#F7C5D0",
      };
    default:
      return {
        fg: p.skyText,
        bg: p.surface2,
        border: p.divider,
      };
  }
}

/** A notice's icon drawn like the status chips: chubby stroke, white inner fill in light mode. */
export function NoticeIcon({ look, size }: { look: { icon: CuteIconName; fg: string }; size: number }) {
  const p = usePalette();
  return <CuteIcon name={look.icon} size={size} color={look.fg} fill={p.dark ? "transparent" : "#FFFFFF"} strokeWidth={2.4} />;
}

/** "查看会话": opens the agent's own screen, from a notice or from what the assistant did to it. */
export function AgentLink({ agentKey, label = "去看看" }: { agentKey: string; label?: string }) {
  const p = usePalette();
  return (
    <Pressable
      accessibilityRole="button"
      onPress={() => router.push({ pathname: "/agent/[key]", params: { key: agentKey } })}
      hitSlop={8}
      style={({ pressed }) => ({ alignSelf: "flex-start", flexDirection: "row", alignItems: "center", gap: 2, minHeight: 30, paddingLeft: 11, paddingRight: 7, borderRadius: radius.pill, backgroundColor: pressed ? p.accentContainer : p.dark ? p.surface2 : "#FFF1F6" })}
    >
      <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 13 }}>{label}</Text>
      <CuteIcon name="chevronRight" size={14} color={p.accentText} strokeWidth={2.6} />
    </Pressable>
  );
}

function clock(ts: number): string {
  const d = new Date(ts);
  return `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
}

export const NoticeBubble = memo(function NoticeBubble({
  item,
  speaking,
  onToggleSpeak,
  onCopy,
  onQuote,
  onSaved,
  onError,
}: {
  item: AssistantItem;
  speaking?: boolean;
  onToggleSpeak?: () => void;
  onCopy?: (text: string) => void;
  onQuote?: (q: ReplyQuote) => void;
  onSaved?: (msg: string) => void;
  onError?: (msg: string) => void;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const n = item.notice!;
  const look = noticeLook(n, p);
  const styles = useMemo(() => {
    const md = mdStyles(p, scale * 0.92);
    return {
      ...md,
      body: { ...md.body, color: p.ink },
      paragraph: { marginTop: 0, marginBottom: 4 },
      bullet_list_icon: { color: look.fg, marginTop: 1 },
      list_item: { marginBottom: 3 },
    };
  }, [p, scale, look.fg]);
  const agent = n.agent ? findAgent(n.agent) : undefined;
  const details = n.details?.trim();
  const titleParts = n.title.split(" · ");
  const subject = titleParts.length > 1 ? titleParts[0]! : n.title;
  const copyText = [n.title, n.body, details].filter(Boolean).join("\n") || item.text;
  const quoteText = [n.body || n.title, details].filter(Boolean).join("\n") || item.text;
  const quoteAuthor = subject || "通知";

  return (
    // A set width, not maxWidth: sized to its content, the card measured wrapped list
    // lines as one line each and the text ran out under it.
    <View style={{ alignSelf: "flex-start", width: "94%", gap: 4 }}>
      <View
        style={{
          backgroundColor: p.surface,
          borderRadius: radius.card,
          borderBottomLeftRadius: 6,
          borderWidth: 1,
          borderColor: p.divider,
          overflow: "hidden",
          flexDirection: "row",
          shadowColor: p.shadow,
          shadowOpacity: p.dark ? 0 : 0.1,
          shadowRadius: 8,
          shadowOffset: { width: 0, height: 3 },
          elevation: p.dark ? 0 : 1,
        }}
      >
        <View style={{ width: 4, backgroundColor: look.accent }} />
        <View style={{ flex: 1, paddingHorizontal: space.md, paddingTop: space.md, paddingBottom: space.sm + 2, gap: 9 }}>
          <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap" }}>
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 5,
                backgroundColor: look.bg,
                borderRadius: radius.pill,
                paddingLeft: 7,
                paddingRight: 10,
                paddingVertical: 3,
              }}
            >
              <NoticeIcon look={look} size={14} />
              <Text numberOfLines={1} style={{ color: look.fg, fontFamily: fonts.bodyBold, fontSize: 12 }}>
                {look.label}
              </Text>
            </View>
            <Text numberOfLines={1} style={{ flex: 1, minWidth: 80, color: p.ink, fontFamily: fonts.bodyBold, fontSize: 14.5 }}>
              {subject}
            </Text>
          </View>

          {n.body ? (
            <Text selectable style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 15.5 * scale, lineHeight: 22.5 * scale }}>
              {n.body}
            </Text>
          ) : null}

          {n.highlights?.length ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
              {n.highlights.map((h, idx) => {
                const c = highlightColors(h.tone, p);
                return (
                  <View
                    key={`${h.label}-${idx}`}
                    style={{
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 4,
                      backgroundColor: c.bg,
                      borderWidth: 1,
                      borderColor: c.border,
                      borderRadius: radius.sm,
                      paddingHorizontal: 8,
                      paddingVertical: 3,
                    }}
                  >
                    <Text style={{ color: p.muted, fontSize: 11.5, fontFamily: fonts.body }}>{h.label}</Text>
                    <Text style={{ color: c.fg, fontSize: 11.5, fontFamily: fonts.bodyBold }}>{h.value}</Text>
                  </View>
                );
              })}
            </View>
          ) : null}

          {details ? (
            <View
              style={{
                backgroundColor: p.surface2,
                borderRadius: radius.md,
                borderWidth: 1,
                borderColor: p.divider,
                paddingHorizontal: space.md,
                paddingVertical: space.sm,
              }}
            >
              <Markdown style={styles}>{fixCjkEmphasis(details)}</Markdown>
            </View>
          ) : null}

          {n.images?.length ? <ArtworkGallery images={n.images} onSaved={onSaved} onError={onError} /> : null}

          {agent ? (
            <View style={{ flexDirection: "row", alignItems: "center", justifyContent: "space-between", paddingTop: 2 }}>
              <AgentLink agentKey={agent.key} label="查看会话详情" />
            </View>
          ) : null}
        </View>
      </View>

      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6, paddingHorizontal: 4 }}>
        <CuteIcon name="bell" size={12} color={p.faint} strokeWidth={2.4} />
        <Text style={{ color: p.faint, fontSize: 11 }}>{clock(item.ts)} · 进展汇报</Text>
        {onToggleSpeak ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={speaking ? "停止语音播报" : "语音播报这条通知"}
            onPress={onToggleSpeak}
            hitSlop={8}
            style={({ pressed }) => ({
              flexDirection: "row",
              alignItems: "center",
              gap: 3,
              paddingHorizontal: 8,
              paddingVertical: 2,
              borderRadius: radius.pill,
              backgroundColor: speaking || pressed ? p.skyContainer : p.surface2,
            })}
          >
            <CuteIcon name={speaking ? "volumeOff" : "volume"} size={12} color={speaking ? p.skyText : p.muted} strokeWidth={2.3} />
            <Text style={{ color: speaking ? p.skyText : p.muted, fontSize: 11, fontFamily: fonts.bodySemi }}>{speaking ? "停止" : "播报"}</Text>
          </Pressable>
        ) : null}
        <MessageActions
          onCopy={onCopy && copyText ? () => onCopy(copyText) : undefined}
          onQuote={onQuote && quoteText ? () => onQuote({ author: quoteAuthor, text: quoteText }) : undefined}
        />
      </View>
    </View>
  );
});
