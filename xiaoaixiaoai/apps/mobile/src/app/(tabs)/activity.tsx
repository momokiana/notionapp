import { useCallback, useContext, useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { router, useFocusEffect } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { Decisions } from "../../lib/attention";
import { loadAssistant, setActivityWatching } from "../../lib/assistant";
import { activityLink, activityTime, visibleActivity, type Activity } from "../../lib/activity";
import { useActivity } from "../../lib/useActivity";
import { DeskAction, DeskTitle } from "../../components/Secretary";
import { OrbitPage } from "../../components/companion/OrbitPage";
import { SnowSignal } from "../../components/companion/SnowSignal";
import { CuteIcon, type CuteIconName } from "../../components/icons";
import { usePalette } from "../../theme/theme";
import { fonts } from "../../theme/tokens";

const icons: Record<Activity["kind"], CuteIconName> = {
  watch: "working", card: "plane", work: "review", notice: "chat", agenda: "bell",
};

function ActivityRow({ row }: { row: Activity }) {
  const p = usePalette();
  const watch = row.kind === "watch";
  const color = row.waiting || watch ? p.accentText : p.skyText;
  const date = activityTime(row.time);
  if (watch) return (
    <Pressable accessibilityRole="button" onPress={() => router.push(activityLink(row))}
      style={({ pressed }) => ({ marginHorizontal: 14, marginVertical: 10, padding: 18, gap: 9,
        backgroundColor: pressed ? p.accentContainer : p.surface, borderRadius: 23, borderTopLeftRadius: 6 })}>
      <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8 }}>
        <Text style={{ color, fontSize: 14, fontWeight: "600" }}>{row.waiting ? "有件事，等你拿主意" : "托管交接"}</Text>
        <Text style={{ color: p.muted, flexGrow: 1, textAlign: "right", fontSize: 13 }}>{row.label}</Text>
      </View>
      <View style={{ flexDirection: "row", gap: 10, alignItems: "center" }}>
        <Text style={{ color: p.ink, fontSize: 21, lineHeight: 30, flex: 1, fontWeight: "600" }}>{row.title}</Text>
        <CuteIcon name="chevronRight" size={19} color={p.muted} />
      </View>
      {row.decision ? <Text style={{ color: p.ink, fontSize: 17, lineHeight: 26 }}>{row.decision}</Text> : null}
      {row.risk ? <Text style={{ color: p.error, fontSize: 14, fontWeight: "600" }}>{row.risk}</Text> : null}
      {row.note && row.note !== row.decision ? <Text numberOfLines={3} style={{ color: p.muted, fontSize: 15, lineHeight: 23 }}>{row.note}</Text> : null}
      <View style={{ flexDirection: "row", justifyContent: "space-between", flexWrap: "wrap", gap: 6 }}>
        <Text style={{ color: p.muted, fontSize: 13 }}>{date}</Text>
        <Text style={{ color: p.accentText, fontSize: 14 }}>查看经过</Text>
      </View>
    </Pressable>
  );
  return (
    <Pressable accessibilityRole="button" onPress={() => router.push(activityLink(row))}
      style={({ pressed }) => ({ paddingHorizontal: 20, paddingVertical: 14, gap: 14, flexDirection: "row",
        alignItems: "flex-start", backgroundColor: pressed ? p.surface2 : "transparent" })}>
      <View style={{ paddingTop: 3 }}>
        <CuteIcon name={row.waiting ? "alert" : icons[row.kind]} size={20} color={color} strokeWidth={1.9} />
      </View>
      <View style={{ flex: 1, gap: 4 }}>
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 5, alignItems: "center", justifyContent: "space-between" }}>
          <Text style={{ fontSize: 13, color, fontFamily: fonts.bodySemi }}>{row.label}</Text>
          <Text style={{ color: p.muted, fontSize: 12 }}>{date}</Text>
        </View>
        <Text numberOfLines={2} style={{ color: p.ink, fontSize: 17, lineHeight: 24, fontWeight: "500" }}>{row.title}</Text>
        {row.note ? <Text numberOfLines={row.waiting ? undefined : 2} style={{ color: p.muted, fontSize: 15, lineHeight: 22 }}>{row.note}</Text> : null}
      </View>
    </Pressable>
  );
}

export default function ActivityScreen() {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const [filter, setFilter] = useState("all");
  const [showHistory, setShowHistory] = useState(false);
  const [refreshing, setRefreshing] = useState(false);
  const { rows, works, error, loaded, available } = useActivity();
  const decisions = useContext(Decisions);
  const filters = [
    { key: "all", title: "全部" },
    { key: "watch", title: "托管" },
    { key: "work", title: "委托" },
    { key: "agenda", title: "日程" },
    { key: "notice", title: "通知" },
  ];
  const refresh = useCallback(() => {
    setRefreshing(true);
    void loadAssistant().finally(() => setRefreshing(false));
  }, []);
  useFocusEffect(useCallback(() => {
    refresh();
    setActivityWatching(true);
    return () => { setActivityWatching(false); setShowHistory(false); };
  }, [refresh]));
  const past = rows.filter(r => r.history);
  const visible = visibleActivity(rows, filter);
  return (
    <OrbitPage>
      <View style={{ paddingTop: insets.top + 8, paddingHorizontal: 16, gap: 4, paddingBottom: 8 }}>
        <DeskTitle title="动态" right={<>
          <DeskAction label="原会话" icon="chat" onPress={() => router.push("/messages")} />
          <DeskAction label="日程表" icon="bell" onPress={() => router.push("/affairs")} />
        </>} />
        <View accessibilityRole="tablist" style={{ flexDirection: "row", flexWrap: "wrap" }}>
          {filters.map(f => <Pressable key={f.key} accessibilityRole="tab" accessibilityState={{ selected: f.key === filter }}
            onPress={() => setFilter(f.key)}
            style={{ minWidth: 48, flexGrow: 1, alignItems: "center", justifyContent: "center", minHeight: 46, paddingHorizontal: 4 }}>
            <Text style={{ color: filter === f.key ? p.accentText : p.muted, fontSize: 16,
              fontWeight: filter === f.key ? "700" : "400" }}>{f.title}</Text>
            <View style={{ width: 21, height: 3, borderRadius: 2, backgroundColor: filter === f.key ? p.primary : "transparent", marginTop: 5 }} />
          </Pressable>)}
        </View>
      </View>
      <FlatList
        data={visible}
        keyExtractor={row => row.kind + "-" + row.id}
        onRefresh={refresh} refreshing={refreshing}
        style={{ flex: 1 }}
        contentContainerStyle={{ paddingBottom: 40, paddingTop: 6 }}
        ListHeaderComponent={<>
          {error || (!available && loaded) ? (
            <Text accessibilityRole="alert" style={{ padding: 18, color: p.error }}>{error || "连接恢复后才能核对托管和投递记录。"}</Text>
          ) : null}
          {filter === "all" && decisions.size ? (
            <Pressable accessibilityRole="button" onPress={() => router.push("/messages")}
              style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", padding: 18, gap: 12, opacity: pressed ? 0.6 : 1 })}>
              <SnowSignal phase="news" size={44} />
              <Text style={{ flex: 1, fontSize: 16, color: p.ink }}>{decisions.size} 个会话等你决定</Text>
              <CuteIcon name="chevronRight" color={p.accentText} size={18} />
            </Pressable>
          ) : null}
        </>}
        ListFooterComponent={filter === "work" && past.length ? <View style={{ paddingHorizontal: 14 }}>
          <DeskAction label={showHistory ? "收起委托历史" : "查看已结束的委托 · " + past.length}
            icon={showHistory ? "chevronDown" : "chevronRight"} onPress={() => setShowHistory(!showHistory)} />
          {showHistory ? past.map(row => <ActivityRow key={row.id} row={{
            ...row, title: works.find(w => w.id === row.id)?.title ?? row.title,
          }} />) : null}
        </View> : undefined}
        ListEmptyComponent={filter === "work" && past.length ? undefined : <View style={{ alignItems: "center", padding: 36, gap: 14 }}>
          <SnowSignal phase="idle" size={74} />
          <Text style={{ color: p.muted, textAlign: "center", fontSize: 16, lineHeight: 24 }}>
            {refreshing ? "正在同步…" : filter === "watch" ? "还没有可查看的托管记录。睡前把要盯的事交给我吧。"
              : filter === "work" ? "暂无本机可查看的委托或近期回执。" : "这里暂时没有新的记录。"}
          </Text>
        </View>}
        ItemSeparatorComponent={() => <View style={{ marginLeft: 54, marginRight: 20, height: 1, backgroundColor: p.divider }} />}
        renderItem={({ item }) => <ActivityRow row={item} />}
      />
    </OrbitPage>
  );
}
