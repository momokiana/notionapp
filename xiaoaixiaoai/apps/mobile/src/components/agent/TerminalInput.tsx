import { useCallback, useRef, useState, type ComponentRef } from "react";
import { ScrollView, TextInput as RNTextInput, View } from "react-native";
import { Button, Checkbox, Dialog, IconButton, Portal, Text } from "react-native-paper";
import { type Agent } from "@xiaoaixiaoai/protocol";
import { call, type RelayError } from "../../lib/relay";
import { chunks, typingDiff } from "../../lib/typing";
import { useSettings } from "../../lib/store";
import { normalizeTermKeyLayout, TERM_KEYS } from "../../lib/termkeys";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";

/** Show / hide and reorder the accessory keys (saved). */
export function KeyLayoutDialog({ visible, onDismiss }: { visible: boolean; onDismiss: () => void }) {
  const p = usePalette();
  const saved = useSettings((x) => x.termKeys);
  const set = useSettings((x) => x.set);
  const layout = normalizeTermKeyLayout(saved);
  const byId = new Map(TERM_KEYS.map((k) => [k.id, k]));
  const save = (order: string[], visible: string[]) => set({ termKeys: { order, visible: order.filter((id) => visible.includes(id)) } });
  const move = (idx: number, d: -1 | 1) => {
    const order = [...layout.order];
    const to = idx + d;
    if (to < 0 || to >= order.length) return;
    [order[idx], order[to]] = [order[to]!, order[idx]!];
    save(order, layout.visible);
  };
  return (
    <Portal>
      <Dialog visible={visible} onDismiss={onDismiss} style={{ borderRadius: radius.xl, backgroundColor: p.surface, maxHeight: "80%" }}>
        <Dialog.Title style={{ fontFamily: fonts.cute, color: p.ink }}>调整按键</Dialog.Title>
        <Dialog.ScrollArea style={{ paddingHorizontal: 0 }}>
          <ScrollView>
            {layout.order.map((id, idx) => {
              const k = byId.get(id)!;
              const on = layout.visible.includes(id);
              return (
                <View key={id} style={{ flexDirection: "row", alignItems: "center", paddingLeft: space.lg, minHeight: 48 }}>
                  <Checkbox.Android
                    status={on ? "checked" : "unchecked"}
                    onPress={() => save(layout.order, on ? layout.visible.filter((x) => x !== id) : [...layout.visible, id])}
                    accessibilityLabel={`${on ? "隐藏" : "显示"} ${k.a11y}`}
                  />
                  <Text style={{ flex: 1, color: p.ink, fontFamily: k.mono ? fonts.mono : fonts.body, fontSize: 15 }}>{k.label}</Text>
                  <IconButton icon="chevron-up" size={20} disabled={idx === 0} onPress={() => move(idx, -1)} accessibilityLabel={`${k.a11y} 上移`} />
                  <IconButton icon="chevron-down" size={20} disabled={idx === layout.order.length - 1} onPress={() => move(idx, 1)} accessibilityLabel={`${k.a11y} 下移`} />
                </View>
              );
            })}
          </ScrollView>
        </Dialog.ScrollArea>
        <Dialog.Actions>
          <Button textColor={p.ink} onPress={() => set({ termKeys: null })}>
            恢复默认
          </Button>
          <Button textColor={p.accentText} onPress={onDismiss}>
            好了
          </Button>
        </Dialog.Actions>
      </Dialog>
    </Portal>
  );
}

/**
 * Typing straight into the terminal: an invisible box holds the keyboard, and
 * every change goes to the terminal at once, so what is typed shows up on the
 * terminal screen itself. Hosts without `terminal.input` report `unsupported`.
 */
export function useDirectTyping(agent: Agent, onError: (message: string, unsupported: boolean) => void) {
  const box = useRef<ComponentRef<typeof RNTextInput>>(null);
  const line = useRef("");
  const out = useRef({ queue: "", busy: false });
  const [on, setOn] = useState(false);

  async function flush() {
    const o = out.current;
    if (o.busy) return;
    o.busy = true;
    while (o.queue) {
      const data = o.queue;
      o.queue = "";
      try {
        for (const piece of chunks(data)) await call(agent.deviceId, "terminal.input", { agent: agent.key, data: piece });
      } catch (e) {
        o.queue = "";
        const err = e as RelayError;
        onError(err.message, err.code === "unsupported");
        if (err.code === "unsupported") box.current?.blur();
        break;
      }
    }
    o.busy = false;
  }
  function push(data: string) {
    if (!data) return;
    out.current.queue += data;
    void flush();
  }
  const input = (
    <RNTextInput
      ref={box}
      onChangeText={(v) => {
        push(typingDiff(line.current, v));
        line.current = v;
      }}
      onKeyPress={(e) => {
        // Deleting past what was typed here still reaches the terminal.
        if (e.nativeEvent.key === "Backspace" && line.current === "") push("\x7f");
      }}
      onSubmitEditing={() => {
        push("\r");
        line.current = "";
        box.current?.clear();
      }}
      submitBehavior="submit"
      onFocus={() => setOn(true)}
      onBlur={() => setOn(false)}
      autoCapitalize="none"
      autoCorrect={false}
      spellCheck={false}
      caretHidden
      accessibilityLabel="直接输入到终端"
      style={{ position: "absolute", left: 0, bottom: 0, width: 1, height: 1, opacity: 0 }}
    />
  );
  const start = useCallback(() => {
    // The phone's own key panel may have typed in between: start the line afresh.
    line.current = "";
    box.current?.clear();
    box.current?.focus();
  }, []);
  const stop = useCallback(() => box.current?.blur(), []);
  return { on, input, start, stop, push };
}
