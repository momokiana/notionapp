import { useMemo } from "react";
import { Pressable, View } from "react-native";
import { Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { useQuery } from "@tanstack/react-query";
import { type Agent } from "@xiaoaixiaoai/protocol";
import { call } from "../../lib/relay";
import { TERM_BG, TERM_FG } from "../../lib/ansi";
import { parseChoices, type Choice } from "../../lib/choices";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space, statusColors } from "../../theme/tokens";

/**
 * Last lines on the agent's screen, so the question it is asking can be read
 * without leaving the chat, and the options it offers (`parseChoices`).
 */
function useScreenTail(agent: Agent, enabled: boolean, lines = 7): { tail: string[]; choices: Choice[] } {
  const q = useQuery({
    queryKey: ["terminal.tail", agent.key],
    queryFn: () => call(agent.deviceId, "terminal.read", { agent: agent.key, lines: 40 }),
    enabled,
    refetchInterval: enabled ? 4000 : false,
    retry: false,
  });
  return useMemo(() => {
    const all = (q.data?.text ?? "").split("\n").map((l) => l.replace(/\s+$/, ""));
    while (all.length && !all[all.length - 1]!.trim()) all.pop();
    const choices = parseChoices(all);
    return { tail: all.filter((l, i) => l.trim() || (i > 0 && all[i - 1]!.trim())).slice(-lines), choices };
  }, [q.data?.text, lines]);
}

export function WaitingCard({
  agent,
  onKey,
  onRetry,
  busy,
  compact,
  onOpenTerminal,
}: {
  agent: Agent;
  onKey: (key: string) => void;
  onRetry: () => void;
  busy: boolean;
  compact: boolean;
  onOpenTerminal?: () => void;
}) {
  const p = usePalette();
  const c = statusColors("blocked", p.dark);
  // Read even beside the terminal: the options decide which keys the buttons press.
  const { tail, choices } = useScreenTail(agent, !agent.errored);
  if (agent.errored) {
    // Stopped on an error, not on a question: y / n mean nothing to it.
    return (
      <View accessibilityLiveRegion="polite" style={{ marginHorizontal: space.lg, marginBottom: space.sm, backgroundColor: c.bg, borderRadius: radius.card, padding: space.md, gap: space.sm }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
          <MaterialCommunityIcons name="alert-circle-outline" size={18} color={c.fg} />
          <Text style={{ flex: 1, fontFamily: fonts.cute, fontSize: 16, color: c.fg }}>它出错停下了</Text>
        </View>
        {agent.statusNote ? (
          <Text selectable numberOfLines={compact ? 2 : 6} style={{ fontFamily: fonts.body, fontSize: 13, lineHeight: 19, color: p.ink }}>
            {agent.statusNote}
          </Text>
        ) : null}
        <View style={{ flexDirection: "row", gap: space.sm }}>
          <Pressable
            disabled={busy}
            onPress={onRetry}
            accessibilityRole="button"
            accessibilityLabel="让它继续：发送“继续”"
            style={({ pressed }) => ({ flex: 1, minHeight: 40, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.accentText : p.primary, opacity: busy ? 0.5 : 1 })}
          >
            <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.onPrimary }}>让它继续</Text>
          </Pressable>
          {!compact && onOpenTerminal ? (
            <Pressable
              onPress={onOpenTerminal}
              accessibilityRole="button"
              style={({ pressed }) => ({ flex: 1, minHeight: 40, borderRadius: radius.pill, alignItems: "center", justifyContent: "center", backgroundColor: pressed ? p.surface3 : p.surface })}
            >
              <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: p.ink }}>看终端</Text>
            </Pressable>
          ) : null}
        </View>
      </View>
    );
  }
  const choice = (o: Choice) => (
    <Pressable
      key={o.key}
      disabled={busy}
      onPress={() => onKey(o.key)}
      accessibilityRole="button"
      accessibilityLabel={`选第 ${o.key} 项：${o.label}`}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 40,
        paddingHorizontal: space.md,
        paddingVertical: 6,
        borderRadius: radius.md,
        backgroundColor: pressed ? (o.selected ? p.accentText : p.surface3) : o.selected ? p.primary : p.surface,
        opacity: busy ? 0.5 : 1,
      })}
    >
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13, color: o.selected ? p.onPrimary : c.fg, minWidth: 14 }}>{o.key}</Text>
      <Text numberOfLines={2} style={{ flex: 1, fontFamily: fonts.bodySemi, fontSize: 13.5, color: o.selected ? p.onPrimary : p.ink }}>
        {o.label}
      </Text>
    </Pressable>
  );
  const answer = (label: string, key: string, a11y: string, primary = false) => (
    <Pressable
      key={key}
      disabled={busy}
      onPress={() => onKey(key)}
      accessibilityRole="button"
      accessibilityLabel={a11y}
      style={({ pressed }) => ({
        flex: 1,
        minHeight: 40,
        borderRadius: radius.pill,
        alignItems: "center",
        justifyContent: "center",
        backgroundColor: primary ? (pressed ? p.accentText : p.primary) : pressed ? p.surface3 : p.surface,
        opacity: busy ? 0.5 : 1,
      })}
    >
      <Text style={{ fontFamily: fonts.bodyBold, fontSize: 13.5, color: primary ? p.onPrimary : p.ink }}>{label}</Text>
    </Pressable>
  );
  return (
    <View accessibilityLiveRegion="polite" style={{ marginHorizontal: space.lg, marginBottom: space.sm, backgroundColor: c.bg, borderRadius: radius.card, padding: space.md, gap: space.sm }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <MaterialCommunityIcons name="hand-wave-outline" size={18} color={c.fg} />
        <Text style={{ flex: 1, fontFamily: fonts.cute, fontSize: 16, color: c.fg }}>它在等你回复</Text>
        {!compact && onOpenTerminal ? (
          <Pressable hitSlop={8} accessibilityRole="button" onPress={onOpenTerminal}>
            <Text style={{ color: c.fg, fontFamily: fonts.bodySemi, fontSize: 12.5 }}>看终端</Text>
          </Pressable>
        ) : null}
      </View>
      {agent.statusNote ? (
        <Text selectable style={{ fontFamily: fonts.body, fontSize: 13, lineHeight: 19, color: p.ink }}>
          {agent.statusNote}
        </Text>
      ) : null}
      {!compact && tail.length && !choices.length ? (
        <Pressable accessibilityLabel="它屏幕上最后几行，点按去终端" onPress={onOpenTerminal} style={{ backgroundColor: TERM_BG, borderRadius: radius.sm, paddingHorizontal: space.md, paddingVertical: space.sm }}>
          {tail.map((l, i) => (
            <Text key={i} numberOfLines={1} style={{ fontFamily: fonts.mono, fontSize: 11, lineHeight: 16, color: TERM_FG }}>
              {l || " "}
            </Text>
          ))}
        </Pressable>
      ) : null}
      {choices.length ? (
        <View style={{ gap: 6 }}>
          {choices.slice(0, compact ? 4 : 9).map(choice)}
          <View style={{ flexDirection: "row", gap: space.sm }}>
            {answer("回车", "enter", "按回车选高亮的那项")}
            {answer("Esc", "esc", "按 Esc 取消")}
          </View>
        </View>
      ) : (
        <View style={{ flexDirection: "row", gap: space.sm }}>
          {answer("是 y", "y", `同意，发送 y 给 ${agent.harness}`, true)}
          {answer("否 n", "n", "拒绝，发送 n")}
          {answer("回车", "enter", "按回车确认当前选项")}
          {answer("Esc", "esc", "按 Esc 取消")}
        </View>
      )}
    </View>
  );
}
