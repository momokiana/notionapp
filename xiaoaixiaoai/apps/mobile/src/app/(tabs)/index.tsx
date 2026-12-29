import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { FlatList, KeyboardAvoidingView, Pressable, View } from "react-native";
import { Snackbar, Text } from "react-native-paper";
import * as Clipboard from "expo-clipboard";
import * as Haptics from "expo-haptics";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { GalleryVisible } from "../../components/media";
import { Card, TypingDots } from "../../components/ui";
import { ChatHeader } from "../../components/companion/ChatHeader";
import { OrbitPage } from "../../components/companion/OrbitPage";
import { canReadImage } from "../../../../../packages/protocol/src/artwork-view.ts";
import { acknowledgeImage, useImageDraft } from "../../lib/image-draft";
import { ImageReference } from "../../components/companion/ImageReference";
import { Composer } from "../../components/companion/Composer";
import { Welcome } from "../../components/companion/Welcome";
import { Bubble } from "../../components/companion/Bubble";
import { ConnectionBanner } from "../../components/agents";
import { TimeDividerChip } from "../../components/chat-ui";
import { CallBar, CallScreen } from "../../components/CallScreen";
import { AgentReplyDialog } from "../../components/AgentReplyDialog";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { activityLink } from "../../lib/activity";
import { useWatches } from "../../lib/useActivity";
import { chatFeed, clarificationLabel, currentReplyQuote, toggleHistory, type ChatRow } from "../../lib/chat-presentation";
import { acknowledgeChat, chatSubmission, editChatQuote, editChatText, emptyChatDraft } from "../../lib/chat-draft";
import { formatChatGapLabel, shouldShowTimeDivider } from "../../lib/chat-time";
import { loadAssistant, sendToAssistant, useAssistant } from "../../lib/assistant";
import { stopAssistantSpeech, useChatVoice } from "../../lib/chat-voice";
import { dismissCallMessage, startCall, useVoice } from "../../lib/voice";
import { formatQuotedMessage, type ReplyQuote } from "../../lib/quote";
import { useLive, useSettings } from "../../lib/store";
import { isMockServer } from "../../lib/mock";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

type AssistantRow = ChatRow | { kind: "time"; id: string; ts: number };

export default function AssistantScreen() {
  const account = useSettings((s) => JSON.stringify([s.server, s.deviceId]));
  return <AssistantThread key={account} />;
}

function AssistantThread() {
  const { watches } = useWatches();
  const { watch } = useLocalSearchParams<{ watch?: string }>();
  const discussing = watch && watches.find(w => w.id === watch);
  const clearWatch = () => router.setParams({ watch: undefined });
  const NAME = useAssistant((s) => s.name);
  const p = usePalette();

  const items = useAssistant((s) => s.items);
  const busy = useAssistant((s) => s.busy);
  const busyLabel = useAssistant((s) => s.busyLabel);
  const voice = useAssistant((s) => s.voice);
  const chatVoice = useAssistant((s) => s.chatVoice);

  const loaded = useAssistant((s) => s.loaded);
  const error = useAssistant((s) => s.error);

  const quietUntil = useAssistant((s) => s.quietUntil);
  const welcome = useAssistant((s) => s.profile?.autoMemory === false || s.error ? undefined : s.welcome);

  const speakingItemId = useChatVoice((s) => s.speakingItemId);
  const pttState = useChatVoice((s) => s.pttState);

  const link = useLive((s) => s.link);
  const server = useSettings((s) => s.server);

  const call = useVoice((s) => s.status);
  const callMessage = useVoice((s) => s.message);
  const [draft, setDraft] = useState(emptyChatDraft);
  const image = useImageDraft(s => s.selected);
  const readableImage = useAssistant(s => !!image && canReadImage(image.source, s.grants));
  const [exchange, setExchange] = useState<AssistantItem | null>(null);
  const [expanded, setExpanded] = useState(() => new Set<string>());
  const currentExchange = exchange && items.find(i => i.id === exchange.id && i.agentSessionKey === exchange.agentSessionKey &&
    i.notice?.id === exchange.notice?.id && i.action?.id === exchange.action?.id);
  const [sending, setSending] = useState(false);
  const [pttMode, setPttMode] = useState(false);
  const [toast, setToast] = useState<string | null>(null);

  const [readingHeight, setReadingHeight] = useState(0);
  const [scrollY, setScrollY] = useState(0);

  const [clockNow, setClockNow] = useState(Date.now);
  const list = useRef<FlatList<AssistantRow>>(null);
  const [visibleArt, showArt] = useState(() => new Set<string>());
  const track = useCallback(({ viewableItems }: { viewableItems: { item: AssistantRow }[] }) => {
    showArt(new Set(viewableItems.map(v => v.item.id)));
  }, []);
  const inCall = call === "connecting" || call === "ready";
  const callCapable = voice || isMockServer(server);
  const chatVoiceCapable = chatVoice || isMockServer(server);
  // During a call the chat stays reachable: the call folds into a bar above the composer.
  const [callOpen, setCallOpen] = useState(true);
  const foldCall = useCallback(() => setCallOpen(false), []);

  useEffect(() => {
    if (link === "online" || isMockServer(server)) void loadAssistant();
  }, [link, server]);

  useFocusEffect(
    useCallback(() => {
      setClockNow(Date.now());
    }, []),
  );

  const data = useMemo<AssistantRow[]>(() => {
    const out: AssistantRow[] = [];
    let prevTs: number | undefined;
    for (const row of chatFeed(items, watches, expanded)) {
      if (row.kind === "history") { out.push(row); continue; }
      const { item } = row;
      if (shouldShowTimeDivider(prevTs, item.ts)) {
        out.push({ kind: "time", id: `td-${item.id}`, ts: item.ts });
      }
      prevTs = item.ts;
      out.push(row);
    }
    return out.reverse();
  }, [items, watches, expanded]);

  const atBottom = scrollY < 56;
  const expiresAt = welcome?.expiresAt;
  useEffect(() => {
    // Open requests and the welcome screen share a clock even offline.
    const next = new Date(clockNow);
    next.setHours(next.getHours() + 1, 0, 0, 0);
    const deadlines = items.flatMap(({ clarification: c }) => c?.state === "open" && c.expiresAt !== undefined ? c.expiresAt : []);
    const boundaries = [next.getTime(), quietUntil, expiresAt ?? 0, ...deadlines]
      .filter(t => Number.isSafeInteger(t) && t > clockNow);
    const timer = setTimeout(() => setClockNow(Date.now()), Math.max(0, Math.min(...boundaries) - Date.now()));
    return () => clearTimeout(timer);
  }, [clockNow, quietUntil, expiresAt, items]);
  const send = useCallback(
    async (raw?: string) => {
      const { text: t, quote: activeQuote, submitted } = chatSubmission(draft, raw);
      if (!t.trim() || sending) return;
      if (activeQuote && !currentReplyQuote(activeQuote, useAssistant.getState().items)) {
        setToast("引用已变化或被标错。请重新选择或取消引用后再发送。");
        return;
      }
      const selected = submitted && image ? image : undefined;
      if (selected && (useImageDraft.getState().selected !== selected ||
          !canReadImage(selected.source, useAssistant.getState().grants)))
        return setToast("图片授权已变化，请重新选图或移除引用。");
      if (watch && !discussing) return setToast("暂时不能核对这次托管，请先移除引用或等连接恢复。");
      const context = discussing && { author: "托管约定", text: discussing.goal + (discussing.scope ? "（" + discussing.scope + "）" : "") };
      const line = activeQuote ? formatQuotedMessage(activeQuote, t) : t;
      const payload = context ? formatQuotedMessage(context, line) : line;
      setSending(true);
      try {
        await sendToAssistant(payload, selected?.source);
        acknowledgeImage(selected);
        if (watch) router.setParams({ watch: undefined });
        setDraft((current) => acknowledgeChat(current, submitted));
        list.current?.scrollToOffset({ offset: 0, animated: true });
      } catch (e) {
        setToast((e as Error).message);
      } finally {
        setSending(false);
      }
    },
    [draft, sending, watch, discussing, image],
  );

  const copyText = useCallback((value: string) => {
    Haptics.selectionAsync().catch(() => undefined);
    void Clipboard.setStringAsync(value, { android: { isSensitive: true } }).then(() => setToast("已复制"));
  }, []);

  const quoteItem = useCallback((q: ReplyQuote) => {
    setPttMode(false);
    setDraft((current) => editChatQuote(current, q));
  }, []);

  async function call_() {
    stopAssistantSpeech();
    setCallOpen(true);
    const err = await startCall();
    if (err) setToast(err);
  }

  return (
    <OrbitPage>
      <ChatHeader
        readingHeight={readingHeight}
        latest={data[0]?.kind === "item" ? data[0].item : undefined}
        speaking={!!speakingItemId}
        pttState={pttState}
        quiet={quietUntil > clockNow}
        inCall={inCall}
        onError={setToast}
        watching={watches.filter(s => !s.legacyReceiptOnly && !s.endedAt && s.expiresAt > clockNow).length}
        onCall={callCapable && !inCall && pttState === "idle" ? () => void call_() : undefined}
      />
      {error ? (
        <Card flat style={{ marginHorizontal: space.lg, padding: space.md, backgroundColor: p.errorContainer }}>
          <Text style={{ color: p.error, fontSize: 13.5 }}>{error}</Text>
        </Card>
      ) : null}

      <ConnectionBanner />
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding">
        {/* The welcome sits outside the inverted list: inverted lists flip their empty view differently per platform. */}
        {loaded && !data.length && !busy ? (
          <Welcome quiet={quietUntil > clockNow} now={clockNow} cue={link === "online" || isMockServer(server) ? welcome : undefined} />
        ) : (
          <View style={{ flex: 1 }} onLayout={e => setReadingHeight(e.nativeEvent.layout.height)}>
            <FlatList
              ref={list}
              onViewableItemsChanged={track}
              data={data}
              inverted
              keyExtractor={(it) => it.id}
              keyboardShouldPersistTaps="handled"
              onScroll={(e) => setScrollY(e.nativeEvent.contentOffset.y)}
              scrollEventThrottle={64}
              contentContainerStyle={{ paddingHorizontal: space.lg, paddingVertical: space.md, gap: space.md, flexGrow: 1 }}
              renderItem={({ item }) =>
                item.kind === "time" ? (
                  <TimeDividerChip label={formatChatGapLabel(item.ts)} />
                ) : item.kind === "history" ? (
                  <Pressable accessibilityRole="button" accessibilityState={{ expanded: item.expanded }}
                    onPress={() => setExpanded(current => toggleHistory(current, item.id))}
                    style={{ alignSelf: "center", minHeight: 44, alignItems: "center", flexDirection: "row", gap: 5 }}>
                    <Text style={{ color: p.accentText, fontFamily: fonts.bodySemi, fontSize: 13 }}>{item.label}</Text>
                    <MaterialCommunityIcons name={item.expanded ? "chevron-up" : "chevron-down"} color={p.accentText} size={16} />
                  </Pressable>
                ) : (
                  <GalleryVisible.Provider value={visibleArt.has(item.id)}>
                  <Bubble
                    item={item.item}
                    clarification={item.item.clarification && clarificationLabel(item.item.clarification, clockNow)}
                    sharedLinks={item.sharedLinks}
                    onView={setExchange}
                    watch={item.watch}
                    onDetail={item.watch ? () => router.push(activityLink({ kind: "watch", id: item.watch!.id })) : undefined}
                    assistantName={NAME}
                    voice={chatVoiceCapable}
                    speakingId={speakingItemId}
                    onCopy={copyText}
                    onQuote={quoteItem}
                    onSaved={setToast}
                    onError={setToast}
                  />
                  </GalleryVisible.Provider>
                )
              }
              ListHeaderComponent={busy ? <Thinking label={busyLabel} /> : undefined}
            />
            {!atBottom && data.length ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel="回到最新消息"
                onPress={() => list.current?.scrollToOffset({ offset: 0, animated: true })}
                style={({ pressed }) => ({
                  position: "absolute",
                  right: space.lg,
                  bottom: space.sm,
                  flexDirection: "row",
                  alignItems: "center",
                  gap: 4,
                  minHeight: 46,
                  paddingHorizontal: space.md,
                  borderRadius: radius.pill,
                  backgroundColor: pressed ? p.surface3 : p.surface,
                  borderWidth: 1,
                  borderColor: p.divider,
                  shadowColor: p.shadow,
                  shadowOpacity: p.dark ? 0 : 0.16,
                  shadowRadius: 8,
                  shadowOffset: { width: 0, height: 3 },
                  elevation: p.dark ? 0 : 3,
                })}
              >
                <MaterialCommunityIcons name="arrow-collapse-down" size={16} color={p.accentText} />
                <Text style={{ fontSize: 12.5, fontFamily: fonts.bodyBold, color: p.accentText }}>回最新</Text>
              </Pressable>
            ) : null}
          </View>
        )}

        {inCall && !callOpen ? <CallBar name={NAME} onExpand={() => setCallOpen(true)} /> : null}
        {watch ? <View style={{ marginHorizontal: 16, paddingLeft: 12, gap: 8, flexDirection: "row", alignItems: "center",
          borderLeftWidth: 3, borderColor: p.primary }}>
          <Text numberOfLines={2} style={{ flex: 1, color: p.ink }}>{discussing ? "聊聊这件事 · " + discussing.goal : "交接记录暂时无法核对"}</Text>
          <Pressable accessibilityRole="button" accessibilityLabel="移除托管引用" style={{ padding: 12 }} onPress={clearWatch}>
            <MaterialCommunityIcons name="close" size={20} color={p.muted} />
          </Pressable>
        </View> : null}
        {image ? <ImageReference image={image} ready={readableImage} /> : null}
        <Composer
          text={draft.text}
          onText={(text) => setDraft((current) => editChatText(current, text))}
          quote={draft.quote && !currentReplyQuote(draft.quote, items)
            ? { author: "引用已失效", text: "请重新选择或取消引用" } : draft.quote}
          onClearQuote={() => setDraft((current) => editChatQuote(current, null))}
          onSend={() => void send()}
          sending={sending}
          chatVoice={chatVoiceCapable && !image}
          inCall={inCall}
          pttMode={!image && pttMode}
          onTogglePtt={() => setPttMode((v) => !v)}
          pttState={pttState}
          onToast={setToast}
        />
      </KeyboardAvoidingView>

      {inCall && callOpen ? <CallScreen name={NAME} onMinimize={foldCall} /> : null}
      {currentExchange ? (
        <AgentReplyDialog
          item={currentExchange}
          onDismiss={() => setExchange(null)}
          onPrepared={() => {
            setExchange(null);
            list.current?.scrollToOffset({ offset: 0, animated: true });
          }}
        />
      ) : null}

      <Snackbar
        visible={!!toast || !!callMessage}
        onDismiss={() => (toast ? setToast(null) : dismissCallMessage())}
        duration={3000}
        wrapperStyle={{ bottom: 90 }}
      >
        {toast ?? callMessage ?? ""}
      </Snackbar>
    </OrbitPage>
  );
}

/** The assistant is replying: a small bubble on her side of the chat with typing dots, like the agent chat's working pill. */
function Thinking({ label }: { label: string | null }) {
  const NAME = useAssistant((s) => s.name);
  const p = usePalette();
  // The dots stand in for the old trailing "…".
  const text = label && label !== "在想" ? `${NAME}正在处理${label}` : `${NAME}在想`;
  return (
    <View
      accessibilityLiveRegion="polite"
      accessibilityLabel={text}
      style={{
        alignSelf: "flex-start",
        maxWidth: "92%",
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        backgroundColor: p.reply,
        borderRadius: radius.card,
        borderBottomLeftRadius: 6,
        paddingLeft: space.md + 2,
        paddingRight: space.md,
        paddingVertical: 9,
      }}
    >
      <TypingDots color={p.primary} size={7} />
      <Text numberOfLines={1} style={{ flexShrink: 1, color: p.muted, fontSize: 13.5, fontFamily: fonts.bodySemi }}>
        {text}
      </Text>
    </View>
  );
}
