import { useEffect, useRef, useState } from "react";
import { TextInput, View } from "react-native";
import { Button, Text } from "react-native-paper";
import * as Clipboard from "expo-clipboard";
import { MaterialCommunityIcons } from "@expo/vector-icons";
import { canReplyToAgent, type AssistantAction, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { AgentLink } from "../notice";
import { canDiscardDraft, draftButton, hasDraftRecipient, heldDraft, historyGrant, pendingActionIsCurrent } from "../../lib/assistant-sync";
import { retiredDraft } from "../../lib/assistant-work";
import { draftSuggestion } from "../../lib/draft-suggestion";
import { actionDelivery } from "../../lib/delivery-evidence";
import { decideAction, discardExpiredDraft, editDraft, useAssistant } from "../../lib/assistant";
import { followSchedule, localTime, reportPlan } from "../../lib/agenda";
import { shortPath } from "../../lib/format";
import { harnessLook } from "../../lib/harness";
import { useLive, useSettings } from "../../lib/store";
import { usePalette } from "../../theme/theme";
import { fonts, radius, space } from "../../theme/tokens";
import { DeliveryEvidence } from "../conversation/DeliveryEvidence";

const ACTION_STATE: Record<string, string> = {
  unknown: "待核对",
  queued: "已排队",
  pending: "等你确认",
  running: "正在执行",
  done: "已完成",
  cancelled: "已取消",
  failed: "失败了",
  expired: "已作废",
};

/** One icon per kind of thing the assistant asks to do. */
const ACTION_ICONS: Record<
  AssistantAction["kind"],
  | "message-text-outline"
  | "keyboard-outline"
  | "plus-circle-outline"
  | "stop-circle-outline"
  | "close-circle-outline"
  | "view-dashboard-outline"
  | "restore"
> = {
  send: "message-text-outline",
  keys: "keyboard-outline",
  create: "plus-circle-outline",
  interrupt: "stop-circle-outline",
  close: "close-circle-outline",
  herdr: "view-dashboard-outline",
  resume: "restore",
  supervise: "view-dashboard-outline",
};

type Props = {
  sharedLinks: boolean;
  item: AssistantItem;
  onError: (m: string) => void;
  onView: (item: AssistantItem) => void;
};

export function ActionCard(props: Props) {
  const a = props.item.action!;
  // Editing state belongs to this exact version, never the stable chat row.
  return retiredDraft(a) ? <DraftHistory key={a.id} {...props} /> : <ActionDetails key={a.id} {...props} />;
}

function DraftHistory({ item, onError, onView, sharedLinks }: Props) {
  const p = usePalette();
  const a = item.action!;
  const [working, setWorking] = useState(false);
  const locked = useRef(false);
  const grant = useAssistant(s => historyGrant(s, item));
  const recipient = useLive(s => s.link === "online" && !!s.devices[a.device ?? ""]?.online &&
    hasDraftRecipient(item, s.agents[a.device ?? ""]));
  const [now, setNow] = useState(Date.now);
  const expiry = grant?.expiresAt;
  useEffect(() => {
    if (!expiry || expiry <= now) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2_000_000_000, Math.max(0, expiry - Date.now())));
    return () => clearTimeout(timer);
  }, [expiry, now]);
  const visible = recipient && (expiry === null || (expiry !== undefined && expiry > now));
  const discardable = useAssistant(s => visible && canDiscardDraft(s, item, now));
  const retired = retiredDraft(a, visible)!;
  async function discard() {
    if (!discardable || locked.current) return;
    locked.current = true;
    setWorking(true);
    try {
      await discardExpiredDraft(item);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      locked.current = false;
      setWorking(false);
    }
  }
  return (
    <View style={{ paddingVertical: space.sm, gap: 4 }}>
      <Text accessibilityLiveRegion="polite" style={{ fontFamily: fonts.bodySemi, color: p.ink }}>{retired.title}</Text>
      {Number.isFinite(new Date(a.createdAt).getTime()) ? (
        <Text style={{ fontSize: 12, color: p.muted }}>起草于 {localTime(a.createdAt)}</Text>
      ) : null}
      <Text style={{ fontSize: 13, lineHeight: 19, color: p.muted }}>{retired.note}</Text>
      {discardable ? (
        <Button compact textColor={p.muted} style={{ alignSelf: "flex-start" }}
          loading={working} disabled={working} onPress={() => void discard()}>
          放弃这份草稿
        </Button>
      ) : null}
      {visible ? <AgentLink item={item} onView={onView} sharedLinks={sharedLinks} /> : null}
    </View>
  );
}

/** Display only the selected original, outside the editable and copyable
 * outgoing body. Ordinary chat and delivery evidence never supply a quote. */
function SuggestionPreview({ item }: { item: AssistantItem }) {
  const p = usePalette();
  const deviceId = useSettings(s => s.deviceId);
  const name = useAssistant(s => s.name);
  const items = useAssistant(s => s.items);
  const visibleSends = useAssistant(s => s.visibleSends);
  const grants = useAssistant(s => s.grants);
  const draftSuggestions = useAssistant(s => s.draftSuggestions);
  const link = useLive(s => s.link);
  const agents = useLive(s => s.agents);
  const devices = useLive(s => s.devices);
  const [now, setNow] = useState(Date.now);
  const [expanded, setExpanded] = useState(false);
  const preview = draftSuggestion({ items, visibleSends, grants, draftSuggestions }, item,
    { link, agents, devices }, deviceId, now);
  const expiry = preview?.expiresAt;
  useEffect(() => {
    if (expiry === undefined) return;
    const timer = setTimeout(() => setNow(Date.now()), Math.min(2_000_000_000, Math.max(0, expiry - Date.now())));
    return () => clearTimeout(timer);
  }, [expiry, now]);
  if (!preview) return null;
  const long = preview.text && (preview.text.length > 160 || preview.text.split("\n").length > 4);
  return (
    <View style={{ backgroundColor: p.surface2, borderRadius: radius.sm, padding: space.sm, gap: 4 }}>
      <Text style={{ fontFamily: fonts.bodySemi, color: p.accentText, fontSize: 13 }}>
        拟稿参考 · {name}之前的建议{preview.option ? `（第 ${preview.option} 项）` : ""}
      </Text>
      {preview.text ? (
        <Text numberOfLines={long && !expanded ? 3 : undefined} style={{ color: p.ink, lineHeight: 21 }}>{preview.text}</Text>
      ) : (
        <Text style={{ color: p.muted, lineHeight: 19 }}>请在有权限的起草设备上核对建议原文。</Text>
      )}
      {long ? (
        <Button compact style={{ alignSelf: "flex-start" }} onPress={() => setExpanded(!expanded)}>
          {expanded ? "收起" : "展开建议原文"}
        </Button>
      ) : null}
      <Text style={{ fontSize: 13, lineHeight: 19, color: p.muted }}>建议内容未核实，不能证明消息已发出或对方已回复。</Text>
    </View>
  );
}

function ActionDetails({ item, onError, onView, sharedLinks }: Props) {
  const p = usePalette();
  const a = item.action!;
  const [working, setWorking] = useState<"confirm" | "save" | "cancel" | null>(null);
  const pending = a.state === "pending";
  const reviewing = useAssistant(s => pending && a.kind === "send" && !a.supervisionId && s.busy);
  const held = heldDraft(a);
  const follow = useAssistant((s) => a.kind === "send" && !pending
    ? s.affairs.find((f) => f.actionId === a.id && f.agent === a.agent && f.session === item.agentSessionKey)
    : undefined);
  const locked = useRef(false);
  const [now] = useState(Date.now);
  const agreement = follow ? followSchedule(follow, now) : pending ? reportPlan(a, a.dueAt, now) : "";
  const [body, setBody] = useState(a.text ?? "");
  const recipient = useLive((s) =>
    s.agents[a.device ?? ""]?.find((x) => x.key === a.agent && x.sessionKey === item.agentSessionKey),
  );
  const connected = useLive((s) => s.link === "online" && !!s.devices[a.device ?? ""]?.online);
  const original =
    recipient?.originalWindow &&
    (!a.origin ||
      (a.origin.device === recipient.deviceId &&
        a.origin.harness === recipient.harness &&
        a.origin.cwd === recipient.cwd &&
        a.origin.where === recipient.where));
  const unavailable = a.kind === "send" && (!connected || !recipient || !canReplyToAgent(recipient));
  const copyOnly = a.kind === "send" && (!original || !a.delivery || (!a.replyToEventId && a.after === undefined));
  const primary = draftButton(a, body, !copyOnly && !unavailable);
  const changed = primary.op === "save";
  function copyDraft() {
    if (working || locked.current || !body) return;
    if (!pendingActionIsCurrent(useAssistant.getState().items, a.id, item.id)) {
      onError("这份草稿已变化，请核对最新内容。");
      return;
    }
    void Clipboard.setStringAsync(body, { android: { isSensitive: true } }).catch(() => onError("没能复制，请再试一次。"));
  }
  async function decide(d: "confirm" | "save" | "cancel") {
    if (working || locked.current || (d !== "cancel" && (d !== primary.op || primary.disabled))) return;
    if (!pendingActionIsCurrent(useAssistant.getState().items, a.id, item.id, { cancel: d === "cancel" })) {
      onError("这份草稿已变化，请核对最新内容。");
      return;
    }
    if (changed && d === "cancel") {
      setBody(a.text ?? "");
      return;
    }
    locked.current = true;
    setWorking(d);
    try {
      if (d === "save") await editDraft(a.id, body);
      else await decideAction(a.id, d);
    } catch (e) {
      onError((e as Error).message);
    } finally {
      locked.current = false;
      setWorking(null);
    }
  }
  const receipt = actionDelivery(a);
  const ended = follow?.state === "done" || follow?.state === "cancelled";
  const label = receipt ? (ended ? "已结束跟进" : "") : stateLine(a);
  const icon = ACTION_ICONS[a.kind] ?? "send-outline";
  const tone = a.state === "failed" ? p.error : a.state === "done" ? p.skyText : pending ? p.accentText : p.faint;
  // A message says who got it, by the name the answer uses, and on which computer; the text itself is
  // shown once, in full, below (the summary repeats its first 80 characters). Older relays: the summary.
  const send = a.kind === "send" && !!a.text;
  const who = a.agentName || a.agentTitle;
  const verb = pending ? (a.replyToEventId ? "拟回复" : "拟发给") : "收件人";
  const head = send && who ? `${verb}「${who}」` : a.summary;
  const where =
    send || a.supervisionId
      ? [
          a.deviceName,
          a.origin && harnessLook(a.origin.harness, false).label,
          a.origin && (shortPath(a.origin.cwd) || a.origin.where),
          a.agentTitle && a.agentTitle !== who ? a.agentTitle : undefined,
        ]
          .filter(Boolean)
          .join(" · ")
      : "";
  return (
    <View style={{ paddingVertical: 10, paddingHorizontal: 12, gap: 7, borderRadius: 14, backgroundColor: p.dark ? p.surface : "#F0ECFC" }}>
      <View style={{ flexDirection: "row", alignItems: "center", gap: space.sm }}>
        <MaterialCommunityIcons name={icon} size={18} color={p.ink} />
        <View style={{ flex: 1 }}>
          <Text style={{ fontFamily: fonts.bodyBold, color: p.ink }}>{head}</Text>
          {where ? (
            <Text selectable style={{ color: p.muted, fontSize: 12.5, lineHeight: 18 }}>
              {where}
            </Text>
          ) : null}
        </View>
      </View>
      {send && pending && !a.supervisionId ? <SuggestionPreview item={item} /> : null}
      {send && pending && !a.supervisionId ? (
        <TextInput
          accessibilityLabel="修改草稿"
          multiline
          editable={!working && !reviewing}
          value={body}
          onChangeText={setBody}
          maxLength={4000}
          style={{
            padding: 12,
            lineHeight: 22,
            fontSize: 15.5,
            color: p.ink,
            backgroundColor: p.surface,
            borderRadius: radius.sm,
          }}
        />
      ) : send || (a.supervisionId && a.kind === "create" && a.text) ? (
        <View style={{ backgroundColor: p.surface2, borderRadius: radius.sm, padding: space.sm }}>
          <Text selectable style={{ color: p.ink, lineHeight: 21 }}>
            {a.text}
          </Text>
        </View>
      ) : null}
      {send && pending ? (
        <Text style={{ color: p.muted, fontSize: 14 }}>
          {copyOnly ? "原窗口未核验，仅保留草稿" : unavailable ? "还没发送，会话暂时不能接收" : reviewing ? "正在核对收件人和正文，尚未发送" : changed ? "保存后再确认发送" : "草稿 · 尚未发送"}
        </Text>
      ) : null}
      {send && agreement ? (
        <Text style={{ color: p.skyText, lineHeight: 21, fontFamily: fonts.bodySemi }}>
          {follow?.state === "paused" ? "已暂停 · " : ""}{agreement}
        </Text>
      ) : null}
      {send && receipt ? <DeliveryEvidence delivery={receipt} /> : null}
      {pending ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
          {send ? (
            <Button compact textColor={p.skyText} disabled={!!working || !body} onPress={copyDraft}>
              复制草稿
            </Button>
          ) : null}
          <View style={{ flex: 1 }} />
          <Button
            compact
            mode="text"
            textColor={p.muted}
            disabled={!!working}
            loading={working === "cancel"}
            onPress={() => void decide("cancel")}
          >
            {changed ? "还原" : "取消"}
          </Button>
          <Button
            compact
            mode="contained"
            disabled={reviewing || !!working || primary.disabled}
            loading={working === primary.op}
            onPress={() => void decide(primary.op)}
            style={{ borderRadius: radius.pill }}
          >
            {reviewing ? "核对中" : changed ? "保存修改" : a.replacesSupervisionId ? "确认更新" : a.kind === "supervise" ? "确认接班" : send ? "确认发送" : "确认执行"}
          </Button>
        </View>
      ) : held ? (
        <View style={{ flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: 4 }}>
          <Text style={{ flex: 1, color: p.accentText, fontSize: 13, fontFamily: fonts.bodySemi }}>
            已暂停 · 恢复后需重新确认
          </Text>
          <Button compact textColor={p.muted} disabled={!!working} loading={working === "cancel"}
            onPress={() => void decide("cancel")}>取消草稿</Button>
        </View>
      ) : label ? (
        <Text style={{ color: tone, fontSize: 13, fontFamily: fonts.bodySemi }}>{label}</Text>
      ) : null}
      {a.agent ? <AgentLink item={item} onView={onView} sharedLinks={sharedLinks} /> : null}
    </View>
  );
}

/**
 * Where an action stands. A finished one is described by its own result ("发了，它正在忙这一轮…"):
 * "已完成" in front of it read as if the agent had finished the work.
 */
function stateLine(a: AssistantAction): string {
  if (a.kind === "send" && a.state === "done") return "缺少有效回执，请核对原会话";
  if (a.kind === "send" && a.state === "running") return "正在提交 · 接收未核实";
  if (a.kind === "send" && (a.state === "queued" || a.state === "unknown")) return "结果待核对，请先查看原会话。";
  if (a.state === "pending" || !a.result) return ACTION_STATE[a.state] ?? "";
  if (a.state === "done") return a.result;
  return `${ACTION_STATE[a.state]} · ${a.result}`;
}
