import { createContext, useContext, useMemo, useState } from "react";
import { Pressable, ScrollView, View } from "react-native";
import { ActivityIndicator, Text } from "react-native-paper";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import type { SubSession } from "@xiaoaixiaoai/protocol";
import { SUB_STATUS } from "../../lib/subnav";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space, statusColors, type Palette } from "../../theme/tokens";
import { CuteIcon } from "../icons";
import type { ToolCall, ToolResult, Row } from "../../lib/chat-timeline";

/** Children of the session on screen, keyed by the parent tool_call that spawned them. */
export const SubCtx = createContext<{ byCall: Map<string, SubSession>; open: (s: SubSession) => void } | null>(null);

/** Pretty-print JSON strings/values; leaves anything else as is. */
export function prettyMaybeJson(v: unknown): string {
  if (v == null) return "";
  if (typeof v !== "string") {
    try {
      return JSON.stringify(v, null, 2);
    } catch {
      return String(v);
    }
  }
  const t = v.trim();
  if ((t.startsWith("{") && t.endsWith("}")) || (t.startsWith("[") && t.endsWith("]"))) {
    try {
      return JSON.stringify(JSON.parse(t), null, 2);
    } catch {
      /* not JSON */
    }
  }
  return v;
}

/** One-line human summary of a tool input. */
export function toolSummary(input: unknown): string {
  if (input == null) return "";
  if (typeof input === "string") return input;
  if (typeof input !== "object") return String(input);
  const o = input as Record<string, unknown>;
  for (const k of ["command", "cmd", "file_path", "pattern", "path", "query", "url", "description", "prompt"]) {
    const v = o[k];
    if (typeof v === "string" && v.trim()) return v.trim();
  }
  const s = JSON.stringify(o);
  return s.length > 160 ? `${s.slice(0, 157)}…` : s;
}

const TOOL_ICONS: Record<string, "console-line" | "file-edit-outline" | "file-document-outline" | "magnify" | "web" | "robot-outline" | "wrench-outline"> = {
  bash: "console-line",
  shell: "console-line",
  exec: "console-line",
  edit: "file-edit-outline",
  write: "file-edit-outline",
  multiedit: "file-edit-outline",
  apply_patch: "file-edit-outline",
  read: "file-document-outline",
  grep: "magnify",
  glob: "magnify",
  search: "magnify",
  webfetch: "web",
  websearch: "web",
  task: "robot-outline",
  agent: "robot-outline",
};

function toolIcon(name: string) {
  return TOOL_ICONS[name.toLowerCase()] ?? "wrench-outline";
}

/** Each kind of tool gets its own pastel tile: commands mint, edits peach, reading and search sky, helpers lavender. */
function toolTint(name: string, p: Palette): { bg: string; fg: string } {
  const icon = toolIcon(name);
  if (icon === "console-line") return statusColors("working", p.dark);
  if (icon === "file-edit-outline") return p.dark ? { bg: "#4A3328", fg: "#FFB98F" } : { bg: "#FFE6D8", fg: "#B4572E" };
  if (icon === "file-document-outline" || icon === "magnify" || icon === "web") return p.dark ? { bg: "#243F55", fg: "#9FD0F5" } : { bg: "#DDEFFC", fg: "#2F6E9E" };
  return { bg: p.lavenderContainer, fg: p.dusk };
}

function ToolSection({ title, body, error }: { title: string; body: string; error?: boolean }) {
  const p = usePalette();
  return (
    <View style={{ gap: 4 }}>
      <Text style={{ color: p.faint, fontSize: 11.5, fontFamily: fonts.bodyBold }}>{title}</Text>
      <View style={{ backgroundColor: error ? "transparent" : p.surface2, borderRadius: radius.sm, maxHeight: 320, overflow: "hidden" }}>
        <ScrollView nestedScrollEnabled contentContainerStyle={{ padding: space.sm }}>
          <ScrollView horizontal nestedScrollEnabled showsHorizontalScrollIndicator={false}>
            <Text selectable style={{ fontFamily: fonts.mono, fontSize: 11.5, lineHeight: 17, color: error ? p.error : p.muted }}>
              {body}
            </Text>
          </ScrollView>
        </ScrollView>
      </View>
    </View>
  );
}

export function ToolCard({ call: c, result, bare }: { call: ToolCall; result?: ToolResult; bare?: boolean }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  const failed = result?.is_error;
  const pending = !result;
  const tint = failed ? p.error : p.muted;
  const summary = toolSummary(c.input);
  const input = useMemo(() => (open ? prettyMaybeJson(c.input) : ""), [open, c.input]);
  const output = useMemo(() => (open ? prettyMaybeJson(result?.output ?? "") : ""), [open, result?.output]);
  const state = failed ? "失败" : pending ? "进行中" : "完成";
  const subs = useContext(SubCtx);
  const child = subs?.byCall.get(c.call_id);
  return (
    <View
      style={
        bare
          ? { backgroundColor: failed ? p.errorContainer : open ? p.surface2 : "transparent", borderRadius: radius.sm }
          : { backgroundColor: failed ? p.errorContainer : p.surface2, borderRadius: radius.md, borderWidth: 1, borderColor: failed ? p.error : p.dark ? p.surface3 : "#F6E6EF" }
      }
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`工具 ${c.name}，${state}，${open ? "点按收起" : "点按查看输入和输出"}`}
        onPress={() => setOpen((v) => !v)}
        style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: bare ? space.sm : space.md, minHeight: bare ? 38 : 44 }}
      >
        <View style={{ width: 28, height: 28, borderRadius: 10, backgroundColor: failed ? p.errorContainer : toolTint(c.name, p).bg, alignItems: "center", justifyContent: "center" }}>
          <MaterialCommunityIcons name={toolIcon(c.name)} size={16} color={failed ? tint : toolTint(c.name, p).fg} />
        </View>
        <Text style={{ fontFamily: fonts.bodyBold, color: p.ink, fontSize: 13.5 }}>{c.name}</Text>
        <Text numberOfLines={1} style={{ flex: 1, fontFamily: fonts.mono, fontSize: 12, color: p.faint }}>
          {summary}
        </Text>
        {pending ? (
          <ActivityIndicator size={12} />
        ) : (
          failed ? <MaterialCommunityIcons name="alert-circle" size={16} color={p.error} /> : <CuteIcon name="done" size={16} color={statusColors("working", p.dark).fg} fill={p.dark ? "transparent" : statusColors("working", p.dark).bg} strokeWidth={2.4} />
        )}
        <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={16} color={p.faint} />
      </Pressable>
      {child && subs ? <SubLink s={child} onPress={() => subs.open(child)} /> : null}
      {open ? (
        <View style={{ paddingHorizontal: space.md, paddingBottom: space.md, gap: space.sm }}>
          {input ? <ToolSection title="输入" body={input} /> : null}
          {result ? <ToolSection title={failed ? "输出（出错）" : "输出"} body={output || "（没有输出）"} error={failed} /> : <Text style={{ color: p.faint, fontSize: 12 }}>还在运行，结果出来后会显示在这里</Text>}
        </View>
      ) : null}
    </View>
  );
}

/** A run of tool calls on one line; tap to list them, tap one to see its input and output. */
export function ToolGroup({ items: tools }: { items: Extract<Row, { type: "tool" }>[] }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  const subs = useContext(SubCtx);
  const failed = tools.filter((t) => t.result?.is_error).length;
  const running = tools.filter((t) => !t.result);
  const counts = new Map<string, number>();
  for (const t of tools) counts.set(t.call.name, (counts.get(t.call.name) ?? 0) + 1);
  const names = [...counts].map(([n, c]) => (c > 1 ? `${n} ×${c}` : n)).join(" · ");
  const current = running[running.length - 1];
  const children = tools.map((t) => subs?.byCall.get(t.call.call_id)).filter((s): s is SubSession => !!s);
  return (
    <View style={{ backgroundColor: p.surface2, borderRadius: radius.md, borderWidth: 1, borderColor: failed ? p.error : p.dark ? p.surface3 : "#F6E6EF" }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`用了 ${tools.length} 个工具${failed ? `，${failed} 个失败` : ""}${running.length ? "，还在运行" : ""}，${open ? "点按收起" : "点按展开"}`}
        onPress={() => setOpen((v) => !v)}
        style={{ flexDirection: "row", alignItems: "center", gap: space.sm, paddingHorizontal: space.md, minHeight: 42 }}
      >
        <View style={{ width: 26, height: 26, borderRadius: 9, backgroundColor: p.lavenderContainer, alignItems: "center", justifyContent: "center" }}>
          <MaterialCommunityIcons name="wrench-outline" size={15} color={p.dusk} />
        </View>
        <Text style={{ fontFamily: fonts.bodyBold, color: p.ink, fontSize: 13.5 }}>{tools.length} 个工具</Text>
        <Text numberOfLines={1} style={{ flex: 1, fontSize: 12, color: p.faint }}>
          {names}
        </Text>
        {failed ? <Text style={{ color: p.error, fontFamily: fonts.bodyBold, fontSize: 12 }}>{failed} 个失败</Text> : null}
        {running.length ? <ActivityIndicator size={12} /> : failed ? null : <CuteIcon name="done" size={16} color={statusColors("working", p.dark).fg} fill={p.dark ? "transparent" : statusColors("working", p.dark).bg} strokeWidth={2.4} />}
        <MaterialCommunityIcons name={open ? "chevron-up" : "chevron-down"} size={16} color={p.faint} />
      </Pressable>
      {!open && current ? (
        <Text numberOfLines={1} style={{ paddingHorizontal: space.md, paddingBottom: space.sm, fontFamily: fonts.mono, fontSize: 11.5, color: p.muted }}>
          正在运行 {current.call.name} {toolSummary(current.call.input)}
        </Text>
      ) : null}
      {!open && subs ? children.map((s) => <SubLink key={s.key} s={s} onPress={() => subs.open(s)} />) : null}
      {open ? (
        <View style={{ paddingHorizontal: space.xs, paddingBottom: space.xs, gap: 2 }}>
          {tools.map((r) => (
            <ToolCard key={r.id} call={r.call} result={r.result} bare />
          ))}
        </View>
      ) : null}
    </View>
  );
}

function SubLink({ s, onPress }: { s: SubSession; onPress: () => void }) {
  const p = usePalette();
  const c = statusColors(s.status === "working" ? "working" : "idle", p.dark);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`查看子 agent 对话，${SUB_STATUS[s.status]}`}
      onPress={onPress}
      style={({ pressed }) => ({
        flexDirection: "row",
        alignItems: "center",
        gap: space.sm,
        minHeight: 44,
        marginHorizontal: space.sm,
        marginBottom: space.sm,
        paddingHorizontal: space.md,
        borderRadius: radius.sm,
        backgroundColor: pressed ? p.surface3 : p.lavenderContainer,
      })}
    >
      <MaterialCommunityIcons name="source-branch" size={16} color={p.ink} />
      <Text style={{ flex: 1, color: p.ink, fontFamily: fonts.bodyBold, fontSize: 13.5 }}>查看子 agent 对话</Text>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 4, backgroundColor: c.bg, borderRadius: radius.pill, paddingHorizontal: 8, paddingVertical: 2 }}>
        <View style={{ width: 6, height: 6, borderRadius: 3, backgroundColor: c.fg }} />
        <Text style={{ color: c.fg, fontFamily: fonts.bodyBold, fontSize: 11.5 }}>{SUB_STATUS[s.status]}</Text>
      </View>
      <MaterialCommunityIcons name="chevron-right" size={18} color={p.muted} />
    </Pressable>
  );
}
