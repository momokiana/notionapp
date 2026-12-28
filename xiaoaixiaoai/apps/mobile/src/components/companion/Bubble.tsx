import { memo, useCallback, useMemo, useState } from "react";
import { Alert, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { router } from "expo-router";
import Markdown from "react-native-markdown-display";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { assistantPassageName, assistantPlaybackText, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { BriefBody } from "../Secretary";
import { CuteIcon } from "../icons";
import { mdStyles, useChatMarkdownRules } from "../chat-ui";
import { ArtworkGallery } from "../media";
import { NoticeBubble } from "../notice";
import { MessageMeta } from "./MessageMeta";
import { QuoteSnippet } from "../quote-ui";
import { ActionCard } from "./ActionCard";
import { replyOriginLabel, replySections, replySelections } from "../../lib/chat-presentation";
import { playAssistantItem, stopAssistantSpeech } from "../../lib/chat-voice";
import { excludeReply } from "../../lib/assistant";
import { splitQuotedPrefix, type ReplyQuote } from "../../lib/quote";
import { useSettings } from "../../lib/store";
import { fixCjkEmphasis, hasList } from "../../lib/markdown";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

export const Bubble = memo(function Bubble({
  item,
  clarification,
  sharedLinks,
  onView,
  assistantName,
  voice,
  speakingId,
  onCopy,
  onQuote,
  onSaved,
  onError,
}: {
  item: AssistantItem;
  clarification?: string;
  sharedLinks: boolean;
  onView: (item: AssistantItem) => void;
  assistantName: string;
  voice: boolean;
  speakingId: string | null;
  onCopy: (text: string) => void;
  onQuote: (q: ReplyQuote) => void;
  onSaved: (m: string) => void;
  onError: (m: string) => void;
}) {
  const p = usePalette();
  const scale = useSettings((s) => s.textScale);
  const deviceId = useSettings((s) => s.deviceId);
  const styles = useMemo(() => mdStyles(p, scale), [p, scale]);
  const rules = useChatMarkdownRules();
  const [stepsOpen, setStepsOpen] = useState(false);
  const [passageOpen, setPassageOpen] = useState<string>();
  const speaking = speakingId === item.id;
  const toggleSpeak = useCallback(async (passageVersion?: string) => {
    if (speaking) {
      stopAssistantSpeech();
      return;
    }
    const text = assistantPlaybackText(item, passageVersion);
    if (!text) return;
    const err = await playAssistantItem(item.id, text, passageVersion);
    if (err) onError(err);
  }, [speaking, item, onError]);

  if (item.action) return <ActionCard key={item.action.id} sharedLinks={sharedLinks} item={item} onError={onError} onView={onView} />;

  if (item.role === "notice" && item.notice) {
    return (
      <NoticeBubble
        item={item}
        onView={onView}
        speaking={speaking}
        onToggleSpeak={voice && (item.notice.body || item.text) ? () => void toggleSpeak() : undefined}
        onCopy={onCopy}
        onQuote={onQuote}
        onSaved={onSaved}
        onError={onError}
      />
    );
  }

  if (item.role === "user") {
    const parsed = splitQuotedPrefix(item.text);
    const bodyText = parsed.body || item.text;
    return (
      <View style={{ alignSelf: "flex-end", maxWidth: "85%", gap: 3, alignItems: "flex-end" }}>
        <View style={{ backgroundColor: p.bubble, borderRadius: radius.card, borderBottomRightRadius: 6, paddingHorizontal: space.md, paddingVertical: 9 }}>
          {parsed.quote ? <QuoteSnippet author={parsed.quote.author} text={parsed.quote.text} /> : null}
          <Text selectable style={{ color: p.ink, fontSize: 15.5 * scale, lineHeight: 22 * scale }}>{bodyText}</Text>
        </View>
        {clarification ? <Text style={{ color: p.muted, fontSize: 12 }}>{clarification}</Text> : null}
        <MessageMeta
          item={item}
          onCopy={bodyText ? () => onCopy(bodyText) : undefined}
          onQuote={bodyText ? () => onQuote({ author: "我", text: bodyText }) : undefined}
        />
      </View>
    );
  }

  const callCaption = item.id.startsWith("v-") && item.via === "voice";
  const sections = replySections(item, passageOpen);
  const sectionName = item.dialogue && assistantPassageName(item.dialogue);
  const version = item.dialogue?.version;
  const expanded = !!sections?.passage;
  const originLabel = sections && !sections.unverified ? "核对结果" : replyOriginLabel(item);
  const records = item.replyOrigin === "records" && !item.dialogue;
  const unverified = item.replyOrigin === "unverified";
  const canCheck = records || unverified || !!sections || !!item.dialogue?.deliveryUnchecked;
  const excluded = item.dialogue?.excluded;
  const canSpeak = voice && !item.error && !!assistantPlaybackText(item);
  const selections = item.error || !item.text.trim() ? [] : replySelections(item, assistantName);
  function markIncorrect() {
    if (!item.dialogue) return;
    const ref = { id: item.id, version: item.dialogue.version };
    const title = sections?.separate ? "将这段" + sectionName + "标错？" : "将这句对话标错？";
    Alert.alert(title, "会保留原文和回执，之后不再引用或朗读这句及其摘录。引用它的待确认稿将失效，已办理的事不变。", [
      { text: "取消", style: "cancel" },
      { text: "标错", onPress: () => {
        void excludeReply(ref).catch((e: Error) => onError(e.message));
      } },
    ]);
  }
  const steps = item.steps?.filter(Boolean) ?? [];
  return (
    <View style={[{ alignSelf: "flex-start", gap: 5 }, !callCaption && (hasList(item.text) || steps.length > 0 || !!item.sources?.length) ? { width: "94%" } : { maxWidth: "94%" }]}>
      <View
        style={{
          backgroundColor: item.error ? p.errorContainer : p.dark ? p.reply : "#E8EBFC",
          borderWidth: 0,
          borderRadius: radius.card,
          borderTopLeftRadius: 5,
          paddingHorizontal: space.md + 2,
          paddingVertical: space.sm + 2,
          gap: 6,
          shadowColor: p.shadow,
          shadowOpacity: 0,
          shadowRadius: 6,
          shadowOffset: { width: 0, height: 2 },
          elevation: 0,
        }}
      >
        {originLabel ? (
          <Pressable accessibilityRole="button" hitSlop={6}
            disabled={!canCheck}
            accessibilityLabel={canCheck ? `${originLabel}，查看本机委托与回执` : originLabel}
            onPress={() => router.push("/work")}
            style={({ pressed }) => ({
              flexDirection: "row", alignItems: "center", alignSelf: "flex-start", gap: 4, opacity: pressed ? 0.6 : 1,
            })}>
            <View style={{
              borderRadius: radius.pill, paddingHorizontal: space.sm, paddingVertical: space.xxs,
              backgroundColor: records ? p.skyContainer : unverified ? p.errorContainer : p.accentContainer,
            }}>
              <Text style={{ color: records ? p.skyText : unverified ? p.error : p.accentText, fontSize: 11.5 * scale, fontFamily: fonts.bodySemi }}>
                {originLabel}
              </Text>
            </View>
            {canCheck ? <>
              <Text style={{ color: p.muted, fontSize: 11.5 * scale }}>本机委托与回执</Text>
              <CuteIcon name="chevronRight" size={12} color={p.muted} />
            </> : null}
          </Pressable>
        ) : null}
        {steps.length > 0 ? (
          <Pressable
            accessibilityRole="button"
            accessibilityState={{ expanded: stepsOpen }}
            onPress={() => setStepsOpen((v) => !v)}
            style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 5 }}
          >
            <View
              style={{
                flexDirection: "row",
                alignItems: "center",
                gap: 4,
                paddingHorizontal: 8,
                paddingVertical: 2,
                borderRadius: radius.pill,
                backgroundColor: p.surface,
                borderWidth: 1,
                borderColor: p.divider,
              }}
            >
              <CuteIcon name="working" size={11} color={p.skyText} strokeWidth={2.4} />
              <Text style={{ color: p.skyText, fontSize: 11.5, fontFamily: fonts.bodyBold }}>
                {stepsOpen ? `操作记录 · ${steps.length} 步` : steps.length === 1 ? steps[0] : `${steps[0]} · 等 ${steps.length} 步`}
              </Text>
              {steps.length > 1 ? <MaterialCommunityIcons name={stepsOpen ? "chevron-up" : "chevron-down"} size={13} color={p.faint} /> : null}
            </View>
            {stepsOpen && steps.length > 1
              ? steps.map((s, idx) => (
                  <View
                    key={`${s}-${idx}`}
                    style={{
                      paddingHorizontal: 8,
                      paddingVertical: 2,
                      borderRadius: radius.pill,
                      backgroundColor: p.surface2,
                      borderWidth: 1,
                      borderColor: p.divider,
                    }}
                  >
                    <Text style={{ color: p.muted, fontSize: 11, fontFamily: fonts.bodySemi }}>{s}</Text>
                  </View>
                ))
              : null}
          </Pressable>
        ) : null}
        {item.sources?.length && (!item.dialogue || sections) ? <BriefBody text={sections?.records ?? item.text} sources={item.sources} scale={scale}/> : callCaption || item.memoryOnly || records || sections ? (
          <Text selectable style={{ color: p.ink, fontSize: 15.5 * scale, lineHeight: 22 * scale, paddingVertical: 2 }}>{sections?.records ?? item.text}</Text>
        ) : (
          <Markdown style={styles} rules={rules}>{fixCjkEmphasis(item.text || "…")}</Markdown>
        )}
        {item.images?.length ? <ArtworkGallery images={item.images} onSaved={onSaved} onError={onError} /> : null}
      </View>
      {sections ? (
        <View style={{ paddingLeft: space.md, paddingVertical: space.xs, gap: 4,
          borderLeftColor: p.accentContainer, borderLeftWidth: 3 }}>
          {sections.separate ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.md }}>
              <Pressable accessibilityRole="button" accessibilityState={{ expanded }} hitSlop={6}
                onPress={() => setPassageOpen(expanded ? undefined : version)}
                style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingVertical: space.xs }}>
                <Text style={{ fontSize: 13 * scale, color: excluded ? p.error : p.accentText, fontFamily: fonts.bodySemi }}>
                  {expanded ? "收起" : "展开"}{excluded ? sectionName + " · 已标错" : sections.label}
                </Text>
                <MaterialCommunityIcons name={expanded ? "chevron-up" : "chevron-down"} color={p.muted} size={16} />
              </Pressable>
              {voice && version && assistantPlaybackText(item, version) && !speaking ? (
                <Pressable accessibilityRole="button" hitSlop={6} onPress={() => void toggleSpeak(version)}
                  style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingVertical: space.xs }}>
                  <CuteIcon name="volume" size={14} color={p.skyText} />
                  <Text style={{ fontSize: 13 * scale, color: p.skyText }}>单独听{sectionName}</Text>
                </Pressable>
              ) : null}
            </View>
          ) : <Text style={{ fontSize: 11.5 * scale, color: excluded ? p.error : p.accentText }}>{sections.label}</Text>}
          {expanded ? <Text selectable style={{ fontSize: 15.5 * scale, lineHeight: 22 * scale, color: excluded ? p.muted : p.ink }}>
            {sections.passage}
          </Text> : null}
        </View>
      ) : null}
      <MessageMeta
        item={item}
        speaking={speaking}
        speakLabel={sections?.separate ? (sections.unverified ? "朗读提示" : "朗读核对结果") : undefined}
        onToggleSpeak={canSpeak ? () => void toggleSpeak() : undefined}
        selections={selections.map(({ label, text, quote }) => ({
          label, onCopy: () => onCopy(text), onQuote: quote && (() => onQuote(quote)),
        }))}
        onExclude={deviceId && item.dialogue?.deviceId === deviceId && !excluded ? markIncorrect : undefined}
      />
    </View>
  );
});
