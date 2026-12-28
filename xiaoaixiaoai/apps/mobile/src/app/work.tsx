import { useCallback, useMemo, useRef, useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { Button, Snackbar, Text } from "react-native-paper";
import { router, useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AssistantItem, AssistantWork, AssistantWorkCommand } from "@xiaoaixiaoai/protocol";
import { AgentReplyDialog } from "../components/AgentReplyDialog";
import { ActionCard } from "../components/companion/ActionCard";
import { OrbitPage } from "../components/companion/OrbitPage";
import { CuteIcon } from "../components/icons";
import { localTime } from "../lib/agenda";
import { controlWork, loadAssistant, useAssistant } from "../lib/assistant";
import { operationLabels, workLabels, workOperations, workRows } from "../lib/assistant-work";
import { useSettings } from "../lib/store";
import { useViewerSends } from "../lib/useViewerSends";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";

export default function WorkScreen() {
  const account = useSettings(s => JSON.stringify([s.server, s.deviceId]));
  return <WorkList key={account} />;
}

function WorkList() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const works = useAssistant(s => s.works);
  const { items, available } = useViewerSends();
  const error = useAssistant(s => s.error);
  const [refreshing, setRefreshing] = useState(true);
  const [toast, setToast] = useState("");
  const [exchange, setExchange] = useState<AssistantItem>();
  const current = exchange && items.find(item => item.id === exchange.id && item.action?.id === exchange.action?.id);
  const [showHistory, setShowHistory] = useState(false);
  const data = useMemo(() => workRows(works, items, showHistory), [works, items, showHistory]);
  const refresh = useCallback(() => {
    setRefreshing(true);
    void loadAssistant().finally(() => setRefreshing(false));
  }, []);
  useFocusEffect(useCallback(() => {
    refresh();
    return () => setShowHistory(false);
  }, [refresh]));
  return (
    <OrbitPage>
      <FlatList
        data={data}
        keyboardShouldPersistTaps="handled"
        onRefresh={refresh}
        refreshing={refreshing}
        contentContainerStyle={{ padding: space.lg, gap: space.sm, paddingBottom: insets.bottom + 36 }}
        keyExtractor={row => row.kind === "work" ? `work-${row.work.id}` : row.kind === "send" ? `send-${row.item.id}` : row.title}
        ListHeaderComponent={
          <View style={{ gap: space.sm }}>
            <Text style={{ color: p.muted, lineHeight: 21 }}>
              这里只列本机委托和近期仍有权查看的本机代发。未列出不代表没发送，接收和回信请逐条核对。
            </Text>
            {!available && !refreshing && !error ? (
              <Text style={{ color: p.muted, lineHeight: 21 }}>暂时无法核对本机代发范围，请连接后刷新。原卡可在聊天里查看。</Text>
            ) : null}
            <Button compact style={{ alignSelf: "flex-start" }} onPress={() => router.navigate("/affairs")}>查看事务与跟进</Button>
            {error ? <Text accessibilityRole="alert" style={{ color: p.error }}>{error} 下拉刷新后再核对。</Text> : null}
          </View>
        }
        ListEmptyComponent={available && !error && !refreshing ? (
          <Text style={{ lineHeight: 22, color: p.muted }}>目前没有可查看的委托或近期代发记录。</Text>
        ) : undefined}
        renderItem={({ item: row }) => {
          if (row.kind === "heading") return (
            <Text accessibilityRole="header" style={{ fontFamily: fonts.bodyBold, fontSize: 17, color: p.ink, marginTop: space.md }}>
              {row.title} · {row.count}
            </Text>
          );
          if (row.kind === "history") return (
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: showHistory }}
              onPress={() => setShowHistory(open => !open)}
              style={{ flexDirection: "row", alignItems: "center", minHeight: 48, gap: space.sm }}>
              <View style={{ flex: 1, gap: 4 }}>
                <Text style={{ fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink }}>{row.title} · {row.count}</Text>
                {showHistory ? (
                  <Text style={{ color: p.muted, lineHeight: 20 }}>这里只记录当时的委托。草稿可能已改动或取消，发送情况请看回执。</Text>
                ) : null}
              </View>
              <Text style={{ color: p.accentText }}>{showHistory ? "收起" : "查看"}</Text>
              <CuteIcon name={showHistory ? "chevronDown" : "chevronRight"} color={p.muted} size={16} />
            </Pressable>
          );
          if (row.kind === "work") return <WorkEntry work={row.work} onError={setToast} />;
          return <ActionCard sharedLinks={false} item={row.item} onView={setExchange} onError={setToast} />;
        }}
      />
      {current ? (
        <AgentReplyDialog item={current} onDismiss={() => setExchange(undefined)} onPrepared={() => {
          setExchange(undefined);
          router.navigate("/");
        }} />
      ) : null}
      <Snackbar visible={!!toast} onDismiss={() => setToast("")}>{toast}</Snackbar>
    </OrbitPage>
  );
}

function WorkEntry({ work, onError }: { work: AssistantWork; onError: (message: string) => void }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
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
