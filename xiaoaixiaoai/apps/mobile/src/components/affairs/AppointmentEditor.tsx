import { useState } from "react";
import { KeyboardAvoidingView, ScrollView, useWindowDimensions } from "react-native";
import { Button, Dialog, Portal, Text, TextInput } from "react-native-paper";
import type { Affair, AffairCommand, BriefSchedule } from "@xiaoaixiaoai/protocol";
import { Choices } from "../Secretary";
import { usePalette } from "../../theme/theme";
import { fonts } from "../../theme/tokens";
import { changeTime, localTime, newEntry, quickTimes, reportCondition, reportLabels } from "../../lib/agenda";

export type EditorTarget = "new" | "brief" | Affair;

export function AppointmentEditor({ edit, now, busy, act, close, current, briefing, timeZone, error, draft }: {
  edit: EditorTarget;
  now: number;
  busy: boolean;
  act: (command: AffairCommand) => void;
  close: () => void;
  current?: Affair;
  briefing?: BriefSchedule;
  timeZone?: string;
  error: string;
  draft: string;
}) {
  const p = usePalette();
  const { height } = useWindowDimensions();
  const [text, setText] = useState(typeof edit === "string" ? draft : edit.text);
  const [time, setTime] = useState(() => edit === "brief" ? briefing?.time ?? "09:00" : edit === "new"
    ? quickTimes(now)[0]!.key : localTime(edit.dueAt && edit.dueAt > now ? edit.dueAt : now + 3600000));
  const [validation, setError] = useState("");
  const quick = edit === "brief"
    ? ["08:00", "09:00", "12:30", "18:00", "21:00"].map((key) => ({ key, title: key }))
    : quickTimes(now);
  const save = () => {
    setError("");
    if (edit === "brief") {
      const at = time.trim().replace("：", ":");
      if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(at)) return setError("用 09:00 这样的时间就好。");
      return act({ op: "briefing", time: at });
    }
    try {
      act(edit === "new" ? newEntry(text, time, Date.now()) : changeTime(edit, current, time, Date.now()));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
      <Portal>
        <Dialog visible onDismiss={close} style={{ backgroundColor: p.surface, marginHorizontal: 18 }}>
          <KeyboardAvoidingView behavior="padding">
            <ScrollView style={{ maxHeight: height * 0.7 }} keyboardShouldPersistTaps="handled">
              <Dialog.Title style={{ fontFamily: fonts.cute, fontSize: 24 }}>
                {edit === "brief" ? "每天的项目简报" : edit === "new" ? "什么时候提醒你？" : "改个时间"}
              </Dialog.Title>
              <Dialog.Content style={{ gap: 10 }}>
                {edit === "new" ? (
                  <TextInput
                    mode="outlined"
                    label="内容"
                    value={text}
                    onChangeText={setText}
                    disabled={busy}
                    autoFocus={!draft}
                    maxLength={500}
                    multiline
                  />
                ) : typeof edit === "object" ? (
                  <Text numberOfLines={3} style={{ color: p.ink }}>
                    {text}
                  </Text>
                ) : null}
                <TextInput
                  mode="outlined"
                  label={
                    edit === "brief"
                      ? timeZone === "Asia/Shanghai"
                        ? "北京时间"
                        : timeZone || "助理当地时间"
                      : "手机当地时间"
                  }
                  placeholder={edit === "brief" ? "09:00" : localTime(now + 3600000)}
                  value={time}
                  disabled={busy}
                  onChangeText={setTime}
                  right={!!time && edit === "new" ? <TextInput.Icon icon="close" onPress={() => setTime("")} /> : null}
                />
                <Choices label="快捷时间" list={quick} value={time} onChange={setTime} />
                <Text style={{ color: p.muted, lineHeight: 20 }}>
                  {edit === "brief"
                    ? "只看关联项目和跟进中的会话。每天一份，静音结束后再送。"
                    : typeof edit === "object" && edit.kind === "follow"
                      ? "只改汇报时间，仍按原条件跟进 · " + reportLabels[reportCondition(edit)]
                    : time
                      ? "按这个时刻提醒，换时区后显示当地时间。"
                      : "不填时间就记为待办。"}
                </Text>
                {validation || error ? (
                  <Text accessibilityRole="alert" style={{ color: p.error }}>
                    {validation || error}
                  </Text>
                ) : null}
              </Dialog.Content>
              <Dialog.Actions style={{ flexWrap: "wrap", rowGap: 6 }}>
                {edit === "brief" && briefing ? (
                  <Button disabled={busy} textColor={p.error} onPress={() => void act({ op: "briefing", time: null })}>
                    关闭简报
                  </Button>
                ) : null}
                <Button onPress={close} disabled={busy}>
                  取消
                </Button>
                <Button
                  mode="contained"
                  buttonColor={p.primary}
                  textColor={p.onPrimary}
                  loading={busy}
                  disabled={busy || (edit === "new" && !text.trim())}
                  onPress={save}
                >
                  {edit === "brief" && !briefing ? "开启" : edit === "new" ? time.trim() ? "设提醒" : "记为待办" : "保存"}
                </Button>
              </Dialog.Actions>
            </ScrollView>
          </KeyboardAvoidingView>
        </Dialog>
      </Portal>

  );
}
