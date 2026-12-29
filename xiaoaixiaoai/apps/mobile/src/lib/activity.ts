import {
  matchesSupervisionHistory, supervisionFacts, type ProjectLink, type Agent, type AgentGrant, type AssistantItem,
  type AssistantWork, type Affair, type Device, type Supervision, type SupervisionCheck,
} from "@xiaoaixiaoai/protocol";
import { grantPresent } from "./draft-suggestion.ts";
import { workLabels, retiredDraft, workOperations } from "./assistant-work.ts";
import { actionDelivery } from "./delivery-evidence.ts";

export type Activity = {
  kind: "watch" | "work" | "card" | "notice" | "agenda";
  id: string;
  title: string;
  label: string;
  time: number;
  note?: string;
  waiting?: boolean;
  risk?: string;
  decision?: string;
  decisionId?: string;
  history?: boolean;
  watchId?: string;
};

export function activityLink({ kind, id, watchId }: Pick<Activity, "kind" | "id" | "watchId">) {
  if (watchId) return { pathname: "/progress" as const, params: { kind: "watch", id: watchId } };
  return kind === "agenda" ? { pathname: "/affairs" as const, params: { affair: id } }
    : { pathname: "/progress" as const, params: { kind, id } };
}

// No title, timestamp, similarity or most recent item can select a handoff.
export function handoffFor(item: AssistantItem, watches: readonly Supervision[]) {
  const id = item.supervisionId ?? item.action?.supervisionId ?? item.action?.supervisionDraft?.id;
  if (!id || item.dialogue?.excluded) return;
  const matches = watches.filter(s => s.id === id);
  return matches.length === 1 ? matches[0] : undefined;
}

export function authorizedWatches(records: Supervision[], grants: AgentGrant[] | undefined,
  live: { link: string; devices: Record<string, Pick<Device, "online" | "kind">>;
    agents: Record<string, Agent[]>; projects?: readonly ProjectLink[] }, now: number) {
  let deadline = Infinity;
  const watches: Supervision[] = [];
  if (live.link !== "online" || !grants) return { watches, deadline };
  const directory = Object.values(live.agents).flat();
  for (const s of records) {
    const matching = grants.filter(g => g.target.agent === s.agent &&
      (!s.session || g.target.session === s.session) && (!s.assignment || g.target.session === s.assignment.session));
    const grant = matching[0];
    if (!grant || matching.length !== 1 || grant.version !== s.grantVersion ||
        !grant.capabilities.includes("read") || !grant.capabilities.includes("follow") ||
        !grant.capabilities.includes("background")) continue;
    const host = live.devices[grant.target.device];
    if (!host || (host.kind && host.kind !== "host")) continue;
    const present = grantPresent(grant, directory);
    if (!present && directory.some(a => a.key === grant.target.agent)) continue;
    const historyOnly = s.historyOnly || !host.online || !present;
    if (historyOnly) {
      // The relay must still be connected. Only a retained handoff can
      // survive a missing computer, never a live task or a legacy card.
      const issuer = grant.source === "pairing" ? grant.issuedBy === grant.target.device :
        grant.issuedBy === "admin" || live.devices[grant.issuedBy]?.kind === "viewer";
      if (host.kind !== "host" || !issuer ||
          !matchesSupervisionHistory(s, grant, live.projects ?? [], now)) continue;
    }
    if (grant.expiresAt !== null) {
      if (!(grant.expiresAt > now)) continue;
      deadline = Math.min(deadline, grant.expiresAt);
    }
    if (!s.endedAt && s.expiresAt > now) deadline = Math.min(deadline, s.expiresAt);
    watches.push(historyOnly && !s.historyOnly ? { ...s, historyOnly: true } : s);
  }
  return { watches, deadline };
}

export function watchLabel(s: Supervision, now: number) {
  if (s.legacyReceiptOnly) return "仅有接班回执";
  if (s.endReason) return ({ expired: "到期结束", stopped: "已停止", replaced: "已改约", limit: "已到跟进上限",
    takeover: "原会话有新委托", permission: "授权已变更", reassigned: "分工已变更" }[s.endReason]) + (s.handover?.state === "pending" ? " · 待交班" : "");
  return s.endedAt ? "已结束" : s.expiresAt <= now ? "已到期，等待同步" : "值守中";
}

export function checkLabel(c: SupervisionCheck) {
  return { running: "正在核对", missed: "漏查", failed: "巡查失败", read: "仅读取",
    reviewed: "已审查", proposed: "提出跟进" }[c.outcome];
}

export function watchSummary(s: Supervision) {
  const checks = s.checks ?? [];
  const { reads, reviews: reviewed, missed, failed, latest, latestReview: review } = supervisionFacts(s);
  const count = checks.length ? ["读取 " + reads + " 次", "审查 " + reviewed + " 次",
    failed && "失败 " + failed + " 次", missed && "漏查 " + missed + " 次"].filter(Boolean).join(" · ") : "暂无可核实的巡查记录";
  const report = s.handover && "summary" in s.handover ? s.handover : undefined;
  const risk = [failed && "失败 " + failed + " 次", missed && "漏查 " + missed + " 次",
    s.historyOnly && "原会话暂离线", s.legacyReceiptOnly && "巡查情况无法核实"].filter(Boolean).join(" · ");
  const summary = report?.summary ?? review?.assessment ?? (s.legacyReceiptOnly ? "只留下了接班时的约定。"
    : s.endedAt ? "值守已结束，没有留下可核实的方向判断。"
      : latest?.excerpt ? "已读到进展，尚无方向判断。" : "还没有读到可核对的进展。");
  return { latest, review, count, risk, summary, report };
}

/** Each decision is reachable. The newest one lives on its watch in the
 * combined list. Other decisions retain their own row and notification id. */
export function visibleActivity(rows: Activity[], filter: string) {
  const shown = new Set(rows.filter(row => row.kind === "watch").map(row => row.decisionId));
  return rows.filter(row => !row.history && (filter === "all"
    ? !row.watchId || (row.waiting && !shown.has(row.id))
    : row.kind === filter || (filter === "work" && row.kind === "card")));
}

export function updatedDecision(item: AssistantItem, watch: Supervision | undefined) {
  const h = watch?.handover;
  return !!(h && "decision" in h && h.decision && item.supervisionId === watch?.id &&
    item.notice?.verdict === "decide" && item.notice.ts <= h.at && h.replaces?.includes(item.id));
}

export function activityRows(input: {
  watches: Supervision[]; items: AssistantItem[]; sends: AssistantItem[];
  works: AssistantWork[]; affairs: Affair[]; now: number;
}) {
  const rows: Activity[] = [];
  const { watches, items, sends, works, affairs, now } = input;
  for (const s of watches) {
    const { summary, report, risk } = watchSummary(s);
    const decision = items.filter(i => i.notice?.verdict === "decide" && handoffFor(i, watches) === s && !updatedDecision(i, s))
      .sort((a, b) => b.notice!.ts - a.notice!.ts)[0];
    const open = report?.decision === "open";
    const waiting = !!decision || report?.state === "decide" || open;
    rows.push({ kind: "watch", id: s.id, title: s.assignment ? s.assignment.project + " · " + s.assignment.role : s.scope || s.goal,
      label: watchLabel(s, now), time: Math.max(decision?.notice?.ts ?? 0, report?.at ?? 0,
        s.endedAt ?? s.checks?.at(-1)?.at ?? s.confirmedAt ?? s.createdAt),
      decision: open ? report.next : decision?.notice?.details || decision?.notice?.body || (waiting ? report?.next : undefined),
      waiting, decisionId: open ? undefined : decision?.id, risk, note: summary });
  }
  for (const w of works) {
    const history = !workOperations(w.state).length;
    rows.push({ kind: "work", id: w.id, title: history ? "已结束的委托" : w.title,
      label: workLabels[w.state], time: w.updatedAt, waiting: !history && (w.verify || w.state === "open"), history });
  }
  for (const a of affairs) {
    if (a.state === "done" || a.state === "cancelled") continue;
    rows.push({ kind: "agenda", id: a.id, title: a.text, time: a.latestAt ?? a.createdAt,
      label: a.state === "paused" ? "已暂停" : a.kind === "follow" ? "跟进" : a.kind === "todo" ? "待办" : "提醒",
      note: a.latest ?? (a.dueAt ? "约在 " + activityTime(a.dueAt) : undefined), waiting: a.state === "decision" });
  }
  for (const item of items) {
    const n = item.notice;
    if (n) {
      const watch = handoffFor(item, watches);
      if (item.supervisionId && !watch) continue;
      const updated = updatedDecision(item, watch);
      rows.push({ kind: "notice", id: item.id, title: n.title, label: updated ? "已更新" : n.stage || "通知", note: n.body,
        time: n.ts, waiting: n.verdict === "decide" && !updated, watchId: watch?.id });
    }
    const a = item.action;
    if (!a || (a.kind === "send" && !a.supervisionId && !sends.includes(item))) continue;
    if (a.kind === "supervise" && a.state === "done") continue;
    if (a.supervisionId && !handoffFor(item, watches)) continue;
    if (handoffFor(item, watches) && a.state !== "pending") continue;
    const delivery = actionDelivery(a);
    const label = a.state === "pending" ? "待确认" : a.held ? "草稿已暂停" :
      a.state === "failed" || delivery?.status === "rejected" ? "操作失败" :
      delivery?.status === "accepted" ? "原会话已接收"
      : delivery?.status === "queued" ? "已排队" : a.kind === "send" ? "核对投递" : "操作记录";
    rows.push({ kind: "card", id: item.id, time: a.doneAt ?? item.ts, waiting: a.state === "pending", label,
      title: retiredDraft(a, true)?.title ?? (a.kind === "send" ? "给" + (a.agentName || a.agentTitle || "原会话") + "的消息" : a.summary) });
  }
  // Keep the latest check-in visible alongside decisions. Recency changes
  // display order only, never the target of a read, reply or action.
  const priority = (row: Activity) => row.waiting ? (row.kind === "watch" || row.kind === "notice" ? 5 : 4)
    : row.kind === "watch" && now - row.time < 86_400_000 ? row.risk ? 3 : 2 : 1;
  return rows.sort((a, b) => priority(b) - priority(a) || b.time - a.time);
}

export function activityTime(ts: number) {
  const d = new Date(ts);
  const two = (n: number) => String(n).padStart(2, "0");
  return (d.getMonth() + 1) + "月" + d.getDate() + "日 " + two(d.getHours()) + ":" + two(d.getMinutes());
}
