import { useCallback, useRef, useState, type ComponentRef } from "react";
import { Keyboard, KeyboardAvoidingView, Pressable, ScrollView, TextInput, useWindowDimensions, View } from "react-native";
import { Text } from "react-native-paper";
import { router, useFocusEffect, useLocalSearchParams } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import type { AffairCommand } from "@xiaoaixiaoai/protocol";
import { OrbitPage } from "../components/companion/OrbitPage";
import { PixelAemeath } from "../components/companion/PixelAemeath";
import { AgendaEntry } from "../components/affairs/AgendaEntry";
import { AppointmentEditor, type EditorTarget } from "../components/affairs/AppointmentEditor";
import { RemindersSheet } from "../components/reminders";
import { CuteIcon } from "../components/icons";
import { DeskTitle, DeskAction } from "../components/Secretary";
import { usePalette } from "../theme/theme";
import { fonts, radius, space } from "../theme/tokens";
import { loadAssistant, manage, useAssistant } from "../lib/assistant";
import { useSettings } from "../lib/store";
import { isMockServer } from "../lib/mock";
import { alertsSupported, useAlerts } from "../lib/alerts";
import { daybook, newEntry, openAffair, shortTime } from "../lib/agenda";

export default function Affairs() {
  const { affair } = useLocalSearchParams<{ affair?: string }>();
  const selected = typeof affair === "string" ? affair : "";
  const account = useSettings((s) => JSON.stringify([s.server, s.deviceId, selected]));
  return <AgendaView key={account} selected={selected} />;
}

function AgendaView({ selected }: { selected: string }) {
  const p = usePalette();
  const insets = useSafeAreaInsets();
  const { width, fontScale } = useWindowDimensions();
  const { affairs, reminders, name, quietUntil, briefing, timeZone, supervisions, loaded, error: loadError } = useAssistant();
  const alerts = useAlerts();
  const server = useSettings((s) => s.server);
  const on = useSettings((s) => s.alertsOn);
  const followAlerts = useSettings((s) => s.alertFollow);
  const alertsHint = !on
    ? "手机通知已关，提醒会留在动态里"
    : !alerts.notificationsAllowed
      ? "系统通知未开，提醒会留在动态里"
      : !followAlerts && (briefing || affairs.some((a) => a.agent && openAffair(a)))
        ? "未开启回信与简报通知，更新会留在动态里"
        : "";
  const [sheet, setSheet] = useState(false);
  const [options, setOptions] = useState(false);
  const [edit, setEdit] = useState<EditorTarget>();
  const [draft, setDraft] = useState("");
  const lock = useRef(false);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [expanded, setExpanded] = useState(selected);
  const [unfold, setUnfold] = useState("");
  const [now, setNow] = useState(() => Date.now());
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  useFocusEffect(
    useCallback(() => {
      setNow(Date.now());
      void loadAssistant();
      const timer = setInterval(() => setNow(Date.now()), 30000);
      return () => clearInterval(timer);
    }, []),
  );
  const { sections, records, date, focus, hint: schedule } = daybook(affairs, reminders, now, selected);
  const quiet = quietUntil > now;
  const act = async (command: AffairCommand) => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    setError("");
    try {
      await manage(command);
      if (command.op === "create") {
        setDraft("");
        setOptions(false);
        Keyboard.dismiss();
        const later = command.dueAt && command.dueAt >= new Date().setHours(24, 0, 0, 0);
        setUnfold(later ? "之后" : "");
        scroll.current?.scrollTo({ y: 0, animated: false });
      }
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
    Keyboard.dismiss();
    setNow(Date.now());
    setError("");
    setEdit(target);
  };
  const close = () => {
    if (!lock.current) {
      setEdit(undefined);
      setError("");
    }
  };
  const saveNote = () => {
    if (draft.trim()) void act(newEntry(draft, "", Date.now()));
  };
  const hint = { fontSize: 14, lineHeight: 21, color: p.muted };
  return (
    <OrbitPage>
      <KeyboardAvoidingView behavior="padding" style={{ flex: 1 }}>
        <ScrollView
          ref={scroll}
          keyboardShouldPersistTaps="handled"
          contentContainerStyle={{ paddingTop: insets.top + 8, flexGrow: 1 }}
        >
          <View style={{ paddingHorizontal: space.lg }}>
            <DeskTitle back title="今日安排" right={
              <>
                <DeskAction icon="wallet" label="账本" iconOnly={width < 360 * fontScale} onPress={() => router.push("/ledger")} />
                <DeskAction icon={options ? "close" : "tune"} iconOnly
                  label={options ? "收起日程设置" : "日程设置"} onPress={() => setOptions(v => !v)} />
              </>
            } />
            {options ? (
              <View style={{ gap: 6, paddingVertical: 12 }}>
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between" }}>
                  <DeskAction icon="review" label={briefing ? "简报 " + briefing.time : "每日简报"}
                    onPress={() => open("brief")} />
                  {!quiet && <DeskAction icon="volumeOff" label="安静两小时"
                    disabled={busy} onPress={() => void act({ op: "quiet", until: Date.now() + 7200000 })} />}
                </View>
                {!quiet ? (
                  <Text style={hint}>
                    {supervisions.some(s => !s.grants?.release) ? "正在替你值守。" : ""}
                    开启安静模式会暂停托管巡查和普通工作消息。约好的提醒照常。
                  </Text>
                ) : null}
                {briefing ? (
                  <Text style={hint}>每天按{briefing.zone === "Asia/Shanghai" ? "北京时间" : briefing.zone}汇总分工项目和跟进。静音时顺延。</Text>
                ) : null}
                <View style={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between" }}>
                  <DeskAction icon="grid" label="项目分工" onPress={() => router.push("/projects")} />
                  <DeskAction icon="bell" label="查看提醒" onPress={() => setSheet(true)} />
                </View>
              </View>
            ) : null}
            {quiet ? (
              <Pressable accessibilityRole="button" disabled={busy} onPress={() => void act({ op: "quiet", until: 0 })}
                style={{ minHeight: 48, paddingVertical: 10 }}>
                <Text style={hint}>
                  托管巡查和普通工作消息暂停到 {shortTime(quietUntil, now)}。需要你决定的事和约好的提醒照常。
                  <Text style={{ color: p.accentText }}> 恢复工作消息</Text>
                </Text>
              </Pressable>
            ) : null}
            {alertsSupported && !!alertsHint && !isMockServer(server) ? (
              <Pressable accessibilityRole="button" onPress={() => router.push("/settings")}
                style={{ minHeight: 48, justifyContent: "center" }}>
                <Text style={{ ...hint, color: p.accentText }}>{alertsHint}。去设置</Text>
              </Pressable>
            ) : null}
          </View>
          <View style={{ flexGrow: 1, backgroundColor: p.surface, padding: space.xl, marginTop: 12,
            borderTopLeftRadius: radius.xl, borderTopRightRadius: radius.xl, paddingBottom: 32 }}>
            <View style={{ flexDirection: "row", alignItems: "center", gap: 8 }}>
              <View style={{ flex: 1, gap: 6 }}>
                <Text style={{ fontFamily: fonts.cute, fontSize: 24, color: p.ink }}>{date}</Text>
                {loaded && !loadError && !selected && schedule ? <Text style={hint}>{schedule}</Text> : null}
              </View>
              <View style={{ width: 64, height: 64 }}><PixelAemeath /></View>
            </View>
            {loadError ? (
              <Pressable accessibilityRole="button" onPress={() => void loadAssistant()} style={{ paddingVertical: 14 }}>
                <Text style={{ ...hint, color: p.error }}>日程没能更新。点这里重试</Text>
              </Pressable>
            ) : !loaded ? (
              <Text style={hint}>正在取回日程…</Text>
            ) : selected && !focus ? (
              <DeskAction icon="back" label="没找到这条约定，返回全部" onPress={() => router.setParams({ affair: "" })} />
            ) : null}
            {sections.map(({ title, items, folded, timed }) => {
              const show = !folded || unfold === title;
              return (
                <View key={title} style={{ marginTop: folded ? 0 : 14 }}>
                  {folded ? (
                    <Pressable accessibilityRole="button" accessibilityState={{ expanded: show }}
                      onPress={() => setUnfold(show ? "" : title)}
                      style={({ pressed }) => ({ flexDirection: "row", alignItems: "center", gap: 8, minHeight: 56,
                        opacity: pressed ? 0.6 : 1, borderTopWidth: 1, borderTopColor: p.divider })}>
                      <Text style={{ fontSize: 17, fontFamily: fonts.bodyBold, color: p.ink }}>
                        {title === "之后" ? "明天起" : title}
                      </Text>
                      <Text style={{ ...hint, flex: 1 }} numberOfLines={1}>
                        {items.length}{title === "之后" && items[0]?.dueAt ? " · " + shortTime(items[0].dueAt, now) : ""}
                      </Text>
                      <CuteIcon name={show ? "chevronDown" : "chevronRight"} color={p.muted} size={18} />
                    </Pressable>
                  ) : (
                    <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 8, minHeight: 32 }}>
                      <Text accessibilityRole="header" style={{ fontSize: 16, fontFamily: fonts.bodyBold,
                        color: title === "等你决定" ? p.error : p.skyText }}>{title}</Text>
                      <View style={{ flex: 1, height: 1, backgroundColor: p.divider }} />
                      {title === "刚才的约定" ? <DeskAction icon="back" label="返回全部" onPress={() => router.setParams({ affair: "" })} /> : null}
                    </View>
                  )}
                  {show && items.map(a => (
                    <AgendaEntry key={a.id} a={a} now={now} timed={timed} busy={busy}
                      act={c => void act(c)} edit={() => open(a)} expanded={expanded === a.id}
                      onToggle={() => setExpanded(v => v === a.id ? "" : a.id)} />
                  ))}
                </View>
              );
            })}
          </View>
        </ScrollView>
        <View style={{ paddingTop: 9, paddingHorizontal: space.md, paddingBottom: insets.bottom + 10,
          borderTopWidth: 1, borderColor: p.divider, backgroundColor: p.surface }}>
          {error && !edit ? <Text style={{ ...hint, color: p.error }} accessibilityRole="alert">{error}</Text> : null}
          <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", gap: 6 }}>
            <TextInput accessibilityLabel="随手记一件事" placeholder="随手记一件事" placeholderTextColor={p.muted}
              style={{ minHeight: 48, minWidth: 100, flexGrow: 1, flexBasis: 100, fontSize: 16, color: p.ink,
                paddingHorizontal: 16, borderRadius: radius.card, borderWidth: 1, borderColor: p.outline }}
              value={draft} onChangeText={setDraft} maxLength={500} editable={!busy}
              returnKeyType="done" onSubmitEditing={saveNote} />
            <DeskAction icon="bell" label="设提醒" iconOnly={!!draft.trim()} disabled={busy} onPress={() => open("new")} />
            {!!draft.trim() && <DeskAction icon="check" label="记下" primary disabled={busy} onPress={saveNote} />}
          </View>
        </View>
      </KeyboardAvoidingView>
      <RemindersSheet visible={sheet} name={name} reminders={reminders} onDismiss={() => setSheet(false)} />
      {edit ? (
        <AppointmentEditor edit={edit} draft={draft} now={now} busy={busy} error={error} act={act} close={close}
          current={typeof edit === "object" ? records.get(edit.id) : undefined}
          briefing={briefing} timeZone={timeZone} />
      ) : null}
    </OrbitPage>
  );
}
