import { useCallback, useRef, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { Button, Text } from "react-native-paper";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { Affair, AffairCommand } from "@xiaoaixiaoai/protocol";
import { OrbitPage } from "../../components/companion/OrbitPage";
import { AgendaEntry } from "../../components/affairs/AgendaEntry";
import { AppointmentEditor, type EditorTarget } from "../../components/affairs/AppointmentEditor";
import { RemindersSheet } from "../../components/reminders";
import { CuteIcon } from "../../components/icons";
import { DeskTitle, DeskAction } from "../../components/Secretary";
import { usePalette } from "../../theme/theme";
import { fonts, space } from "../../theme/tokens";
import { loadAssistant, manage, useAssistant } from "../../lib/assistant";
import { useSettings } from "../../lib/store";
import { isMockServer } from "../../lib/mock";
import { alertsSupported, useAlerts } from "../../lib/alerts";
import { agenda, openAffair, shortTime } from "../../lib/agenda";

export default function Affairs() {
  const { affair } = useLocalSearchParams<{ affair?: string }>();
  const selected = typeof affair === "string" ? affair : "";
  const account = useSettings((s) => JSON.stringify([s.server, s.deviceId, selected]));
  return <AgendaView key={account} selected={selected} />;
}
function AgendaView({ selected }: { selected: string }) {
  const p = usePalette(),
    insets = useSafeAreaInsets();
  const { affairs, reminders, supervisions, name, quietUntil, briefing, timeZone } = useAssistant();
  const alerts = useAlerts();
  const server = useSettings((s) => s.server);
  const on = useSettings((s) => s.alertsOn);
  const followAlerts = useSettings((s) => s.alertFollow);
  const alertsHint = !on
    ? "手机通知已关"
    : !alerts.notificationsAllowed
      ? "系统通知未开"
      : !followAlerts && (briefing || affairs.some((a) => a.agent && openAffair(a)))
        ? "未开启回信与简报通知，更新会留在聊天里"
        : "";
  const [sheet, setSheet] = useState(false);
  const [edit, setEdit] = useState<EditorTarget>();
  const lock = useRef(false);
  const [error, setError] = useState(""),
    [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(selected);
  const [showHistory, setShowHistory] = useState(false);
  const [now, setNow] = useState(() => Date.now());
  useFocusEffect(
    useCallback(() => {
      setNow(Date.now());
      void loadAssistant();
      const timer = setInterval(() => setNow(Date.now()), 30000);
      return () => clearInterval(timer);
    }, []),
  );
  const entries: Affair[] = [
    ...affairs,
    ...reminders
      .filter((r) => !r.agent && r.dueAt && !affairs.some((a) => a.id === r.id))
      .map((r) => ({ ...r, kind: "reminder" as const, state: "waiting" as const })),
  ];
  const fromNotice = entries.find((a) => a.id === selected);
  const groups = agenda(
    entries.filter((a) => a !== fromNotice),
    now,
  );
  if (fromNotice) groups.unshift({ title: "刚才的约定", items: [fromNotice] });
  const quiet = quietUntil > now;
  const act = async (command: AffairCommand) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await manage(command);
      setEdit(undefined);
      setNow(Date.now());
      if (selected && "id" in command && command.id === selected) router.setParams({ affair: "" });
    } catch (e) {
      setError((e as Error).message);
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  const open = (target: EditorTarget) => {
    if (lock.current) return;
    setError("");
    setEdit(target);
  };
  const close = () => {
    if (!busy) {
      setEdit(undefined);
      setError("");
    }
  };
  const active = entries.filter(openAffair).length;
  return (
    <OrbitPage>
      <ScrollView
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={{ padding: space.lg, paddingTop: insets.top + 8, gap: 14, paddingBottom: 44 }}
      >
        <DeskTitle
          title="事务"
          right={
            <>
              <DeskAction icon="wallet" label="记账" onPress={() => router.push("/ledger")} />
              <DeskAction icon="plus" label="新建" primary onPress={() => open("new")} />
            </>
          }
        />
        <View
          style={{
            flexDirection: "row",
            alignItems: "center",
            justifyContent: "space-between",
            flexWrap: "wrap",
            paddingBottom: 4,
            borderBottomWidth: 1,
            borderColor: p.divider,
          }}
        >
          <DeskAction
            icon="review"
            label={briefing ? "每天 " + briefing.time + " 简报" : "每日简报"}
            onPress={() => open("brief")}
          />
          <DeskAction
            icon={quiet ? "volume" : "volumeOff"}
            label={quiet ? "恢复工作消息" : "安静两小时"}
            disabled={busy}
            onPress={() => void act({ op: "quiet", until: quiet ? 0 : Date.now() + 7200000 })}
          />
        </View>
        {quiet ? (
          <Text style={{ fontSize: 14, lineHeight: 21, color: p.muted }}>
            普通进展我先收着，{shortTime(quietUntil, now)} 再一起看。待决定的问题和约好的提醒照常送到。
          </Text>
        ) : null}
        {briefing ? (
          <Text style={{ color: p.muted, fontSize: 13 }}>
            每天按{briefing.zone === "Asia/Shanghai" ? "北京时间" : briefing.zone}汇总分工项目和跟进。静音时顺延。
          </Text>
        ) : null}
        {alertsSupported && !!alertsHint && !isMockServer(server) ? (
          <Pressable
            accessibilityRole="button"
            onPress={() => router.push("/settings")}
            style={{ minHeight: 42, justifyContent: "center" }}
          >
            <Text style={{ color: p.accentText, lineHeight: 21 }}>
              {alertsHint}
              {!on || !alerts.notificationsAllowed ? "，提醒会留在聊天里" : ""}。去设置
            </Text>
          </Pressable>
        ) : null}
        {error && !edit ? (
          <Text style={{ color: p.error }} accessibilityRole="alert">
            {error}
          </Text>
        ) : null}
        {!active && !fromNotice ? (
          <View style={{ paddingVertical: 20, gap: 8 }}>
            <Text style={{ fontFamily: fonts.cute, fontSize: 23, color: p.ink }}>今天，给自己留点空吧</Text>
            <Text style={{ color: p.muted, fontSize: 15, lineHeight: 22 }}>
              这一页先空着，等你想写点什么。
            </Text>
          </View>
        ) : null}
        {groups.map(({ title, items }) => {
          const history = title === "已结束";
          return (
            <View key={title} style={{ gap: 9 }}>
              <Pressable
                disabled={!history}
                accessibilityRole={history ? "button" : "header"}
                onPress={() => setShowHistory((v) => !v)}
                style={{ flexDirection: "row", alignItems: "center", gap: 9, minHeight: history ? 46 : 28 }}
              >
                <Text
                  style={{ fontSize: 18, fontFamily: fonts.bodyBold, color: title === "等你决定" ? p.error : p.ink }}
                >
                  {title}
                </Text>
                {title === "刚才的约定" ? (
                  <Button compact onPress={() => router.setParams({ affair: "" })}>
                    返回全部
                  </Button>
                ) : (
                  <Text style={{ fontSize: 14, color: p.muted }}>{items.length}</Text>
                )}
                {history ? (
                  <CuteIcon name={showHistory ? "chevronDown" : "chevronRight"} color={p.faint} size={17} />
                ) : null}
              </Pressable>
              {!history || showHistory ? (
                <View style={{ paddingHorizontal: 2 }}>
                  {items.map((a, i) => (
                    <View key={a.id}>
                      {i > 0 ? (
                        <View style={{ marginLeft: 46, marginRight: 12, height: 1, backgroundColor: p.divider }} />
                      ) : null}
                      <AgendaEntry
                        a={a}
                        now={now}
                        busy={busy}
                        act={(c) => void act(c)}
                        edit={() => open(a)}
                        expanded={expanded === a.id}
                        onToggle={() => setExpanded((v) => (v === a.id ? "" : a.id))}
                      />
                    </View>
                  ))}
                </View>
              ) : null}
            </View>
          );
        })}
        <View
          style={{
            flexDirection: "row",
            flexWrap: "wrap",
            justifyContent: "space-between",
            borderTopWidth: 1,
            borderColor: p.divider,
            paddingTop: 10,
          }}
        >
          <DeskAction icon="grid" label="项目分工" onPress={() => router.push("/projects")} />
          <DeskAction icon="bell" label="提醒与托管" onPress={() => setSheet(true)} />
        </View>
      </ScrollView>
      <RemindersSheet
        visible={sheet}
        name={name}
        reminders={reminders}
        supervisions={supervisions}
        onDismiss={() => setSheet(false)}
      />
      {edit ? (
        <AppointmentEditor edit={edit} now={now} busy={busy} error={error} act={act} close={close}
          current={typeof edit === "object" ? entries.find(a => a.id === edit.id) : undefined}
          briefing={briefing} timeZone={timeZone} />
      ) : null}
    </OrbitPage>
  );
}
