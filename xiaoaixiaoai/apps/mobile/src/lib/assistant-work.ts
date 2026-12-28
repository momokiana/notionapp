import type { AssistantAction, AssistantItem, AssistantWork, AssistantWorkCommand } from "@xiaoaixiaoai/protocol";
import { heldDraft } from "./assistant-sync.ts";
import { actionDelivery } from "./delivery-evidence.ts";

type Operation = AssistantWorkCommand["op"];

export const workLabels: Record<AssistantWork["state"], string> = {
  open: "待接续",
  paused: "已暂停",
  taken: "你已接手",
  cancelled: "已取消",
  completed: "委托已结束",
};
export const operationLabels: Record<Operation, string> = {
  pause: "暂停",
  resume: "恢复",
  takeover: "我来接手",
  cancel: "取消委托",
};

/** Available controls are a view of the state machine. The relay still
 * checks pairing, authority, exact item and version for every operation. */
export function workOperations(state: AssistantWork["state"]): Operation[] {
  switch (state) {
    case "open": return ["pause", "takeover", "cancel"];
    case "paused": return ["resume", "takeover", "cancel"];
    case "taken": return ["resume", "cancel"];
    default: return [];
  }
}

export function currentWorkCommand(works: readonly AssistantWork[], command: AssistantWorkCommand) {
  const work = works.find(w => w.id === command.id);
  return !!work && work.version === command.version && workOperations(work.state).includes(command.op);
}

/** Retired send cards are status records. Even the legacy summary can contain
 * a copy of the old body. A paused draft also has state=cancelled on the wire. */
export function retiredDraft(action: AssistantAction, identifyRecipient = false) {
  if (action.kind !== "send" || (action.state !== "cancelled" && action.state !== "expired") || heldDraft(action)) return;
  const who = identifyRecipient && (action.agentName || action.agentTitle);
  const title = who ? `给「${who}」的草稿` : "草稿";
  if (action.state === "cancelled")
    return { title: title + "已取消 · 未发送", note: "这份草稿不能再发送。聊天记录仍保留。" };
  return { title: title + "已失效 · 未发送", note: "旧确认已过期，发送前需重新核对和确认。" };
}

/** Group only the viewer's projected cards. No title, conversation, recent
 * focus or tool label can select a recipient or establish delivery. */
export function workOverview(works: readonly AssistantWork[], sends: readonly AssistantItem[]) {
  const active: AssistantWork[] = [];
  const history: AssistantWork[] = [];
  for (const w of works) (workOperations(w.state).length ? active : history).push(w);
  const recent = (a: AssistantWork, b: AssistantWork) => b.updatedAt - a.updatedAt;
  active.sort(recent);
  history.sort(recent);
  const drafts: AssistantItem[] = [];
  const deliveries: AssistantItem[] = [];
  const retired: AssistantItem[] = [];
  const pending: AssistantItem[] = [], paused: AssistantItem[] = [], checking: AssistantItem[] = [];
  const received: AssistantItem[] = [], failed: AssistantItem[] = [];
  for (let i = sends.length - 1; i >= 0; i--) {
    const item = sends[i]!;
    const a = item.action;
    if (item.role !== "assistant" || a?.kind !== "send") continue;
    if (a.state === "pending" || heldDraft(a)) {
      drafts.push(item);
      (a.state === "pending" ? pending : paused).push(item);
    } else if (retiredDraft(a)) retired.push(item);
    else {
      deliveries.push(item);
      const receipt = actionDelivery(a);
      if (receipt?.status === "accepted") received.push(item);
      else if (a.state === "failed" || receipt?.status === "rejected") failed.push(item);
      else checking.push(item);
    }
  }
  const label = [
    pending.length && `草稿待确认 ${pending.length}`,
    paused.length && `草稿暂停 ${paused.length}`,
    checking.length && `待核对 ${checking.length}`,
    active.length && `${active.length} 件委托`,
  ].filter(Boolean).join(" · ") || (deliveries.length ? `近期代发 ${deliveries.length}` : "");
  return { active, history, drafts, deliveries, retired, label, pending, paused, checking, received, failed };
}

type WorkRow =
  | { kind: "heading"; title: string; count: number }
  | { kind: "history"; title: string; count: number }
  | { kind: "work"; work: AssistantWork }
  | { kind: "send"; item: AssistantItem };

/** Closed work may quote an earlier draft verbatim. It has no action id, so
 * never correlate by title or infer a current draft from a historical job. */
export function workRows(works: readonly AssistantWork[], sends: readonly AssistantItem[], showHistory = false) {
  const { active, history, pending, paused, checking, received, failed, retired } = workOverview(works, sends);
  const list: WorkRow[] = [];
  function group(title: string, entries: WorkRow[]) {
    if (entries.length) list.push({ kind: "heading", title, count: entries.length }, ...entries);
  }
  function cards(title: string, entries: AssistantItem[]) {
    group(title, entries.map(item => ({ kind: "send", item })));
  }
  cards("待确认的草稿", pending);
  cards("已暂停的草稿", paused);
  cards("接收情况待核对", checking);
  group("还在手上的委托", active.map(work => ({ kind: "work", work })));
  cards("代发失败", failed);
  cards("原会话已接收", received);
  cards("已取消或失效的草稿", retired);
  if (history.length) {
    list.push({ kind: "history", title: "委托历史", count: history.length });
    if (showHistory) for (const work of history) list.push({ kind: "work", work });
  }
  return list;
}
