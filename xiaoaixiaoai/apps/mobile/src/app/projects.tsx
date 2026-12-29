import { useCallback, useState } from "react";
import { Alert, KeyboardAvoidingView, Pressable, ScrollView, View } from "react-native";
import { Button, Searchbar, Text, TextInput } from "react-native-paper";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useHeaderHeight } from "expo-router/react-navigation";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { sameProjectTarget, type Agent, type ProjectLink } from "@xiaoaixiaoai/protocol";
import { allAgents, useLive } from "../lib/store";
import { harnessLook } from "../lib/harness";
import { agentTitle, shortPath } from "../lib/format";
import { awaitingReceipt, inboxSearch, linkedFollow } from "../lib/inbox";
import { loadAssistant, manage, useAssistant } from "../lib/assistant";
import { fonts } from "../theme/tokens";
import { usePalette } from "../theme/theme";
import { HarnessAvatar, PageBackground } from "../components/ui";
import { AskForBrief, Choices, DeskAction } from "../components/Secretary";
import { DiscoveredProjects } from "../components/DiscoveredProjects";
import { useProjectGroups } from "../lib/project-groups";
import { CuteIcon } from "../components/icons";

type Picked = { agent: string; session: string; link?: ProjectLink; original?: Agent };
function Editor({ picked, back }: { picked: Picked; back: () => void }) {
  const { agent, session, link, original } = picked;
  const p = usePalette();
  const live = useLive((s) => allAgents(s.agents).find((x) => x.key === agent && x.sessionKey === session));
  const known = useAssistant((s) => s.projects);
  const device = useLive((s) => s.devices[link?.device ?? original?.deviceId ?? ""]);
  const harness = link?.harness ?? original?.harness;
  const folder = link?.cwd || original?.cwd || link?.where || original?.where;
  const [project, setProject] = useState(link?.project ?? "");
  const [role, setRole] = useState(link?.role ?? "");
  const [goal, setGoal] = useState(link?.goal ?? "");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const stale =
    !live ||
    (!!link && !sameProjectTarget(link, live)) ||
    (!!original &&
      (original.deviceId !== live.deviceId ||
        original.cwd !== live.cwd ||
        original.where !== live.where ||
        original.harness !== live.harness));
  const updated = known.find((x) => x.agent === agent && x.session === session)?.updatedAt !== link?.updatedAt;
  const suggestions = Array.from(new Set(known.map((x) => x.project)));
  async function save(remove = false) {
    if (busy || updated) return;
    setBusy(true);
    setError("");
    try {
      await manage(
        remove && link
          ? { op: "unbind", agent, session, previous: link.updatedAt }
          : {
              op: "bind",
              agent,
              session,
              project: project.trim(),
              role: role.trim(),
              goal: goal.trim(),
              previous: link?.updatedAt,
            },
      );
      back();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }
  return (
    <View style={{ gap: 16 }}>
      <View style={{ gap: 7 }}>
        <Text style={{ fontFamily: fonts.bodyBold, fontSize: 20, color: p.ink }}>
          {link?.title || (original && agentTitle(original)) || "原会话"}
        </Text>
        <Text selectable style={{ color: p.muted, fontSize: 14, lineHeight: 21 }}>
          {[device?.name, harness && harnessLook(harness, false).label, `会话尾号 ${session.slice(-6)}`]
            .filter(Boolean)
            .join(" · ")}
        </Text>
        {folder ? (
          <Text selectable style={{ fontSize: 13, color: p.muted }}>
            {folder}
          </Text>
        ) : null}
      </View>
      {stale || updated ? (
        <Text accessibilityRole="alert" style={{ color: p.error }}>
          {updated ? "分工已在别处更新。请返回再打开。" : "原会话已离线或目录发生变化。请核对后再重新关联。"}
        </Text>
      ) : null}
      <TextInput
        label="项目名"
        placeholder="比如，星图"
        mode="outlined"
        maxLength={48}
        value={project}
        onChangeText={setProject}
      />
      {suggestions.length ? (
        <Choices
          value={project}
          onChange={setProject}
          label="已有项目"
          list={suggestions.map((key) => ({ key, title: key }))}
        />
      ) : null}
      <TextInput
        label="这个会话负责什么"
        placeholder="比如，存档修复"
        mode="outlined"
        maxLength={40}
        value={role}
        onChangeText={setRole}
      />
      <TextInput
        label="目标（选填）"
        placeholder="想等到什么结果"
        maxLength={180}
        multiline
        numberOfLines={2}
        mode="outlined"
        value={goal}
        onChangeText={(v) => setGoal(v.replace(/[\r\n]+/g, " "))}
      />
      <Text style={{ color: p.muted, fontSize: 14, lineHeight: 22 }}>
        告诉我谁负责什么。以后提到这个分工，我就能找到对应的会话。
      </Text>
      {error ? (
        <Text accessibilityRole="alert" style={{ color: p.error }}>
          {error}
        </Text>
      ) : null}
      <Button
        mode="contained"
        buttonColor={p.primary}
        textColor={p.onPrimary}
        loading={busy}
        disabled={busy || stale || updated || !role.trim() || !project.trim()}
        onPress={() => void save()}
        contentStyle={{ minHeight: 48 }}
      >
        {link ? "保存分工" : "关联这个会话"}
      </Button>
      {link ? (
        <Button
          disabled={busy || updated}
          textColor={p.error}
          onPress={() =>
            Alert.alert("解除这个分工？", "原会话会保留。按旧分工安排的跟进和未发稿会停止。", [
              { text: "返回", style: "cancel" },
              { text: "解除关联", onPress: () => void save(true) },
            ])
          }
        >
          解除关联
        </Button>
      ) : null}
      <Button onPress={back} disabled={busy}>
        返回
      </Button>
    </View>
  );
}

export default function Projects() {
  const headerHeight = useHeaderHeight();
  const p = usePalette(),
    insets = useSafeAreaInsets();
  const params = useLocalSearchParams<{ agent?: string; session?: string }>();
  const sessions = useLive((s) => s.agents);
  const agents = allAgents(sessions).filter((a) => a.sessionKey && !a.isShell);
  const devices = useLive((s) => s.devices);
  const links = useAssistant((s) => s.projects);
  const affairs = useAssistant((s) => s.affairs);
  const [picker, setPicker] = useState(false);
  const [search, setSearch] = useState("");
  const [picked, setPicked] = useState<Picked | undefined>(() => {
    if (!params.agent || !params.session) return;
    return {
      agent: params.agent,
      session: params.session,
      link: links.find((l) => l.agent === params.agent && l.session === params.session),
      original: agents.find((a) => a.key === params.agent && a.sessionKey === params.session),
    };
  });
  useFocusEffect(
    useCallback(() => {
      void loadAssistant();
    }, []),
  );
  const discovered = useProjectGroups().filter(g => !g.manual);
  const names = Array.from(new Set(links.map((l) => l.project))).sort();
  const back = () => {
    if (params.agent) return router.back();
    setPicked(undefined);
    setPicker(false);
    setSearch("");
  };
  const candidates = agents.filter(
    (a) =>
      !links.some((l) => l.agent === a.key && l.session === a.sessionKey) &&
      inboxSearch(a, devices[a.deviceId]?.name, undefined, search),
  );
  return (
    <PageBackground>
      <KeyboardAvoidingView style={{ flex: 1 }} behavior="padding" keyboardVerticalOffset={headerHeight}>
        <ScrollView
          key={picked?.session ?? (picker ? "picker" : "list")}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingHorizontal: 18, paddingTop: 16, gap: 18, paddingBottom: insets.bottom + 36 }}
        >
          {picked ? (
            <Editor picked={picked} back={back} />
          ) : picker ? (
            <>
              <View style={{ flexDirection: "row", alignItems: "center" }}>
                <Text style={{ fontFamily: fonts.cute, fontSize: 22, color: p.ink, flex: 1 }}>选一个原会话</Text>
                <Button onPress={back}>返回</Button>
              </View>
              <Searchbar
                placeholder="搜索会话、目录或电脑"
                value={search}
                onChangeText={setSearch}
                placeholderTextColor={p.faint}
              />
              {candidates.length === 0 ? (
                <Text style={{ lineHeight: 22, color: p.muted }}>
                  没找到可关联的会话。请核对电脑是否在线，或在已有分工中修改。
                </Text>
              ) : null}
              <View style={{ backgroundColor: p.surface, borderRadius: 18, overflow: "hidden" }}>
                {candidates.map((a) => (
                  <Pressable
                    key={a.key}
                    onPress={() => setPicked({ agent: a.key, session: a.sessionKey!, original: { ...a } })}
                    accessibilityRole="button"
                    style={({ pressed }) => ({
                      padding: 14,
                      flexDirection: "row",
                      alignItems: "center",
                      gap: 12,
                      backgroundColor: pressed ? p.accentContainer : p.surface,
                      borderBottomWidth: 1,
                      borderColor: p.divider,
                    })}
                  >
                    <HarnessAvatar size={34} harness={a.harness} isShell={false} />
                    <View style={{ flex: 1, gap: 4 }}>
                      <Text numberOfLines={2} style={{ fontSize: 16, color: p.ink }}>
                        {agentTitle(a)}
                      </Text>
                      <Text style={{ fontSize: 13, color: p.muted }}>
                        {[
                          devices[a.deviceId]?.name,
                          harnessLook(a.harness, false).label,
                          shortPath(a.cwd) || a.where,
                          a.sessionKey?.slice(-8),
                        ]
                          .filter(Boolean)
                          .join(" · ")}
                      </Text>
                    </View>
                    <CuteIcon name="plus" color={p.accentText} size={20} />
                  </Pressable>
                ))}
              </View>
            </>
          ) : (
            <>
              <View
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  justifyContent: "space-between",
                  flexWrap: "wrap",
                }}
              >
                <AskForBrief />
                <DeskAction icon="plus" primary label="关联会话" onPress={() => setPicker(true)} />
              </View>
              <DiscoveredProjects groups={discovered} />
              {!names.length && !discovered.length ? (
                <View style={{ gap: 12, paddingTop: 20 }}>
                  <Text style={{ color: p.ink, fontFamily: fonts.cute, fontSize: 24 }}>把分工告诉我吧</Text>
                  <Text style={{ lineHeight: 24, color: p.muted, fontSize: 16 }}>
                    配对后就可以让我看消息、跟进工作。把会话关联到项目后，还可以直接按分工找人。
                  </Text>
                </View>
              ) : null}
              {names.length && discovered.length ? (
                <Text style={{ fontFamily: fonts.bodyBold, color: p.muted }}>手动分工</Text>
              ) : null}
              {names.map((name) => (
                <View key={name} style={{ gap: 8 }}>
                  <Text accessibilityRole="header" style={{ color: p.ink, fontFamily: fonts.bodyBold, fontSize: 19 }}>
                    {name}
                  </Text>
                  <View style={{ borderRadius: 18, overflow: "hidden", backgroundColor: p.surface }}>
                    {links
                      .filter((l) => l.project === name)
                      .map((link) => {
                        const a = agents.find((x) => sameProjectTarget(link, x));
                        const f = a && linkedFollow(a, affairs);
                        const valid = a && devices[a.deviceId]?.online;
                        return (
                          <View
                            key={link.agent + link.session}
                            style={{ padding: 15, gap: 6, borderBottomWidth: 1, borderColor: p.divider }}
                          >
                            <View style={{ flexDirection: "row", alignItems: "center", gap: 10 }}>
                              <HarnessAvatar size={30} harness={link.harness} isShell={false} dim={!valid} />
                              <Text style={{ flex: 1, fontFamily: fonts.bodyBold, fontSize: 16, color: p.ink }}>
                                {link.role}
                              </Text>
                              <Text
                                style={{
                                  color:
                                    !valid || a?.status === "blocked" || f?.state === "decision" ? p.error : p.skyText,
                                }}
                              >
                                {!valid
                                  ? "待核对"
                                  : a?.status === "blocked" || f?.state === "decision"
                                    ? "等你决定"
                                    : f?.state === "paused"
                                      ? "已暂停"
                                      : f
                                        ? awaitingReceipt(f) ? "待核对接收" : "跟进中"
                                        : a?.status === "working"
                                          ? "进行中"
                                          : "已关联"}
                              </Text>
                            </View>
                            {link.goal ? (
                              <Text style={{ fontSize: 15, lineHeight: 22, color: p.ink }}>{link.goal}</Text>
                            ) : null}
                            <Text style={{ color: p.muted, lineHeight: 20 }}>
                              {[devices[link.device]?.name, link.title, shortPath(link.cwd) || link.where]
                                .filter(Boolean)
                                .join(" · ")}
                            </Text>
                            <View style={{ flexDirection: "row", justifyContent: "flex-end", flexWrap: "wrap", gap: 6 }}>
                              <Button
                                compact
                                onPress={() =>
                                  setPicked({ agent: link.agent, session: link.session, original: a, link })
                                }
                              >
                                编辑分工
                              </Button>
                              <Button
                                compact
                                disabled={!valid}
                                onPress={() =>
                                  router.push({
                                    pathname: "/conversation",
                                    params: { agent: link.agent, session: link.session, event: f?.observed ?? "" },
                                  })
                                }
                              >
                                看原话
                              </Button>
                            </View>
                          </View>
                        );
                      })}
                  </View>
                </View>
              ))}
            </>
          )}
        </ScrollView>
      </KeyboardAvoidingView>
    </PageBackground>
  );
}
