import { useCallback, useRef, useState } from "react";
import { ScrollView, Pressable, View } from "react-native";
import { Button, Snackbar, Text } from "react-native-paper";
import { router, useFocusEffect, useLocalSearchParams, Stack } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AssistantItem, AssistantWork, AssistantWorkCommand } from "@xiaoaixiaoai/protocol";
import { AgentReplyDialog } from "../components/AgentReplyDialog";
import { ActionCard } from "../components/companion/ActionCard";
import { OrbitPage } from "../components/companion/OrbitPage";
import { CuteIcon } from "../components/icons";
import { localTime } from "../lib/agenda";
import { controlWork, loadAssistant } from "../lib/assistant";
import { operationLabels, workLabels, workOperations } from "../lib/assistant-work";
import { useSettings } from "../lib/store";
import { updatedDecision } from "../lib/activity";
import { useActivity } from "../lib/useActivity";
import { WatchStory } from "../components/companion/WatchStory";
import { NoticeBubble } from "../components/notice";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export default function ProgressScreen() {
  const account = useSettings(s => JSON.stringify([s.server, s.deviceId]));
  const { kind, id } = useLocalSearchParams<{kind: string; id: string}>();
  return <Progress key={JSON.stringify([account, kind, id])} id={id} kind={kind} />;
}

function Progress({ id, kind }: { id: string; kind: string }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { now, rows, items, watches, works, loaded, error } = useActivity();
  const [toast, setToast] = useState("");
  const [exchange, setExchange] = useState<AssistantItem>();
  useFocusEffect(useCallback(() => {
    void loadAssistant();
    return undefined;
  }, []));
  // Resolve the reference again on each snapshot. The route carries no content.
  const entry = rows.find(x => x.id === id && x.kind === kind);
  const watch = entry?.kind === "watch" && watches.find(s => s.id === id);
  const work = entry?.kind === "work" && works.find(w => w.id === id);
  const item = (entry?.kind === "card" || entry?.kind === "notice") && items.find(i => i.id === id);
  const current = exchange && entry && items.find(i => i.id === exchange.id && i.action?.id === exchange.action?.id);
  const news = watch ? items.filter(i => i.notice && !i.notice.handover && !updatedDecision(i, watch) && i.supervisionId === watch.id && !watch.historyOnly).reverse() : [];
  const linked = watch && !watch.historyOnly ? items.filter(i => i.action?.supervisionId === watch.id) : [];
  return (
    <OrbitPage>
      <Stack.Screen options={{ title: watch ? "托管详情" : work ? "委托详情" : item && item.notice ? "通知" : "事情经过" }} />
      <ScrollView contentContainerStyle={{ padding: space.lg, paddingBottom: insets.bottom + 36, gap: 16 }}>
        {error ? <Text accessibilityRole="alert" style={{ color: p.error }}>{error}</Text> : null}
        {!entry ? <View style={{ gap: 12 }}>
          <Text style={{ color: p.muted, fontSize: 16, lineHeight: 24 }}>{loaded ? "当前无法核对这条记录。请检查电脑连接和查看权限。" : "正在同步…"}</Text>
          <Button onPress={() => void loadAssistant()}>重新核对</Button>
        </View> : null}
        {watch ? <WatchStory watch={watch} now={now} onError={setToast} /> : null}
        {work ? <WorkEntry work={work} onError={setToast} /> : null}
        {item && item.notice ? <NoticeBubble item={item} onView={setExchange} onError={setToast} /> : null}
        {item && item.action ? <ActionCard item={item} sharedLinks={false} onView={setExchange} onError={setToast} /> : null}
        {news.length ? <Text accessibilityRole="header" style={{ color: p.ink, fontSize: 18, fontWeight: "600" }}>值守时的通知</Text> : null}
        {news.map(i => <NoticeBubble key={i.id} item={i} onView={setExchange} onError={setToast} />)}
        {linked.length ? <Text accessibilityRole="header" style={{ color: p.ink, fontSize: 18, fontWeight: "600" }}>跟进与回执</Text> : null}
        {linked.map(i => <ActionCard key={i.id} item={i} sharedLinks={false} onView={setExchange} onError={setToast} />)}
      </ScrollView>
      {current ? <AgentReplyDialog item={current} onDismiss={() => setExchange(undefined)} onPrepared={() => {
        setExchange(undefined);
        router.navigate("/");
      }} /> : null}
      <Snackbar visible={!!toast} onDismiss={() => setToast("")}>{toast}</Snackbar>
    </OrbitPage>
  );
}

function WorkEntry({ work, onError }: { work: AssistantWork; onError: (message: string) => void }) {
  const p = usePalette();
  const [open, setOpen] = useState(true);
  const [pending, setPending] = useState<AssistantWorkCommand["op"]>();
  const [review, setReview] = useState<AssistantWorkCommand>();
  const lock = useRef(false);
  const confirm = review?.version === work.version && review.id === work.id ? review.op : undefined;
  const operations = workOperations(work.state);
  const expandable = !!operations.length || !!work.details?.length;
  async function act(op: AssistantWorkCommand["op"]) {
    if (lock.current) return;
    if ((op === "cancel" || (op === "resume" && work.verify)) && confirm !== op) {
      setReview({ id: work.id, version: work.version, op });
      return;
    }
    lock.current = true;
    setPending(op);
    try {
      await controlWork({ id: work.id, version: work.version, op });
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setPending(undefined);
      setReview(undefined);
      lock.current = false;
    }
  }
  return (
    <View style={{ backgroundColor: p.surface, borderRadius: radius.card, paddingHorizontal: space.md, paddingVertical: space.xs }}>
      <Pressable
        accessibilityRole={expandable ? "button" : "text"}
        accessibilityState={{ expanded: open }}
        disabled={!expandable}
        onPress={() => { setOpen(!open); setReview(undefined); }}
        style={{ flexDirection: "row", minHeight: 60, alignItems: "center", gap: space.sm, paddingVertical: space.sm }}
      >
        <View style={{ flex: 1, gap: 4 }}>
          <Text numberOfLines={open || !expandable ? undefined : 2} style={{ color: p.ink, fontFamily: fonts.bodySemi, fontSize: 16, lineHeight: 22 }}>
            {work.title}
          </Text>
          <Text accessibilityLiveRegion="polite" style={{ color: operations.length ? p.accentText : p.muted, fontSize: 13 }}>
            {workLabels[work.state]}{work.verify ? " · 需核对" : ""} · {localTime(work.updatedAt)} 更新
          </Text>
        </View>
        {expandable ? <CuteIcon name={open ? "chevronDown" : "chevronRight"} color={p.muted} size={16} /> : null}
      </Pressable>
      {open ? (
        <View style={{ gap: space.sm, paddingBottom: space.sm }}>
          {work.details?.map((line, index) => (
            <Text key={index} selectable style={{ color: p.muted, fontSize: 14, lineHeight: 21 }}>{line}</Text>
          ))}
          {confirm ? <Text style={{ color: p.error }}>{confirm === "resume"
            ? "上次操作可能已经生效。请先核对事务或原会话，避免重复办理。"
            : "取消这件委托？已保存的事务和草稿会保留。"}</Text> : null}
          {operations.length ? (
            <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
              {confirm ? <Button compact disabled={!!pending} onPress={() => setReview(undefined)}>先不改</Button> : null}
              {operations.map(op => !confirm || op === confirm ? (
                <Button key={op} compact disabled={!!pending} loading={pending === op}
                  textColor={op === "cancel" ? p.error : p.accentText} onPress={() => void act(op)}>
                  {confirm === "resume" ? "已核对，恢复委托" : confirm ? "确认取消" : operationLabels[op]}
                </Button>
              ) : null)}
            </View>
          ) : null}
        </View>
      ) : null}
    </View>
  );
}
