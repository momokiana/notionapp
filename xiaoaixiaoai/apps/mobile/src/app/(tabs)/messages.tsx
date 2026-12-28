import { Decisions, latestObservation } from "../../lib/attention";
import { useCallback, useContext, useMemo, useState } from "react";
import { FlatList, Pressable, View } from "react-native";
import { Button, Searchbar, Text } from "react-native-paper";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { router, useFocusEffect } from "expo-router";
import { useQueries, useQueryClient } from "@tanstack/react-query";
import { sameProjectTarget } from "@xiaoaixiaoai/protocol";
import { OrbitPage } from "../../components/companion/OrbitPage";
import { HarnessAvatar } from "../../components/ui";
import { Choices, DeskAction, DeskTitle } from "../../components/Secretary";
import { ConnectionBanner } from "../../components/agents";
import { usePalette } from "../../theme/theme";
import { fonts, space } from "../../theme/tokens";
import { allAgents, useLive, useSettings } from "../../lib/store";
import { harnessLook } from "../../lib/harness";
import { agentTitle, relTime } from "../../lib/format";
import { useAssistant, loadAssistant } from "../../lib/assistant";
import { call } from "../../lib/relay";
import {
  conversationId,
  inboxEntry,
  inboxSearch,
  linkedFollow,
  previewKey,
  previewPool,
  sortInbox,
  type InboxEntry,
} from "../../lib/inbox";

function Message({ row }: { row: InboxEntry }) {
  const p = usePalette();
  const { a, link, decision, offline, unread, label, anchor, preview, at } = row;
  const device = useLive((s) => s.devices[a.deviceId]);
  const title = link ? `${link.project} · ${link.role}` : agentTitle(a);
  const meta = [device?.name, harnessLook(a.harness, false).label, link ? undefined : a.where || a.cwd]
    .filter(Boolean)
    .join(" · ");
  const line = preview || (a.sessionKey ? (offline ? "上次的原话暂时无法同步" : "") : "查看会话详情");
  const accent = decision || a.errored ? p.error : p.skyText;
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={[unread ? "未读" : "", title, label, line, meta].filter(Boolean).join("，")}
      onPress={() =>
        router.push(
          a.sessionKey
            ? { pathname: "/conversation", params: { agent: a.key, session: a.sessionKey, event: anchor ?? "" } }
            : { pathname: "/agent/[key]", params: { key: a.key } },
        )
      }
      style={({ pressed }) => ({
        backgroundColor: pressed ? p.accentContainer : "transparent",
        flexDirection: "row",
        gap: 12,
        paddingHorizontal: 6,
        paddingTop: 15,
        paddingBottom: 13,
        alignItems: "flex-start",
      })}
    >
      <View style={{ paddingTop: 2 }}>
        <HarnessAvatar harness={a.harness} size={38} isShell={false} dim={offline} />
        {unread ? (
          <View
            style={{
              position: "absolute",
              top: 0,
              right: 0,
              width: 12,
              height: 12,
              borderRadius: 6,
              backgroundColor: p.accentText,
              borderWidth: 2,
              borderColor: p.page,
            }}
          />
        ) : null}
      </View>
      <View style={{ flex: 1, gap: 5 }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
          <Text numberOfLines={decision ? 2 : 1} style={{ flex: 1, fontSize: 16, color: p.ink, fontFamily: fonts.bodyBold }}>
            {title}
          </Text>
          {offline || !!at ? (
            <Text style={{ fontSize: 12, color: offline ? p.error : p.faint }}>{offline ? "未同步" : relTime(at)}</Text>
          ) : null}
        </View>
        {line && line !== title ? (
          <Text
            numberOfLines={decision ? 3 : 2}
            style={{ color: decision || unread ? p.ink : p.muted, fontSize: 15, lineHeight: 22 }}
          >
            {line}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", alignItems: "center", gap: 8, flexWrap: "wrap", marginTop: 1 }}>
          {label ? <Text style={{ color: accent, fontSize: 12, fontFamily: fonts.bodySemi }}>{label}</Text> : null}
          <Text numberOfLines={1} style={{ flex: 1, color: p.faint, fontSize: 12 }}>
            {meta}
          </Text>
        </View>
      </View>
    </Pressable>
  );
}

export default function Messages() {
  const p = usePalette(),
    insets = useSafeAreaInsets();
  const [filtering, setFiltering] = useState(false);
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
  const projects = Array.from(new Set(links.map((l) => l.project)));
  const selected = projects.includes(project) ? project : "";
  const candidates = useMemo(
    () =>
      allAgents(sessions)
        .filter((a) => !a.isShell)
        .flatMap((a) => {
          const link = links.find((l) => sameProjectTarget(l, a));
          const device = devices[a.deviceId];
          if ((selected && link?.project !== selected) || !inboxSearch(a, device?.name, link, query)) return [];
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
  return (
    <OrbitPage>
      <View style={{ paddingTop: insets.top + 8, paddingHorizontal: space.lg, gap: 8, paddingBottom: 6 }}>
        <DeskTitle
          title="消息"
          right={
            <>
              <DeskAction label={filtering ? "收起搜索" : "搜索和筛选项目"} icon={filtering ? "close" : "search"} iconOnly onPress={() => setFiltering(v => !v)} />
              <DeskAction label="项目分工" icon="grid" onPress={() => router.push("/projects")} />
              <DeskAction label="会话目录" icon="screens" iconOnly onPress={() => router.push("/agents")} />
            </>
          }
        />
        {filtering || query ? <Searchbar
          placeholder="搜项目、分工、会话或电脑"
          placeholderTextColor={p.faint}
          iconColor={p.muted}
          style={{ backgroundColor: p.surface, height: 48, borderRadius: 17 }}
          inputStyle={{ minHeight: 48, fontSize: 15, color: p.ink }}
          value={query}
          onChangeText={(v) => {
            setQuery(v);
            setLimit(12);
          }}
        /> : null}
        <Choices
          label="消息筛选"
          list={options.map((x) => ({
            key: x.key,
            title: x.title + (x.key !== "all" && x.matches.length ? " " + x.matches.length : ""),
          }))}
          value={tab}
          onChange={setTab}
        />
      </View>
      <ConnectionBanner />
      <FlatList
        data={data}
        keyExtractor={(x) => conversationId(x.a.key, x.a.sessionKey)}
        style={{ marginHorizontal: 12 }}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        onRefresh={() => void refresh()}
        refreshing={refreshing}
        initialNumToRender={7}
        windowSize={4}
        onEndReachedThreshold={0.4}
        onEndReached={() => {
          if (more && !loading && data.length >= limit - 3) setLimit((l) => l + 12);
        }}
        ListHeaderComponent={
          projects.length && (filtering || selected) ? (
            <View style={{ paddingBottom: 8 }}>
              <Choices
                label="按项目查看"
                list={[{ key: "", title: "所有项目" }, ...projects.map((key) => ({ key, title: key }))]}
                value={selected}
                onChange={(v) => {
                  setProject(v);
                  setLimit(12);
                }}
              />
            </View>
          ) : undefined
        }
        ListEmptyComponent={
          <View style={{ padding: 30, gap: 14, alignItems: "center" }}>
            <Text style={{ color: p.ink, fontSize: 17, textAlign: "center", fontFamily: fonts.cute }}>
              {loading
                ? "我在核对原话…"
                : more
                  ? "这批会话里没有匹配的消息"
                  : query
                    ? "没找到对应的会话"
                    : selected && !candidates.length
                      ? "这个项目暂时没有在线会话"
                      : tab === "decision"
                        ? "眼下没有事要你决定"
                        : tab === "unread"
                          ? "这边的消息都看过了"
                          : tab === "follow"
                            ? "还没有交给我跟进的会话"
                            : "连上电脑后，就能在这里看原话"}
            </Text>
            {!loading && !more ? (
              <Button
                onPress={() => {
                  if (query || tab !== "all" || selected) {
                    setQuery("");
                    setTab("all");
                    setProject("");
                  } else router.push("/devices");
                }}
              >
                {query || tab !== "all" || selected ? "查看全部消息" : "查看设备"}
              </Button>
            ) : null}
          </View>
        }
        ListFooterComponent={
          <View style={{ paddingVertical: 10 }}>
            {more ? (
              <Button disabled={loading} onPress={() => setLimit((l) => l + 12)}>
                再核对 12 个会话
              </Button>
            ) : null}
          </View>
        }
        ItemSeparatorComponent={() => (
          <View>
            <View style={{ height: 1, marginLeft: 64, backgroundColor: p.divider }} />
          </View>
        )}
        renderItem={({ item, index }) => (
          <View
            style={{
              borderTopLeftRadius: index === 0 ? 20 : 0,
              borderTopRightRadius: index === 0 ? 20 : 0,
              borderBottomLeftRadius: index === data.length - 1 ? 20 : 0,
              borderBottomRightRadius: index === data.length - 1 ? 20 : 0,
              overflow: "hidden",
            }}
          >
            <Message row={item} />
          </View>
        )}
      />
    </OrbitPage>
  );
}
