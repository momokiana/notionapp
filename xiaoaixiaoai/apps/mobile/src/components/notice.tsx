import { BriefBody, OriginalLinks } from "./Secretary";
/**
 * Something the assistant tells the person without being asked: an agent
 * finished, needs them, or a reminder is due. In the chat it reads as the
 * assistant talking — its sentence first — not as a system card.
 */
import { memo, useMemo, useState } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { router } from "expo-router";
import Markdown, { type RenderRules } from "react-native-markdown-display";
import { parseAgentKey, type AssistantItem, type Notice, type NoticeHighlight, type Supervision } from "@xiaoaixiaoai/protocol";
import { chatNotice } from "../lib/chat-presentation";
import { useLive, useSettings } from "../lib/store";
import { useAssistant } from "../lib/assistant";
import { agentCardLink, currentAgentCardLink } from "../lib/inbox";
import { actionDelivery } from "../lib/delivery-evidence";
import type { ReplyQuote } from "../lib/quote";
import { fixCjkEmphasis } from "../lib/markdown";
import { usePalette } from "../theme/theme";
import { fonts, radius, space, statusColors, type Palette } from "../theme/tokens";
import { mdStyles } from "./chat-ui";
import { CuteIcon, type CuteIconName } from "./icons";
import { ArtworkGallery } from "./media";
import { MessageMeta } from "./companion/MessageMeta";

export interface NoticeLook {
  icon: CuteIconName;
  fg: string;
  bg: string;
  accent: string;
  label: string;
}

/** Icon, colours, and category label for what the assistant found; older notices only carry their kind. */
export function noticeLook(n: Pick<Notice, "kind" | "verdict" | "stage">, p: Palette): NoticeLook {
  const verdict = n.verdict ?? (n.kind === "blocked" ? "decide" : n.kind === "progress" ? "working" : undefined);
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
      look = { icon: "bell", fg: p.dusk, bg: p.duskContainer, accent: p.lavender,
        label: n.kind === "done" ? "本轮结束" : "提醒" };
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
export function AgentLink({ item, onView, sharedLinks }: {
  item: AssistantItem; onView: (item: AssistantItem) => void; sharedLinks?: boolean;
}) {
  const p = usePalette();
  const agentKey = item.notice?.agent ?? item.action?.agent ?? "";
  const device = parseAgentKey(agentKey)?.deviceId ?? "";
  const agent = useLive((s) => s.agents[device]?.find((a) => a.key === agentKey));
  const affairs = useAssistant((s) => s.affairs);
  if (!agent) return null;
  if (item.agentSessionKey && item.agentSessionKey !== agent.sessionKey) {
    return <Text style={{ color: p.muted, fontSize: 12 }}>原会话已切换</Text>;
  }
  const target = agentCardLink(item, agent, affairs);
  if (!target) {
    return <Text style={{ color: p.muted, fontSize: 12 }}>暂时无法核对原会话</Text>;
  }
  const { params, followId } = target;
  const receipt = item.action && actionDelivery(item.action);
  const original = receipt?.status === "accepted" && params && receipt.originalId;
  const reply = original && receipt?.replyId;
  const current = () => {
    const state = useAssistant.getState();
    const live = useLive.getState().agents[device]?.find((a) => a.key === agentKey);
    return currentAgentCardLink(item, agent, target, live, state.items, state.affairs);
  };
  const link = (label: string, onPress: () => void) => (
    <Pressable accessibilityRole="button" onPress={onPress}
      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 2, minHeight: 44, paddingLeft: 11, paddingRight: 7, borderRadius: radius.pill, backgroundColor: pressed ? p.accentContainer : p.dark ? p.surface2 : "#FFF1F6" })}>
      <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 13 }}>{label}</Text>
      <CuteIcon name="chevronRight" size={14} color={p.accentText} strokeWidth={2.6} />
    </Pressable>
  );
  return (
    <View style={{ flexDirection: "row", gap: space.sm, flexWrap: "wrap", maxWidth: "100%" }}>
      {original && params ? link("看代发原文", () => {
        if (current()) router.push({ pathname: "/conversation", params: { ...params, event: original } });
      }) : null}
      {!sharedLinks && (!original || reply) ? link(reply ? "看同轮回信" : target.label, () => {
        if (!current()) return;
        if (params) router.push({ pathname: "/conversation", params });
        else router.push({ pathname: "/agent/[key]", params: { key: agentKey } });
      }) : null}
      {!sharedLinks && target.canDraft ? link("拟回复", () => { if (current()) onView(item); }) : null}
      {followId ? link("查看跟进", () => {
        if (current()) router.navigate({ pathname: "/affairs", params: { affair: followId } });
      }) : null}
    </View>
  );
}

export const NoticeBubble = memo(function NoticeBubble({
  item,
  watch,
  onDetail,
  rules,
  onView,
  speaking,
  onToggleSpeak,
  onCopy,
  onQuote,
  onSaved,
  onError,
}: {
  item: AssistantItem;
  watch?: Supervision;
  onDetail?: (item: AssistantItem) => void;
  rules?: RenderRules;
  onView: (item: AssistantItem) => void;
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
  const { subject, updated, important, quote } = chatNotice(item, watch);
  const look = noticeLook(updated ? { kind: "reminder", stage: "已更新" } : n, p);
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
  const details = n.details?.trim();
  const [expanded,setExpanded]=useState(false);
  const extra=!!(details || n.highlights?.length);
  const show=important || expanded;
  const copyText = [n.title, n.body, details].filter(Boolean).join("\n") || item.text;
  const link = !watch && n.agent && item.agentSessionKey;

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
        }}
      >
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
            {subject && subject !== look.label ? <Text style={{ flex: 1, minWidth: 80, color: p.ink, fontFamily: fonts.bodyBold, fontSize: 14.5 }}>
              {subject}
            </Text> : null}
          </View>

          {n.body ? (
            <Text selectable style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 15.5 * scale, lineHeight: 22.5 * scale }}>
              {n.body}
            </Text>
          ) : null}

          {n.images?.length ? <ArtworkGallery images={n.images} onSaved={onSaved} onError={onError} /> : null}

          {show && n.highlights?.length ? (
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

          {show && details ? (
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
              {item.sources?.length ? <BriefBody text={details} sources={item.sources} scale={scale}/> :
                <Markdown rules={rules} style={styles}>{fixCjkEmphasis(details)}</Markdown>}
            </View>
          ) : null}

          {!details ? <OriginalLinks sources={item.sources}/> : null}
          {onDetail || link || (extra && !important) ? <View style={{flexDirection:"row",alignItems:"center",gap:10,flexWrap:"wrap"}}>
            {onDetail ? <Pressable accessibilityRole="button" style={{ minHeight: 44, justifyContent: "center" }}
              onPress={() => onDetail(item)}>
              <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 13 }}>查看交班</Text>
            </Pressable> : null}
            {link ? <AgentLink item={item} onView={onView}/> : null}
            {extra && !important ? <Pressable accessibilityRole="button" accessibilityState={{expanded}}
              onPress={()=>setExpanded(v=>!v)} style={{minHeight:44,flexDirection:"row",gap:4,alignItems:"center"}}>
              <Text style={{color:p.skyText,fontSize:13}}>{expanded?"收起":"详情"}</Text>
              <CuteIcon name={expanded?"chevronDown":"chevronRight"} size={14} color={p.skyText}/>
            </Pressable>:null}
          </View>:null}
          {n.affairId && !n.agent ? <Pressable accessibilityRole="button" onPress={()=>router.navigate({pathname:"/affairs",params:{affair:n.affairId!}})}
            style={{minHeight:44,alignSelf:"flex-start",flexDirection:"row",alignItems:"center",gap:6}}>
            <CuteIcon name="bell" color={p.accentText} size={16}/>
            <Text style={{color:p.accentText,fontSize:14,fontFamily:fonts.bodySemi}}>查看提醒或改期</Text>
          </Pressable> : null}
        </View>
      </View>

      <MessageMeta
        item={item}
        label={n.kind === "reminder" && !n.agent ? "约定提醒" : "进展汇报"}
        speaking={speaking}
        onToggleSpeak={onToggleSpeak}
        onCopy={onCopy && copyText ? () => onCopy(copyText) : undefined}
        onQuote={onQuote && quote.text ? () => onQuote(quote) : undefined}
      />
    </View>
  );
});
