import { memo, useCallback, useMemo, useState } from "react";
import { Alert, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import Markdown, { type RenderRules } from "react-native-markdown-display";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { assistantPassageName, assistantPlaybackText, type AssistantItem, type Supervision } from "@xiaoaixiaoai/protocol";
import { BriefBody } from "../Secretary";
import { CuteIcon } from "../icons";
import { mdStyles, useChatMarkdownRules } from "../chat-ui";
import { chatImages } from "../../../../../packages/protocol/src/artwork-view.ts";
import { ArtworkGallery } from "../media";
import { NoticeBubble } from "../notice";
import { MessageMeta } from "./MessageMeta";
import { QuoteSnippet } from "../quote-ui";
import { ActionCard } from "./ActionCard";
import { ReplyEvidence } from "./ReplyEvidence";
import { replyLayout, replySelections } from "../../lib/chat-presentation";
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
  watch,
  onView,
  onDetail,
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
  watch?: Supervision;
  onView: (item: AssistantItem) => void;
  onDetail?: (item: AssistantItem) => void;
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
  const baseRules = useChatMarkdownRules();
  // Model Markdown stays in the reading surface. It cannot load arbitrary
  // remote images or open internal routes in place of verified source links.
  const rules = useMemo<RenderRules>(() => ({
    ...baseRules,
    image: node => <Text key={node.key} style={{ color: p.muted }}>{node.content || node.attributes.alt || "图片"}</Text>,
  }), [baseRules, p.muted]);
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

  if (item.action?.kind === "supervise" && item.action.state === "done" && item.action.result && onDetail) {
    return (
      <Pressable accessibilityRole="button" onPress={() => onDetail(item)}
        style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: space.sm,
          padding: space.md, borderRadius: radius.md, backgroundColor: pressed ? p.accentContainer : p.surface })}>
        <CuteIcon name="working" size={18} color={p.accentText} />
        <Text style={{ flex: 1, color: p.ink, fontSize: 14 * scale, lineHeight: 21 * scale }}>{item.action.result}</Text>
        <Text style={{ color: p.accentText, fontSize: 13 * scale }}>查看进展</Text>
        <CuteIcon name="chevronRight" size={15} color={p.accentText} />
      </Pressable>
    );
  }
  if (item.action) return <ActionCard key={item.action.id} sharedLinks={sharedLinks} item={item} onError={onError} onView={onView} />;

  if (item.role === "notice" && item.notice) {
    return (
      <NoticeBubble
        item={item}
        watch={watch}
        onDetail={onDetail}
        rules={rules}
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
    const images = chatImages(item);
    const parsed = splitQuotedPrefix(item.text);
    const bodyText = parsed.body || item.text;
    return (
      <View style={{ alignSelf: "flex-end", maxWidth: "85%", gap: 3, alignItems: "flex-end" }}>
        <View style={{ backgroundColor: p.bubble, borderRadius: 21, borderBottomRightRadius: 5, paddingHorizontal: 16, paddingVertical: 12 }}>
          {images.length ? <View style={{ width: 176, marginBottom: 8 }}>
            <ArtworkGallery images={images} onSaved={onSaved} onError={onError} />
          </View> : null}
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
  const layout = replyLayout(item, passageOpen);
  const { body, recordBody, attachment } = layout;
  const sectionName = item.dialogue && assistantPassageName(item.dialogue);
  const version = item.dialogue?.version;
  const expanded = !!attachment?.passage;
  const excluded = item.dialogue?.excluded;
  const wide = !!item.images?.length || hasList(body) || body.includes("\n") || !!layout.disclosure || !!attachment || !!onDetail;
  const canSpeak = voice && !item.error && !!assistantPlaybackText(item);
  const selections = item.error || !item.text.trim() ? [] : replySelections(item, assistantName);
  function markIncorrect() {
    if (!item.dialogue) return;
    const ref = { id: item.id, version: item.dialogue.version };
    const title = attachment ? "将这段" + sectionName + "标错？" : "将这句对话标错？";
    Alert.alert(title, "会保留原文和回执，之后不再引用或朗读这句及其摘录。引用它的待确认稿将失效，已办理的事不变。", [
      { text: "取消", style: "cancel" },
      { text: "标错", onPress: () => {
        void excludeReply(ref).catch((e: Error) => onError(e.message));
      } },
    ]);
  }
  return (
    <View style={[{ alignSelf: "flex-start", gap: 3 }, wide ? { width: "100%" } : { maxWidth: "96%" }]}>
      <View style={{
        backgroundColor: item.error ? p.errorContainer : wide ? "transparent" : p.surface,
        borderRadius: radius.card,
        borderTopLeftRadius: radius.xs,
        paddingHorizontal: wide ? 4 : space.lg,
        paddingTop: wide ? 2 : space.md,
        paddingBottom: layout.disclosure || onDetail ? space.xs : space.sm,
        gap: 6,
      }}>
        {recordBody && item.sources?.length ? (
          <BriefBody text={body} sources={item.sources} scale={scale} />
        ) : recordBody || callCaption || item.error || item.memoryOnly || excluded || item.dialogue?.quotationOf ? (
          <Text selectable style={{ color: excluded ? p.muted : p.ink, fontSize: 15.5 * scale, lineHeight: 24 * scale }}>{body}</Text>
        ) : (
          <Markdown style={styles} rules={rules} onLinkPress={url => /^https?:\/\//i.test(url)}>{fixCjkEmphasis(body || "…")}</Markdown>
        )}
        {!excluded && item.images?.length ? <ArtworkGallery images={item.images} onSaved={onSaved} onError={onError} /> : null}
        <ReplyEvidence key={version ?? item.id} layout={layout} scale={scale} onDetail={onDetail && (() => onDetail(item))} />
      </View>
      {attachment ? (
        <View style={{ paddingLeft: space.md, paddingVertical: space.xs, gap: 4,
          borderLeftColor: p.accentContainer, borderLeftWidth: 3 }}>
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space.md }}>
              <Pressable accessibilityRole="button" accessibilityState={{ expanded }} hitSlop={6}
                onPress={() => setPassageOpen(expanded ? undefined : version)}
                style={{ flexDirection: "row", alignItems: "center", gap: space.xs, paddingVertical: space.xs }}>
                <Text style={{ fontSize: 13 * scale, color: excluded ? p.error : p.accentText, fontFamily: fonts.bodySemi }}>
                  {expanded ? "收起" : "展开"}{excluded ? sectionName + " · 已标错" : attachment.label}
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
          {expanded ? <Text selectable style={{ fontSize: 15.5 * scale, lineHeight: 22 * scale, color: excluded ? p.muted : p.ink }}>
            {attachment.passage}
          </Text> : null}
        </View>
      ) : null}
      <MessageMeta
        item={item}
        speaking={speaking}
        speakLabel={excluded || attachment ? "朗读记录" : undefined}
        onToggleSpeak={canSpeak ? () => void toggleSpeak() : undefined}
        selections={selections.map(({ label, text, quote }) => ({
          label, onCopy: () => onCopy(text), onQuote: quote && (() => onQuote(quote)),
        }))}
        onExclude={deviceId && item.dialogue?.deviceId === deviceId && !excluded ? markIncorrect : undefined}
      />
    </View>
  );
});
