import { useState } from "react";
import { Pressable, View } from "react-native";
import { Button, Text } from "react-native-paper";
import { router } from "expo-router";
import type { Supervision, SupervisionCheck } from "@xiaoaixiaoai/protocol";
import { activityTime, checkLabel, watchLabel, watchSummary } from "../../lib/activity";
import { stopSupervision } from "../../lib/assistant";
import { usePalette } from "../../theme/theme";
import { fonts } from "../../theme/tokens";
import { CuteIcon } from "../icons";
import { SnowSignal } from "./SnowSignal";
import { Shoreline } from "./OrbitPage";

const triggers = { status_change: "状态变化", poll: "定时", blocked: "等待处理", reply: "回信" };
const deliveries = { accepted: "原会话已接收", rejected: "未接收", replied: "收到回信" };

function Check({ c, watch }: { c: SupervisionCheck; watch: Supervision }) {
  const p = usePalette();
  const [open, setOpen] = useState(false);
  const linked = !watch.historyOnly && c.source?.event && c.source.agent === watch.agent && c.source.session === (watch.session ?? watch.assignment?.session)
    ? c.source : undefined;
  const ink = c.outcome === "missed" || c.outcome === "failed" ? p.error : c.assessment ? p.accentText : p.skyText;
  return (
    <View style={{ flexDirection: "row", gap: 14 }}>
      <View style={{ alignItems: "center", width: 12 }}>
        <View style={{ width: 1, backgroundColor: p.divider, height: 20 }} />
        <View style={{ width: 9, height: 9, backgroundColor: ink, borderRadius: 5 }} />
        <View style={{ width: 1, backgroundColor: p.divider, flex: 1 }} />
      </View>
      <View style={{ flex: 1, paddingBottom: 10 }}>
        <Pressable accessibilityRole="button" accessibilityState={{ expanded: open }} onPress={() => setOpen(!open)}
          style={({ pressed }) => ({ gap: 5, paddingVertical: 12, opacity: pressed ? 0.65 : 1 })}>
          <View style={{ flexDirection: "row", gap: 6, alignItems: "center", flexWrap: "wrap" }}>
            <Text style={{ color: ink, fontSize: 15, fontWeight: "600" }}>{checkLabel(c)}{c.count && c.count > 1 ? " × " + c.count : ""}</Text>
            <Text style={{ color: p.muted, fontSize: 13, flexGrow: 1 }}>{activityTime(c.at)}</Text>
            <CuteIcon name={open ? "chevronDown" : "chevronRight"} size={16} color={p.muted} />
          </View>
          <Text numberOfLines={open ? undefined : 2} style={{ color: p.ink, fontSize: 15, lineHeight: 23 }}>
            {c.assessment || c.reason || (c.changed === false ? "未读到新的公开消息" : c.excerpt || (c.readAt ? "没有可引用的本轮消息" : "尚未记录结果"))}
          </Text>
        </Pressable>
        {open ? <View style={{ gap: 8 }}>
          <Text style={{ color: p.muted, lineHeight: 21 }}>
            {triggers[c.trigger]}{c.readAt ? " · " + activityTime(c.readAt) + " 读取" : ""}
            {c.changed === true ? " · 有新内容" : c.changed === false ? " · 未变化" : ""}
            {c.finishedAt ? "\n" + activityTime(c.finishedAt) + " 记录结果" : ""}
          </Text>
          {c.next ? <Text selectable style={{ color: p.ink, lineHeight: 22 }}>下一步 · {c.next}</Text> : null}
          {c.reason && c.assessment ? <Text style={{ color: p.muted }}>{c.reason}</Text> : null}
          {c.actionId ? <Text style={{ color: p.accentText }}>跟进 · {c.delivery ? deliveries[c.delivery] : "接收情况未核实"}</Text> : null}
          {c.excerpt && (c.assessment || c.reason || c.changed === false) ?
            <Text selectable style={{ fontSize: 15, lineHeight: 23, color: p.muted }}>{c.excerpt}</Text> : null}
          {linked ? <Button compact style={{ alignSelf: "flex-start" }} onPress={() => router.push({ pathname: "/conversation",
            params: { agent: linked.agent, session: linked.session, event: linked.event! } })}>
            {c.kind === "progress" ? "查看这条公开进度" : "查看这条回信"}
          </Button> : null}
        </View> : null}
      </View>
    </View>
  );
}

export function WatchStory({ watch: s, now, onError }: { watch: Supervision; now: number; onError: (message: string) => void }) {
  const p = usePalette();
  const [limit, setLimit] = useState(8);
  const [confirm, setConfirm] = useState(false);
  const [busy, setBusy] = useState(false);
  const { latest, review, count, summary, report, risk } = watchSummary(s);
  const checks = (s.checks ?? []).slice(-limit).reverse();
  const session = s.session ?? s.assignment?.session;
  const title = s.assignment ? s.assignment.project + " · " + s.assignment.role : s.scope;
  const release = s.grants?.release;
  const [terms, setTerms] = useState(false);
  const original = (review ?? latest)?.source;
  const update = report?.followUp;
  const next = report?.next ?? (!s.endedAt ? review?.next : undefined);
  const stopped = !!s.endedAt || s.expiresAt <= now;
  const active = !stopped && !s.legacyReceiptOnly;
  async function stop() {
    if (!confirm) return setConfirm(true);
    setBusy(true);
    try { await stopSupervision(s.id); } catch (e) { onError((e as Error).message); }
    finally { setBusy(false); setConfirm(false); }
  }
  return (
    <View style={{ gap: 16 }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: 14 }}>
        <SnowSignal phase={s.endedAt ? "idle" : "thinking"} size={58} />
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ color: p.accentText, fontFamily: fonts.bodyBold, fontSize: 14 }}>
            {watchLabel(s, now)}{s.legacyReceiptOnly ? "" : " · " + activityTime(s.endedAt ?? s.expiresAt) + (s.endedAt ? "" : " 到期")}
          </Text>
          <Text accessibilityRole="header" style={{ color: p.ink, fontSize: 22, fontWeight: "600" }}>{title || "这次托管"}</Text>
        </View>
      </View>
      <View style={{ gap: 10 }}>
        {update?.at ? <Text style={{ color: p.skyText }}>追问时核对 · {activityTime(update.at)}{report?.decision === "open" ? " · 等你决定" : ""}</Text> : null}
        <Text selectable style={{ fontSize: 19, lineHeight: 30, color: p.ink }}>{summary}</Text>
        {risk ? <Text style={{ color: p.error, fontSize: 15, lineHeight: 23 }}>{risk}</Text> : null}
        {next ? <Text selectable style={{ color: p.accentText, fontSize: 16, lineHeight: 25 }}>{next}</Text> : null}
        {s.historyOnly ? <Text style={{ color: p.muted, lineHeight: 22 }}>这里只能回顾当时的记录。电脑连上后，才能核对最新进度。</Text> : null}
        {s.handover?.state === "unavailable" ? <Text style={{ color: p.muted }}>没有取得交班总结，以下是当时的记录。</Text> : null}
        <View style={{ flexDirection: "row", flexWrap: "wrap", gap: 6 }}>
          {!s.historyOnly && update?.event && update.agent === s.agent && update.session === session ?
            <Button compact mode="contained-tonal" onPress={() => router.push({ pathname: "/conversation",
              params: { agent: update.agent, session: update.session, event: update.event! } })}>看追问时的原话</Button> : null}
          {!s.historyOnly && original?.event && original.agent === s.agent && original.session === session ?
            <Button compact mode="contained-tonal" onPress={() => router.push({ pathname: "/conversation",
              params: { agent: original.agent, session: original.session, event: original.event! } })}>看当时原话</Button> : null}
          {!s.historyOnly && s.agent && session ? <Button compact mode="outlined" onPress={() => router.push({ pathname: "/conversation",
            params: { agent: s.agent!, session } })}>看最新进展</Button> : null}
        </View>
        <View style={{ flexDirection: "row", alignItems: "center", flexWrap: "wrap", justifyContent: "space-between" }}>
          <Button compact onPress={() => router.navigate({ pathname: "/", params: { watch: s.id } })}>和爱弥斯商量</Button>
          {active && !confirm ? <Button compact textColor={p.error} onPress={stop}>停止托管</Button> : null}
        </View>
        {active && confirm ? <View style={{ gap: 6 }}>
          <Text style={{ color: p.muted }}>停止后不再巡查，已提交的消息无法撤回。</Text>
          <View style={{ flexDirection: "row", flexWrap: "wrap" }}>
            <Button disabled={busy} onPress={() => setConfirm(false)}>继续值守</Button>
            <Button textColor={p.error} disabled={busy} loading={busy} onPress={stop}>确认停止</Button>
          </View>
        </View> : null}
      </View>
      <Shoreline />
      <Pressable accessibilityRole="button" accessibilityState={{ expanded: terms }} onPress={() => setTerms(!terms)}
        style={{ minHeight: 52, flexDirection: "row", alignItems: "center", gap: 12 }}>
        <View style={{ flex: 1, gap: 4 }}>
          <Text style={{ color: p.muted }}>当时的约定</Text>
          <Text selectable style={{ color: p.ink, fontSize: 16, lineHeight: 24 }}>{s.goal}</Text>
        </View>
        <CuteIcon name={terms ? "chevronDown" : "chevronRight"} size={18} color={p.muted} />
      </Pressable>
      {terms ? <View style={{ gap: 9 }}>
        <Text style={{ color: p.muted, fontSize: 14, lineHeight: 22 }}>
          {s.confirmedAt ? activityTime(s.confirmedAt) + " 接班" : activityTime(s.createdAt) + " 创建"}
          {" · 每 " + Math.max(1, Math.round(s.checkEveryMs / 60_000)) + " 分钟 · " + activityTime(s.expiresAt) + " 到期"}
        </Text>
        {s.handoff ? <Text selectable style={{ color: p.muted, lineHeight: 22 }}>验收约定 · {s.handoff.acceptance}
          {s.handoff.reportWhen ? "\n交班安排 · " + s.handoff.reportWhen : ""}
          {s.handoff.confirmBefore ? "\n先问你 · " + s.handoff.confirmBefore : ""}</Text> : null}
        {release ? <Text selectable style={{ color: p.muted, lineHeight: 22 }}>发布条件 · {release.target} · {release.condition}
          {release.requested ? "\n已发起请求，结果需另行核对" : ""}</Text> : null}
      </View> : null}
      {s.legacyReceiptOnly ? <Text style={{ color: p.muted, lineHeight: 22 }}>旧版只留下确认记录，实际巡查和停止时间无法核实。</Text> : null}
      <View style={{ gap: 6, marginTop: 4 }}>
        <Text accessibilityRole="header" style={{ fontWeight: "600", fontSize: 19, color: p.ink }}>巡查经过</Text>
        <Text style={{ color: p.muted, fontSize: 14, lineHeight: 22 }}>{count}</Text>
      </View>
      <View>
        {checks.map((c, i) => <Check key={c.at + "-" + ((s.checks?.length ?? 0) - i)} c={c} watch={s} />)}
        {(s.checks?.length ?? 0) > limit ? <Button onPress={() => setLimit(limit + 12)}>查看更早的记录</Button> : null}
      </View>
    </View>
  );
}
