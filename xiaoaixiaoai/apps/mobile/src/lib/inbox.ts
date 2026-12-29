import { originalAuthor, sameOrigin } from "./original-author.ts";
import { actionDelivery } from "./delivery-evidence.ts";
import { openAffair } from "./agenda.ts";
import type { Affair, Agent, AssistantItem, BriefSource, ProjectLink, RpcResult } from "@xiaoaixiaoai/protocol";

type Page = RpcResult<"session.events">;
export type ObservedPage = Page & { revision: number };
export type DecisionHint = { event?: string; quote?: string };
export const previewKey = (scope: string, a: Agent) =>
  ["preview", scope, a.key, a.sessionKey, a.cwd, a.where, a.harness] as const;
export const originalKey = (account: string, a?: Agent) => ["original", account, a?.cwd, a?.where, a?.harness] as const;
export const conversationId = (agent: string, session?: string) => JSON.stringify([agent, session]);
export const awaitingReceipt = (f: Affair) =>
  f.kind === "follow" && !!f.actionId && !f.turnId && openAffair(f);

export function followLink(f: Affair, a: Agent | undefined) {
  if (!a || a.isShell || !a.deviceId || !a.key.startsWith(a.deviceId + "/") ||
      f.kind !== "follow" || f.agent !== a.key || !a.sessionKey || f.session !== a.sessionKey ||
      (f.origin && !sameOrigin(a, f.origin))) return;
  const event = !f.awaitingInput && !awaitingReceipt(f) ? f.observed ?? "" : "";
  return {
    label: event ? "看原话" : f.awaitingInput ? "查看问题" : "打开会话",
    params: { agent: a.key, session: a.sessionKey, event },
  };
}

export function linkedFollow(a: Agent, affairs: Affair[]) {
  const matches = affairs.filter(
    (f) =>
      openAffair(f) &&
      f.agent === a.key &&
      !!a.sessionKey &&
      f.session === a.sessionKey &&
      (!f.origin || sameOrigin(a, f.origin)),
  );
  return matches.find((f) => f.state === "decision") ?? matches.findLast((f) => f.state !== "paused") ?? matches.at(-1);
}

function currentPage(a: Agent, page: ObservedPage | undefined): page is ObservedPage {
  return (
    !!page &&
    !!a.sessionKey &&
    page.sessionKey === a.sessionKey &&
    page.revision === a.updatedAt &&
    page.events.every((e) => e.session === a.sessionKey)
  );
}

/** A briefing provides evidence only for the precise host, directory and
 * revision it observed. An answered question must disappear from the badge
 * even if the phone still has the old briefing in its history. */
export function decisionFor(
  a: Agent,
  follow: Affair | undefined,
  source: BriefSource | undefined,
  page: ObservedPage | undefined,
): DecisionHint | undefined {
  if (a.isShell || a.errored) return;
  const review = source?.review;
  const origin = review?.origin;
  const valid = currentPage(a, page);
  if (valid) {
    const waiting = page.pendingQuestions?.[0]?.questions[0]?.question;
    if (waiting) return { quote: waiting };
    const last = page.events.findLast(
      (e) => e.kind === "assistant_message" || (e.kind === "user_message" && !e.synthetic),
    );
    if (last && a.status !== "blocked" && last.id !== follow?.observed) return;
  }
  if (follow?.state === "decision") return { event: follow.observed, quote: follow.latest };
  if (a.status === "blocked") return { quote: a.statusNote };
  if (
    !valid &&
    review?.question &&
    origin &&
    sameOrigin(a, origin) &&
    review.updatedAt === a.updatedAt &&
    source?.agent === a.key &&
    source.session === a.sessionKey
  )
    return { event: source.event, quote: review.question };
}

/** A status notice may open its own session. Only an explicit event gets
 * an original-message link, never a read marker or a newer observation. */
export function noticeLink(item: AssistantItem, a: Agent | undefined, affairs: readonly Affair[] = []) {
  const n = item.notice;
  if (item.role !== "notice" || !n || n.runtimeTask || n.service === "daily" || n.service === "digest") return;
  const session = item.agentSessionKey ?? n.agentSessionKey;
  const event = n.eventId;
  if (
    !a ||
    a.isShell ||
    !a.deviceId ||
    !n.agent ||
    n.agent !== a.key ||
    !n.agent.startsWith(a.deviceId + "/") ||
    typeof session !== "string" ||
    !session.trim() ||
    session !== a.sessionKey ||
    (n.agentSessionKey !== undefined && n.agentSessionKey !== session) ||
    (event !== undefined && (typeof event !== "string" || !event.trim() || event.length > 256))
  )
    return;
  if (n.affairId !== undefined) {
    const follow = affairs.find((f) => f.id === n.affairId);
    if (
      !follow ||
      follow.kind !== "follow" ||
      follow.agent !== a.key ||
      follow.session !== session ||
      (follow.origin && !sameOrigin(a, follow.origin))
    )
      return;
  }
  for (const source of item.sources ?? []) {
    if (source.agent !== a.key) continue;
    if (source.session !== session || (source.review && !sameOrigin(a, source.review.origin))) return;
  }
  const question = a.status === "blocked" && (n.kind === "blocked" || n.verdict === "decide");
  return {
    label: event ? "看原话" : question ? "查看问题" : "打开会话",
    params: { agent: n.agent, session, event: event ?? "" },
  };
}

export function noticeOriginal(item: AssistantItem, a: Agent | undefined, affairs: readonly Affair[] = []) {
  const target = noticeLink(item, a, affairs);
  if (target?.params.event) return target.params;
}

/** Match the snapshot the user tapped. A later summary must never stand in for an expired one. */
export function openedBrief(items: readonly AssistantItem[], id: string) {
  if (!/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,95}$/.test(id)) return;
  return items.find(
    ({ role, notice }) =>
      role === "notice" &&
      notice?.id === id &&
      notice.kind === "progress" &&
      (notice.service === "daily" || notice.service === "digest") &&
      !notice.runtimeTask,
  );
}

export function inboxEntry(
  a: Agent,
  follow: Affair | undefined,
  link: ProjectLink | undefined,
  latest: AssistantItem | undefined,
  page: ObservedPage | undefined,
  read: string | undefined,
  offline: boolean,
  hint?: DecisionHint,
  history: readonly AssistantItem[] = latest ? [latest] : [],
) {
  const valid = currentPage(a, page) ? page : undefined;
  const last = valid?.events.findLast(
    (e) => e.kind === "assistant_message" || (e.kind === "user_message" && !e.synthetic),
  );
  const question = valid?.pendingQuestions?.[0]?.questions[0]?.question;
  const original = last?.kind === "assistant_message" || last?.kind === "user_message" ? last : undefined;
  const text = original?.text;
  const assistant = original?.kind === "assistant_message";
  const decisionFollow =
    follow?.state === "decision" && (!original || !follow.observed || original.id === follow.observed);
  const known = !original && !question ? hint : undefined;
  const decision = !a.errored && (!!question || a.status === "blocked" || decisionFollow || !!known);
  const unread = !!(assistant && original.phase !== "commentary" && !original.partial && !original.truncated && original.id !== read);
  const mine = original?.kind === "user_message";
  const author = mine && valid ? originalAuthor(a, original, valid.events, history, follow ? [follow] : []) : undefined;
  const line =
    question ||
    known?.quote ||
    (decision && decisionFollow && follow?.latest) ||
    (decision && a.statusNote) ||
    text ||
    follow?.latest ||
    a.statusNote ||
    (!decision && a.preview);
  const clipped = text && line === text && ((original?.partial && !(assistant && original.phase === "commentary")) || original?.truncated);
  const clean =
    mine && text === line
      ? text
      : line
        ? line
            .replace(/\*\*([^*\n]+)\*\*/g, "$1")
            .replace(/\x60([^\x60\n]+)\x60/g, "$1")
            .replace(/\s+/g, " ")
            .trim()
        : "";
  const prefix = !question && text === line ?
    assistant && original.phase === "commentary" ? "公开进度 · " : author ? author + " · " : "" : "";
  const label = a.errored
    ? "出错了"
    : decision
      ? "等你决定"
      : follow?.state === "paused"
        ? "已暂停"
        : follow?.state === "replied"
          ? "有回信"
          : follow
            ? awaitingReceipt(follow) ? "待核对接收" : "跟进中"
            : a.status === "working"
              ? "进行中"
              : "";
  const at = original?.ts || follow?.latestAt || latest?.ts || a.observation?.at || a.updatedAt || a.statusSince || 0;
  const anchor = question
    ? undefined
    : known?.event
      ? known.event
      : decision && decisionFollow
        ? follow?.observed
        : unread
          ? original?.id
          : undefined;
  const priority = decision
    ? 5
    : unread && follow && follow.state !== "paused"
      ? 4
      : a.errored
        ? 3
        : unread
          ? 2
          : follow && follow.state !== "paused"
            ? 1
            : 0;
  return {
    a,
    link,
    follow,
    at,
    unread,
    decision,
    anchor,
    priority,
    label,
    offline,
    preview: follow && awaitingReceipt(follow) && !decision && !a.errored
      ? follow.problem || "还没确认接收，先别重复发送。"
      : clean ? prefix + clean + (clipped ? " · 原文不完整" : "") : "",
  };
}
export type InboxEntry = ReturnType<typeof inboxEntry>;
export const sortInbox = (x: InboxEntry, y: InboxEntry) =>
  y.priority - x.priority || y.at - x.at || x.a.key.localeCompare(y.a.key);

/** Classification is independent of read receipts. Offline snapshots
 * have no live activity, and a question always keeps its own destination. */
export function inboxSections(rows: readonly InboxEntry[]) {
  const sections = ["要我决定", "正在忙", "最近消息"].map(title => ({ title, data: [] as InboxEntry[] }));
  for (const row of rows) {
    const { a } = row;
    const busy = !row.offline && !a.errored && (a.observation ? a.observation.phase === "running" : a.status === "working");
    sections[row.decision ? 0 : busy ? 1 : 2]!.data.push(row);
  }
  return sections.filter(s => s.data.length);
}

export function messageTime(at: number, today = new Date()) {
  if (!at || !Number.isFinite(at)) return "";
  const date = new Date(at);
  const clock = String(date.getHours()).padStart(2, "0") + ":" + String(date.getMinutes()).padStart(2, "0");
  if (date.toDateString() === today.toDateString()) return clock;
  const yesterday = new Date(today);
  yesterday.setDate(today.getDate() - 1);
  if (date.toDateString() === yesterday.toDateString()) return "昨天 " + clock;
  const year = date.getFullYear() === today.getFullYear() ? "" : date.getFullYear() + "/";
  return year + (date.getMonth() + 1) + "/" + date.getDate() + " " + clock;
}

export function inboxSearch(a: Agent, device: string | undefined, link: ProjectLink | undefined, query: string) {
  if (!query.trim()) return true;
  const haystack = [a.title, a.name, a.where, a.cwd, a.harness, a.key, device, link?.project, link?.role, link?.goal]
    .join(" ")
    .normalize("NFKC")
    .toLowerCase();
  return query
    .trim()
    .toLowerCase()
    .normalize("NFKC")
    .split(/\s+/)
    .every((word) => haystack.includes(word));
}

/** Limit concurrent phone RPCs. Check the signal again when a queued row reaches the front. */
export function previewPool(limit = 3) {
  const waiting: (() => void)[] = [];
  let running = 0;
  return async function request<T>(signal: AbortSignal, load: () => Promise<T>) {
    if (running >= limit) await new Promise<void>((resolve) => waiting.push(resolve));
    else running++;
    try {
      if (signal.aborted) throw new Error("已离开消息页");
      return await load();
    } finally {
      const next = waiting.shift();
      if (next) next();
      else running--;
    }
  };
}

type AgentCardLink = {
  label: string;
  params?: { agent: string; session: string; event: string };
  canDraft: boolean;
  followId?: string;
};

/** Only a receipt reconciled with this turn can identify the sent message.
 * after and replyToEventId are the context BEFORE a send, even on old cards. */
export function agentCardLink(item: AssistantItem, a: Agent | undefined, affairs: readonly Affair[] = []): AgentCardLink | undefined {
  if (!a || !a.deviceId || !a.key.startsWith(a.deviceId + "/")) return;
  const act = item.action;
  if (item.notice) {
    const target = noticeLink(item, a, affairs);
    if (!target || act) return;
    const followId = item.notice.affairId;
    const follow = followId ? affairs.find((f) => f.id === followId) : undefined;
    if ((follow?.actionId && !follow.turnId) || (follow?.takeover && item.notice.kind === "reminder")) {
      return { label: "打开会话", params: { ...target.params, event: "" }, canDraft: false, followId };
    }
    return { ...target, followId, canDraft: !follow?.takeover && !!item.agentSessionKey && !!target.params.event };
  }
  if (item.role !== "assistant" || !act || act.agent !== a.key ||
      (act.device !== undefined && act.device !== a.deviceId) ||
      (act.supervisionTarget?.sessionKey !== undefined && act.supervisionTarget.sessionKey !== a.sessionKey) ||
      (act.origin && !sameOrigin(a, act.origin))) return;
  const session = item.agentSessionKey;
  if (session === undefined) {
    // Legacy terminal operations never claimed a particular conversation.
    if (act.kind === "send" && act.delivery) return;
    return { label: "终端与上下文", canDraft: false };
  }
  if (a.isShell || typeof session !== "string" || !session.trim() || session !== a.sessionKey) return;
  const params = { agent: a.key, session, event: "" };
  const open = { label: "打开会话", params, canDraft: false };
  if (act.kind !== "send") return open;
  const d = act.delivery;
  const event = (id?: string | null): id is string => typeof id === "string" && !!id.trim() && id.length <= 256;
  if (act.state === "pending" && (!d || d.status === "unknown")) {
    const previous = act.replyToEventId ?? act.after;
    if (event(previous)) return { label: "看上次原话", params: { ...params, event: previous }, canDraft: false };
  }
  if (act.state === "queued" || act.state === "unknown" || act.state === "running") {
    const follow = act.id && affairs.find((f) => f.actionId === act.id && !f.takeover && awaitingReceipt(f) && followLink(f, a));
    return follow ? { ...open, followId: follow.id } : open;
  }
  const receipt = actionDelivery(act);
  if (receipt?.status !== "accepted" || !receipt.originalId) return open;
  const reply = receipt.replyId;
  const confirmed = reply ?? receipt.originalId;
  const takenOver = affairs.some(f => f.takeover && f.actionId === act.id && f.agent === a.key && f.session === session);
  return { label: "看原话", params: { ...params, event: confirmed }, canDraft: !takenOver && !!reply && !!act.text?.trim() };
}

/** The UI renders immutable store items. Recheck the card, the terminal and
 * the actual destination when a finger lifts, including replaced drafts. */
export function currentAgentCardLink(
  item: AssistantItem, agent: Agent, target: AgentCardLink, live: Agent | undefined,
  items: readonly AssistantItem[], affairs: readonly Affair[],
) {
  if (!live || items.find((row) => row.id === item.id) !== item || live.sessionKey !== agent.sessionKey ||
      live.deviceId !== agent.deviceId || live.harness !== agent.harness || live.cwd !== agent.cwd || live.where !== agent.where) return false;
  const next = agentCardLink(item, live, affairs);
  return !!next && next.label === target.label && next.followId === target.followId && next.canDraft === target.canDraft &&
    next.params?.agent === target.params?.agent && next.params?.session === target.params?.session &&
    next.params?.event === target.params?.event;
}

const comparableMessage = (text: string) => text.trim().replace(/\r\n/g, "\n");

/** Only warn about a matching unresolved submission in this exact conversation.
 * This transient comparison key contains the original texts. Never log or persist it. */
export function pendingSendFingerprint(
  agent: Agent | undefined,
  items: readonly AssistantItem[],
  affairs: readonly Affair[],
  text: string,
): string | null {
  const body = comparableMessage(text);
  if (!body || !agent?.sessionKey || agent.isShell) return null;
  const matches = new Set<string>();
  const settled = new Set<string>();
  for (const item of items) {
    const act = item.action;
    if (act?.kind !== "send" || !agentCardLink(item, agent)?.params) continue;
    // An unconfirmed draft also starts with an "unknown" delivery placeholder.
    if (act.state !== "queued" && act.state !== "unknown" && act.state !== "running") {
      settled.add(act.id);
      continue;
    }
    if (act.text && comparableMessage(act.text) === body)
      matches.add(JSON.stringify(["send", act.id || item.id, act.delivery?.requestId, act.text]));
  }
  // Clearing chat leaves the follow intact. Conversely a final card can
  // arrive first, before the follow gets its turn id or is removed.
  for (const f of affairs) {
    if (!f.actionId || settled.has(f.actionId) || f.takeover || !awaitingReceipt(f) || !followLink(f, agent)) continue;
    if (f.text && comparableMessage(f.text) === body)
      matches.add(JSON.stringify(["follow", f.id, f.actionId, f.text]));
  }
  if (!matches.size) return null;
  return JSON.stringify([
    agent.deviceId, agent.key, agent.sessionKey, agent.harness, agent.cwd, agent.where, text, [...matches].sort(),
  ]);
}
