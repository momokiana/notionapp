import {
  conversationHead,
  type Affair,
  type AffairCommand,
  type Agent,
  type RpcResult,
} from "@xiaoaixiaoai/protocol";

export const active = (a: Affair) => a.state !== "done" && a.state !== "cancelled";

/** A progress reply retires only a no-reply promise. A missed, late or
 * unverified reply cannot silence an overdue commitment. */
export function answeredInTime(a: Affair) {
  return !!a.onlyIfNoReply && a.dueAt !== undefined && a.replyReceivedAt !== undefined && a.replyReceivedAt <= a.dueAt;
}

export function changeAffair(a: Affair, command: AffairCommand, now: number): Affair {
  if (!active(a) && command.op !== "reschedule") throw new Error("这件事已结束。");
  switch (command.op) {
    case "cancel":
      return { ...a, state: "cancelled", nextCheck: undefined };
    case "done":
      return { ...a, state: "done", nextCheck: undefined };
    case "pause": {
      if (a.state === "paused") return a;
      const pausedFrom = a.state === "decision" || a.state === "replied" ? a.state : "waiting";
      return { ...a, state: "paused", pausedFrom, nextCheck: undefined };
    }
    case "resume":
      if (a.state !== "paused") return a;
      return { ...a, state: a.pausedFrom ?? "waiting", pausedFrom: undefined, nextCheck: a.agent ? now : undefined };
    case "reschedule":
      if (a.state === "cancelled" || (!active(a) && a.kind === "follow")) throw new Error("请重新交代这件事。");
      return {
        ...a,
        dueAt: future(command.dueAt, now),
        reportedAt: undefined,
        state: a.state === "done" ? "waiting" : a.state,
      };
    default:
      throw new Error("未知操作。");
  }
}

export function future(t: unknown, now: number): number {
  if (typeof t !== "number" || !Number.isSafeInteger(t) || t <= now || t > now + 3660 * 86400000)
    throw new Error("请指定未来的时间。");
  return t;
}

export function deadline(a: Affair, now: number): Affair | undefined {
  if (!active(a) || a.state === "paused" || a.reportedAt || !a.dueAt || a.dueAt > now) return;
  return { ...a, reportedAt: now, state: a.kind === "reminder" ? "done" : a.state };
}

export const originOf = (a: Agent): NonNullable<Affair["origin"]> => ({
  device: a.deviceId,
  harness: a.harness,
  cwd: a.cwd,
  where: a.where,
});

export function sameOrigin(origin: Affair["origin"], a: Agent) {
  return (
    !origin ||
    (origin.device === a.deviceId && origin.harness === a.harness && origin.cwd === a.cwd && origin.where === a.where)
  );
}

export function followsTarget(f: Affair, a: Agent) {
  return f.agent === a.key && !!f.session && f.session === a.sessionKey && !a.isShell && sameOrigin(f.origin, a);
}

type Page = RpcResult<"session.events">;
/** Messages can move off the newest page while a long turn is running.
 * Only the newest page owns status and pending prompts. Older pages can
 * supply history, never authority or the state of another session. */
export async function followHistory(a: Affair, first: Page, read: (before: string) => Promise<Page>): Promise<Page> {
  let result = first;
  const cursors = new Set<string>();
  while (result.more && result.nextBefore && cursors.size < 3) {
    if (result.sessionKey !== a.session || result.events.some((e) => e.session !== a.session)) break;
    const found = result.events.some((e) =>
      a.turnId
        ? e.turnId === a.turnId && (!a.actionId || (e.kind === "user_message" && !e.synthetic))
        : e.id === a.anchor,
    );
    if (found || cursors.has(result.nextBefore)) break;
    cursors.add(result.nextBefore);
    const older = await read(result.nextBefore);
    if (older.sessionKey !== a.session || older.events.some((e) => e.session !== a.session))
      throw new Error("历史记录来自不同会话。");
    const events = [...new Map([...older.events, ...result.events].map((e) => [e.id, e])).values()];
    result = { ...result, events, more: older.more, nextBefore: older.nextBefore };
  }
  return result;
}

export function observe(a: Affair, agent: Agent, page: Page, now: number): Affair {
  const next: Affair = { ...a, nextCheck: now + 60_000, problem: undefined };
  if (a.awaitingInput) {
    Object.assign(next, {
      state: "waiting",
      awaitingInput: undefined,
      observed: undefined,
      latest: undefined,
      latestAt: undefined,
    });
  }
  if (!followsTarget(a, agent) || page.sessionKey !== a.session || page.events.some((e) => e.session !== a.session)) {
    return { ...a, problem: "原会话已切换，请核对。", state: "paused", nextCheck: undefined };
  }
  const question = page.pendingQuestions?.find((q) => q.state !== "readonly") ?? page.pendingQuestions?.[0];
  const tail = page.events.findLast((e) => e.kind === "user_message" && !e.synthetic);
  // Do not attribute an unrelated pending prompt to an older request that has already scrolled out.
  const pinned = page.events.findIndex((e) => (a.turnId ? e.turnId === a.turnId : e.id === a.anchor));
  if (pinned < 0 && (tail || page.more || question || page.events.length)) {
    if (tail && tail.ts > a.createdAt && (!a.turnId || (tail.turnId && a.turnId !== tail.turnId)))
      return { ...a, state: "paused", takeover: true, nextCheck: undefined, problem: "原会话已有新一轮，跟进已暂停。" };
    return { ...next, problem: "尚未在这页找到原消息，等待核对。" };
  }
  // A later human input also takes over when a client omits the turn id
  // or appends input to the same turn. An old model response may arrive last.
  const originalIndex = a.turnId
    ? page.events.findIndex((e) => e.turnId === a.turnId && e.kind === "user_message" && !e.synthetic)
    : pinned;
  const start = originalIndex >= 0 ? originalIndex : pinned;
  if (
    start >= 0 &&
    page.events.some(
      (e, i) =>
        i > start &&
        e.kind === "user_message" &&
        !e.synthetic &&
        (!a.turnId || e.turnId !== a.turnId || e.text !== a.text),
    )
  )
    return { ...a, state: "paused", takeover: true, nextCheck: undefined, problem: "原会话已有新一轮，跟进已暂停。" };
  // Repeated copies of exactly the same input are ambiguous, not proof of takeover.
  if (a.actionId && a.turnId) {
    const inputs = page.events.filter((e) => e.turnId === a.turnId && e.kind === "user_message" && !e.synthetic);
    const original = inputs[0];
    if (
      inputs.length !== 1 ||
      original?.kind !== "user_message" ||
      original.partial ||
      original.truncated ||
      original.text !== a.text
    )
      return { ...next, problem: "还没核对到本次委托的完整原文，正在等待同步。" };
  }
  // Evidence is monotonic. Keep the first reply across subsequent progress,
  // an offline check, a decision prompt and a service restart.
  if (a.replyReceivedAt === undefined) {
    const reply =
      originalIndex < 0
        ? undefined
        : page.events.find(
            (e, i) =>
              i > originalIndex &&
              e.kind === "assistant_message" &&
              e.phase !== "commentary" &&
              !e.partial &&
              !e.truncated &&
              !!e.text.trim() &&
              (!a.turnId || e.turnId === a.turnId),
          );
    if (reply) next.replyReceivedAt = Math.min(now, reply.ts || now);
  }
  if (agent.errored && !question) return { ...next, state: "waiting", problem: "对方运行出错，请查看原话。" };
  if (question || agent.status === "blocked") {
    const latest = page.events.findLast(
      (e) => e.kind === "assistant_message" || (e.kind === "user_message" && !e.synthetic),
    );
    const body =
      latest?.kind === "assistant_message" && latest.phase !== "commentary" && !latest.partial && !latest.truncated
        ? latest.text
        : undefined;
    const observed = question?.callId ?? conversationHead(page.events) ?? a.observed;
    return {
      ...next,
      state: "decision",
      awaitingInput: true,
      latestAt: a.awaitingInput && observed === a.observed ? a.latestAt : now,
      observed,
      latest: (
        question?.questions.map((q) => q.question).join("\n") ||
        body ||
        agent.statusNote ||
        "需要查看原会话中的问题。"
      ).slice(0, 2000),
    };
  }
  const index = page.events.findIndex((e) => e.id === a.anchor);
  if (index < 0 && !a.turnId) return { ...next, problem: "上次原话不在当前记录中，等待补读。" };
  const events = a.turnId ? page.events.filter((e) => e.turnId === a.turnId) : page.events.slice(index + 1);
  const reply = events.findLast((e) => e.kind === "assistant_message");
  const user = events.findLast((e) => e.kind === "user_message" && !e.synthetic);
  if (reply?.kind !== "assistant_message" || reply.phase === "commentary" || reply.partial || reply.truncated || !reply.text.trim()) return next;
  if (a.actionId && user && events.indexOf(reply) < events.indexOf(user))
    return { ...next, problem: "回复早于本次委托，等待新回信。" };
  if (reply.id === next.observed && next.state !== "waiting") return next;
  // "replied" records receipt of a complete message. Only Astra can
  // decide whether its content is progress, a decision or a final result.
  return {
    ...next,
    latest: reply.text.slice(0, 2000),
    latestAt: reply.ts || now,
    observed: reply.id,
    state: "replied",
  };
}
