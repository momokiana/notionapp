import { useProjectGroups } from "../lib/project-groups";
import { Decisions, latestObservation } from "../lib/attention";
import { useCallback, useContext, useMemo, useState } from "react";
import { Keyboard, Pressable, SectionList, TextInput, View } from "react-native";
import { Button, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useFocusEffect } from "expo-router";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { sameProjectTarget } from "@xiaoaixiaoai/protocol";
import { OrbitPage } from "../components/companion/OrbitPage";
import { CuteIcon } from "../components/icons";
import { ConversationSheet } from "../components/conversation/ConversationSheet";
import { DeskAction, DeskTitle } from "../components/Secretary";
import { ConnectionBanner } from "../components/agents";
import { usePalette } from "../theme/theme";
import { fonts, space } from "../theme/tokens";
import { allAgents, useLive, useSettings } from "../lib/store";
import { harnessLook } from "../lib/harness";
import { agentTitle, basename } from "../lib/format";
import { useAssistant, loadAssistant } from "../lib/assistant";
import { call } from "../lib/relay";
import {
  conversationId,
  inboxEntry,
  inboxSearch,
  inboxSections,
  messageTime,
  linkedFollow,
  previewKey,
  previewPool,
  sortInbox,
  type InboxEntry,
} from "../lib/inbox";

function Message({ row }: { row: InboxEntry }) {
  const p = usePalette();
  const { a, link, decision, offline, unread, label, anchor, preview, at } = row;
  const device = useLive(s => s.devices[a.deviceId]);
  const title = link ? link.project + " · " + link.role : agentTitle(a);
  const meta = [device?.name, harnessLook(a.harness, false).label, link ? undefined : a.where || basename(a.cwd)]
    .filter(Boolean).join(" · ");
  const line = preview || (offline ? "还没同步到新的原话" : a.sessionKey ? "" : "查看会话详情");
  const state = offline ? "未同步" : row.follow || a.errored ? label : "";
  return (
    <Pressable accessibilityRole="button"
      accessibilityLabel={[unread && "未读", title, label, line, messageTime(at), meta, offline && "未同步"].filter(Boolean).join("，")}
      onPress={() => router.push(a.sessionKey
        ? { pathname: "/conversation", params: { agent: a.key, session: a.sessionKey, event: anchor ?? "" } }
        : { pathname: "/agent/[key]", params: { key: a.key } })}
      style={({ pressed }) => ({
        paddingVertical: 16, paddingHorizontal: decision ? 16 : 4, gap: 7,
        backgroundColor: pressed ? p.accentContainer : decision ? p.surface : "transparent",
        borderRadius: 18, marginBottom: decision ? 6 : 0,
      })}>
      <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 8 }}>
        {unread ? <View style={{ width: 8, height: 8, backgroundColor: p.accentText, borderRadius: 4 }} /> : null}
        <Text numberOfLines={2} style={{ flex: 1, fontSize: 17, lineHeight: 24, color: p.ink, fontWeight: "600" }}>
          {title}
        </Text>
        <Text style={{ fontSize: 13, color: p.muted, fontVariant: ["tabular-nums"] }}>{messageTime(at)}</Text>
      </View>
      {line && line !== title ? (
        <Text numberOfLines={decision ? 3 : 2}
          style={{ color: decision || unread ? p.ink : p.muted, fontSize: decision ? 16 : 15, lineHeight: 23 }}>
          {line}
        </Text>
      ) : null}
      <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
        <Text numberOfLines={1} style={{ flex: 1, color: p.faint, fontSize: 13 }}>{meta}</Text>
        {state ? <Text style={{ color: offline || a.errored ? p.error : p.skyText, fontSize: 13 }}>{state}</Text> : null}
        {decision ? <CuteIcon name="chevronRight" color={p.accentText} size={17} /> : null}
      </View>
    </Pressable>
  );
}

export default function Messages() {
  const p = usePalette(),
    insets = useSafeAreaInsets();
  const [filtering, setFiltering] = useState(false);
  const [sheet, setSheet] = useState<"filters" | "projects">();
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState("all");
  const [project, setProject] = useState("");
  const [focused, setFocused] = useState(false);
  const [limit, setLimit] = useState(12);
  const [refreshing, setRefreshing] = useState(false);
  const sessions = useLive((s) => s.agents);
  const devices = useLive((s) => s.devices);
  const online = useLive((s) => s.link === "online");
  const client = useQueryClient();
  const server = useSettings((s) => s.server);
  const viewer = useSettings((s) => s.deviceId);
  const scope = JSON.stringify([server, viewer]);
  const affairs = useAssistant((s) => s.affairs);
  const items = useAssistant((s) => s.items);
  const links = useAssistant((s) => s.projects);
  const reading = useAssistant((s) => s.reading);
  const hints = useContext(Decisions);
  const pool = useMemo(() => previewPool(3), []);
  useFocusEffect(
    useCallback(() => {
      setFocused(true);
      void loadAssistant();
      return () => setFocused(false);
    }, []),
  );
  const projects = useProjectGroups();
  const selected = projects.find(group => group.id === project);
  const candidates = useMemo(
    () =>
      allAgents(sessions)
        .filter((a) => !a.isShell)
        .flatMap((a) => {
          const link = links.find((l) => sameProjectTarget(l, a));
          const device = devices[a.deviceId];
          if ((selected && !selected.members.some(m => sameProjectTarget(m, a))) || !inboxSearch(a, device?.name, link, query)) return [];
          const follow = linkedFollow(a, affairs);
          const latest = items.findLast(
            (i) => i.agentSessionKey === a.sessionKey && (i.notice?.agent === a.key || i.action?.agent === a.key),
          );
          const read = reading[conversationId(a.key, a.sessionKey)];
          return [
            inboxEntry(
              a,
              follow,
              link,
              latest,
              undefined,
              read,
              !device?.online || !online,
              hints.get(a.key),
            ),
          ];
        })
        .sort(sortInbox),
    [sessions, devices, links, affairs, items, query, reading, selected, online, hints],
  );
  const visible = candidates.slice(0, limit);
  const previews = useQueries({
    queries: visible.map(({ a, offline }, index) => ({
      queryKey: previewKey(scope, a),
      enabled: focused && !offline && !!a.sessionKey,
      queryFn: ({ signal }: { signal: AbortSignal }) =>
        pool(signal, async () => ({
          ...(await call(a.deviceId, "session.events", { agent: a.key, limit: 12 }, 6000)),
          revision: a.updatedAt,
        })),
      staleTime: 15000,
      retry: false as const,
      refetchInterval: focused && index < 12 ? 60000 : (false as const),
    })),
  });
  const rows = candidates
    .map((entry, index) => {
      const res = previews[index];
      if (!res) return entry;
      const { a, follow, link, offline } = entry;
      const latest = items.findLast(
        (i) => i.agentSessionKey === a.sessionKey && (i.notice?.agent === a.key || i.action?.agent === a.key),
      );
      const latestRead = latestObservation(client, server, viewer, a);
      const page = latestRead?.status === "success" ? latestRead.data : undefined;
      const disconnected = offline || latestRead?.status === "error" || !!(page && page.sessionKey !== a.sessionKey);
      return inboxEntry(
        a,
        follow,
        link,
        latest,
        page,
        reading[conversationId(a.key, a.sessionKey)],
        disconnected,
        hints.get(a.key),
        items,
      );
    })
    .sort(sortInbox);
  const options = [
    { key: "all", title: "全部", matches: rows },
    { key: "decision", title: "待决定", matches: rows.filter((r) => r.decision) },
    { key: "unread", title: "未读", matches: rows.filter((r) => r.unread) },
    { key: "follow", title: "跟进中", matches: rows.filter((r) => r.follow && r.follow.state !== "paused") },
  ];
  const data = (options.find((x) => x.key === tab) ?? options[0]!).matches;
  const more = candidates.length > limit;
  const loading = previews.some((q) => q.isFetching);
  const refresh = async () => {
    setRefreshing(true);
    try {
      await Promise.allSettled([
        loadAssistant(),
        ...previews.flatMap((q, i) => (visible[i]?.a.sessionKey && !visible[i]?.offline ? [q.refetch()] : [])),
      ]);
    } finally {
      setRefreshing(false);
    }
  };
  const filterName = options.find(x => x.key === tab && tab !== "all")?.title;
  const filters = [filterName, selected?.title].filter(Boolean).join(" · ");
  const clear = () => { setProject(""); setTab("all"); setQuery(""); setLimit(12); };
  const showFilters = () => { Keyboard.dismiss(); setSheet("filters"); };
  const actions = options.map(({ key, title, matches }) => ({
    label: title + (key !== "all" && matches.length ? "  " + matches.length : ""),
    selected: key === tab, onPress: () => { setTab(key); setLimit(12); },
  }));
  return (
    <OrbitPage>
      <View style={{ paddingTop: insets.top + 6, paddingHorizontal: space.lg, gap: 6 }}>
        <DeskTitle back title="原会话" right={<>
          <DeskAction label={filtering ? "收起搜索" : "搜索和筛选"} icon={filtering ? "close" : "search"} iconOnly
            onPress={() => { setFiltering(v => !v); setQuery(""); setLimit(12); }} />
          <Pressable accessibilityRole="button" accessibilityLabel="管理会话" onPress={() => router.push("/agents")}
            style={({ pressed }) => ({ minHeight: 46, justifyContent: "center", paddingHorizontal: 6, opacity: pressed ? 0.6 : 1 })}>
            <Text style={{ color: p.ink, fontSize: 15 }}>管理会话</Text>
          </Pressable>
        </>} />
        {filtering ? (
          <View style={{ flexDirection: "row", alignItems: "center", gap: 6 }}>
            <TextInput accessibilityLabel="搜索会话" placeholder="搜项目、分工、会话或电脑" autoFocus
              placeholderTextColor={p.faint} returnKeyType="search"
              style={{ flex: 1, minHeight: 46, backgroundColor: p.surface, color: p.ink, fontSize: 15,
                paddingHorizontal: 14, borderColor: p.outline, borderWidth: 1, borderRadius: 16 }}
              value={query} onChangeText={v => { setQuery(v); setLimit(12); }} />
            <DeskAction label="筛选" icon="tune" onPress={showFilters} />
          </View>
        ) : null}
        {filters ? (
          <View style={{ flexDirection: "row", gap: 6, alignItems: "center" }}>
            <Pressable accessibilityRole="button" onPress={showFilters} style={{ flex: 1, minHeight: 44, justifyContent: "center" }}>
              <Text style={{ color: p.accentText }}>只看　{filters}</Text>
            </Pressable>
            <Button compact onPress={clear}>清除</Button>
          </View>
        ) : null}
      </View>
      <ConnectionBanner />
      <SectionList
        sections={inboxSections(data)}
        keyExtractor={x => conversationId(x.a.key, x.a.sessionKey)}
        style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 18, paddingBottom: insets.bottom + 16 }}
        keyboardShouldPersistTaps="handled" keyboardDismissMode="on-drag"
        onRefresh={() => void refresh()} refreshing={refreshing}
        initialNumToRender={10} windowSize={5} stickySectionHeadersEnabled={false}
        onEndReachedThreshold={0.4}
        onEndReached={() => { if (more && !loading && data.length >= limit - 3) setLimit(l => l + 12); }}
        renderSectionHeader={({ section: { title, data } }) => (
          <View style={{ flexDirection: "row", gap: 10, alignItems: "center", paddingTop: 21, paddingBottom: 7 }}>
            <Text accessibilityRole="header" style={{ fontFamily: fonts.cute, fontSize: 21,
              color: data[0]?.decision ? p.accentText : p.ink }}>{title}</Text>
            <Text style={{ color: p.muted, fontSize: 14 }}>{data.length}</Text>
            <View style={{ height: 1, flex: 1, backgroundColor: p.divider }} />
          </View>
        )}
        renderItem={({ item }) => <Message row={item} />}
        ItemSeparatorComponent={() => <View style={{ height: 1, backgroundColor: p.divider }} />}
        ListEmptyComponent={
          <View style={{ paddingVertical: 48, gap: 14, alignItems: "center" }}>
            <Text style={{ color: p.ink, fontSize: 18, textAlign: "center", fontFamily: fonts.cute }}>
              {loading ? "正在核对原话…" : more ? "这批会话里没有匹配的消息"
                : query || selected ? "没找到对应的会话" : tab === "decision" ? "眼下没有事要你决定"
                : tab === "unread" ? "消息都看过了" : tab === "follow" ? "还没有交给我跟进的会话"
                : "连上电脑后，就能在这里看原话"}
            </Text>
            {!loading && !more ? <Button onPress={query || filters ? clear : () => router.push("/devices")}>
              {query || filters ? "查看全部消息" : "查看设备"}
            </Button> : null}
          </View>
        }
        ListFooterComponent={
          <View style={{ paddingTop: 12, alignItems: "center" }}>
            {more ? <Button disabled={loading} onPress={() => setLimit(l => l + 12)}>再核对 12 个会话</Button> : null}
            <DeskAction label="项目分工" icon="grid" onPress={() => router.push("/projects")} />
          </View>
        }
      />
      {sheet === "filters" ? <ConversationSheet title="筛选会话" dismiss={() => setSheet(undefined)}
        actions={[
          ...actions,
          ...(projects.length ? [{ label: selected?.title || "按项目查看", icon: "grid" as const, onPress: () => setSheet("projects") }] : []),
        ]} /> : null}
      {sheet === "projects" ? <ConversationSheet title="选择项目" dismiss={() => setSheet(undefined)}
        actions={[{ id: "", title: "所有项目" }, ...projects].map(({ id, title }) => ({
          label: title, selected: (selected?.id ?? "") === id,
          onPress: () => { setProject(id); setLimit(12); } }))} /> : null}
    </OrbitPage>
  );
}
