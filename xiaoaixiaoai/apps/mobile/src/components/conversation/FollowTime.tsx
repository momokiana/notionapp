import { useState } from "react";
import { KeyboardAvoidingView, ScrollView, useWindowDimensions } from "react-native";
import { Button, Dialog, Portal, Text, TextInput } from "react-native-paper";
import { usePalette } from "../../theme/theme";
import { followDeadline, localTime, quickTimes, reportLabels, type ReportCondition } from "../../lib/agenda";
import { Choices } from "../Secretary";

export type FollowTime = { time: string; condition: ReportCondition };

export function FollowTimePicker({ value, onChange, disabled }: {
  value: FollowTime; onChange: (v: FollowTime) => void; disabled: boolean;
}) {
  const [edit, setEdit] = useState<FollowTime>();
  const [error, setError] = useState("");
  const { height } = useWindowDimensions();
  const p = usePalette();
  const [now, setNow] = useState(Date.now);
  const close = () => setEdit(undefined);
  const save = () => {
    if (!edit || disabled) return;
    try {
      followDeadline(edit.time, edit.condition, Date.now());
      onChange(edit);
      close();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  return (
    <>
      <Button compact disabled={disabled} onPress={() => {
        setError("");
        const opening = Date.now();
        setNow(opening);
        setEdit(value.time ? value : { ...value, time: localTime(opening + 3600000) });
      }}>
        {value.time ? value.time.slice(5) + " " + reportLabels[value.condition] : "约个汇报时间"}
      </Button>
      {edit ? (
        <Portal>
          <Dialog visible onDismiss={close} style={{ marginHorizontal: 18, backgroundColor: p.surface }}>
            <KeyboardAvoidingView behavior="padding">
              <ScrollView style={{ maxHeight: height * 0.75 }} keyboardShouldPersistTaps="handled">
                <Dialog.Title>什么时候告诉你？</Dialog.Title>
                <Dialog.Content style={{ gap: 8 }}>
                  <TextInput mode="outlined" label="手机当地时间" value={edit.time} onChangeText={time => setEdit({ ...edit, time })} />
                  <Choices label="快捷时间" list={quickTimes(now)} value={edit.time} onChange={time => setEdit({ ...edit, time })} />
                  {(["always", "pending", "silent"] as const).map(condition => (
                    <Button key={condition} compact mode={edit.condition === condition ? "contained-tonal" : "text"}
                      accessibilityState={{ selected: edit.condition === condition }} onPress={() => setEdit({ ...edit, condition })}>
                      {reportLabels[condition]}
                    </Button>
                  ))}
                  <Text style={{ color: p.muted, lineHeight: 21 }}>
                    {edit.condition === "always" ? "到时告诉你最新进展。" : edit.condition === "silent"
                      ? "对方只要回了，哪怕是「还在查」，到点也不再提醒。" : "对方说「还在查」，到点也会告诉你。"}
                  </Text>
                  {!!error && <Text accessibilityRole="alert" style={{ color: p.error }}>{error}</Text>}
                </Dialog.Content>
                <Dialog.Actions>
                  <Button onPress={() => { onChange({ ...value, time: "" }); close(); }}>不约时间</Button>
                  <Button onPress={close}>返回</Button>
                  <Button mode="contained" disabled={disabled || !edit.time.trim()} onPress={save}>选好</Button>
                </Dialog.Actions>
              </ScrollView>
            </KeyboardAvoidingView>
          </Dialog>
        </Portal>
      ) : null}
    </>
  );
}
