import { randomUUID } from "node:crypto";
import {
  canReplyToAgent,
  conversationHead,
  deliveryText,
  isRuntimeRequestId,
  reconcileDelivery,
  type Agent,
  type AssistantAction,
  type AssistantDraftSuggestion,
  type AssistantItem,
  type ImageSource,
  type RpcResult,
  type Supervision,
} from "@xiaoaixiaoai/protocol";
import type { EventInput } from "../eventlog.ts";
import { originOf, sameOrigin } from "./affairs.ts";
import type { AgentDirectory } from "./agent-directory.ts";
import { validPage } from "./project-bindings.ts";
import { replyTarget } from "./reply-draft.ts";
import { clip } from "./speech.ts";
import type { AssistantHost } from "./assistant-ports.ts";
import { newId, ACTION_TTL_MS } from "./assistant-format.ts";
import type { StoredSupervision } from "./supervisions.ts";
import type { ReplyWriter } from "./reply-writer.ts";
import { checkBody, draftAnchor, type DraftControls } from "./draft-controls.ts";
import type { Permissions } from "./permissions.ts";
import type { Terms } from "./recipient-routing.ts";
import type { DraftReference } from "./conversation-context.ts";

function newDelivery(): NonNullable<AssistantAction["delivery"]> {
  return { requestId: randomUUID(), status: "unknown" };
}

type DraftChanges = Pick<AssistantAction, "text"> & Terms;
type References = { checks: readonly DraftReference[]; selected?: DraftReference };

export function supervisionTarget(a: Agent): NonNullable<AssistantAction["supervisionTarget"]> {
  return {
    sessionKey: a.sessionKey,
    status: a.status,
    statusSince: a.statusSince,
    statusNote: a.statusNote,
    turn: a.turn,
  };
}

function sameSupervisionTarget(
  expected: ReturnType<typeof supervisionTarget>,
  target: ReturnType<typeof supervisionTarget>,
): boolean {
  return (
    expected.sessionKey === target.sessionKey &&
    expected.status === target.status &&
    expected.statusSince === target.statusSince &&
    expected.statusNote === target.statusNote &&
    expected.turn === target.turn
  );
}

interface Ports {
  permissions: Permissions;
  now: () => number;
  closed: () => boolean;
  items: () => readonly AssistantItem[];
  put: (item: AssistantItem, broadcast?: boolean) => AssistantItem;
  event: (e: EventInput) => void;
  agentByKey: (key: string) => Agent | undefined;
  matchesSupervision: (s: Supervision, a: Agent, d?: AgentDirectory) => boolean;
  supervisions: () => readonly StoredSupervision[];
  execute: (it: AssistantItem) => Promise<AssistantAction>;
  ask: AssistantHost["call"];
  readReply: ReplyWriter["readReply"];
  claimDraft: (source: AssistantItem | symbol, card: string, agent?: string) => (prior: string) => boolean;
  recordDraft: DraftControls["recordDraft"];
  rejectSuperseded: DraftControls["rejectSuperseded"];
  draftProof: DraftControls["draftProof"];
  belongsTo: DraftControls["belongsTo"];
  referenced: DraftControls["referenced"];
}

export class ActionCards {
  private readonly ports: Ports;
  // Pending cards expire on restart. Only in-process checked versions can
  // initiate a send. Receipt recovery never consults or recreates this map.
  private readonly drafts = new WeakMap<AssistantAction, string>();
  // Quoted material may depend on another session's grant. Checks follow
  // the draft through edits and pauses, but never cross a process restart.
  private readonly references = new WeakMap<AssistantAction, References>();
  private publish(item: AssistantItem, anchor?: string, refs?: References,
    { completionGoal, restoreFrom, question }: {
      completionGoal?: Terms["completionGoal"]; restoreFrom?: AssistantItem; question?: AssistantItem;
    } = {}) {
    const action = item.action!;
    if (action.kind === "send" && !action.supervisionId) {
      const restoreSource = this.ports.recordDraft(item, anchor, !!refs, completionGoal, question);
      if (restoreFrom) this.restoring.set(item, { from: restoreFrom, restoreSource });
    }
    if (refs) this.references.set(action, refs);
    this.drafts.set(action, JSON.stringify(action));
    return this.ports.put(item, !restoreFrom);
  }

  private referencesCurrent(action: AssistantAction) {
    return this.references.get(action)?.checks.every(check => check()) ?? true;
  }

  matchesBody(action: AssistantAction) {
    return !!action.text && this.drafts.get(action) === JSON.stringify(action) && this.referencesCurrent(action);
  }

  private authorized(action: Pick<AssistantAction, "agent" | "grantVersion" | "dueAt" | "device" | "supervisionId" | "onCompletion">) {
    const agent = action.agent && this.ports.agentByKey(action.agent);
    if (!agent || !agent.sessionKey || agent.deviceId !== action.device) return false;
    const { permissions } = this.ports;
    const version = action.grantVersion;
    if (!permissions.check(agent, "read", version)) return false;
    if (action.dueAt || action.onCompletion || action.supervisionId) {
      if (!permissions.check(agent, "follow", version) || !permissions.check(agent, "background", version)) return false;
      if ((action.dueAt || action.onCompletion) && !permissions.check(agent, "notify", version)) return false;
    }
    return true;
  }

  constructor(ports: Ports) {
    this.ports = ports;
  }

  /** Only the person can move a card from pending to running. */
  propose(
    { completionGoal, ...a }: Omit<AssistantAction, "id" | "state" | "createdAt"> & Terms,
    state: "pending" | "running" = "pending",
    source?: AssistantItem | symbol,
    { anchor, reference, image }: { anchor?: string; reference?: DraftReference; image?: ImageSource } = {},
  ): AssistantItem {
    if (state !== "pending" || (a.kind !== "send" && a.kind !== "supervise"))
      throw new Error("仅可提交待本人确认的代发或交接。");
    if (a.kind === "send") {
      if (!this.authorized(a)) throw new Error("原会话已变化或不在线，请重新核对。");
      checkBody(a.text);
      if (a.said !== undefined) checkBody(a.said);
    }
    // Two model completions for one original must not leave two live cards.
    // Check after generation, at the same synchronous boundary as insertion.
    if (a.kind === "send" && a.replyToEventId && state === "pending") {
      const session = a.agent && this.ports.agentByKey(a.agent)?.sessionKey;
      for (const item of this.ports.items()) {
        const prior = item.action;
        if (
          prior?.kind !== "send" ||
          prior.agent !== a.agent ||
          item.agentSessionKey !== session ||
          prior.replyToEventId !== a.replyToEventId
        )
          continue;
        const current = this.findAction(prior.id).action!;
        if (["pending", "running", "queued", "unknown", "done"].includes(current.state))
          throw new Error("这条原话已经有回复，请先查看原卡片。");
      }
    }
    if (reference && !reference()) throw new Error("引用资料已变化，请重新核对。");
    const id = newId("act");
    const sameSpeaker =
      source && a.kind === "send" && !a.supervisionId && state === "pending"
        ? this.ports.claimDraft(source, `item-${id}`, a.agent)
        : undefined;
    // A newer draft for this recipient retires the older snapshot for good,
    // including when the newer card is itself subsequently cancelled.
    if (sameSpeaker)
      for (const it of this.ports.items()) if (it.action?.agent === a.agent && sameSpeaker(it.id))
        this.releaseHold(it, "被新的草稿替代，无法恢复。");
    // A new message is never a replacement. Only reviseDraft may
    // supersede a live confirmation, by its exact version.
    if (a.kind === "supervise" && !a.supervisionId && !a.replyToEventId) {
      for (const it of this.ports.items()) {
        if (it.action?.kind !== "supervise" || it.action.state !== "pending" || it.action.supervisionId ||
            it.action.replyToEventId || a.agent !== it.action.agent ||
            (!a.agent && a.supervisionDraft?.scope !== it.action.supervisionDraft?.scope)) continue;
        this.ports.put({ ...it, action: { ...it.action, state: "cancelled", result: "被新的操作替代" } });
      }
    }
    const action: AssistantAction = {
      ...a,
      ...(a.kind === "send" ? { delivery: newDelivery() } : {}),
      id,
      state,
      createdAt: this.ports.now(),
    };
    // The card says what will happen; the model adds a sentence only when it has something the card does not.
    const target = a.agent ? this.ports.agentByKey(a.agent) : undefined;
    const agentSessionKey = target?.sessionKey;
    if (target) action.origin = originOf(target);
    const item = this.publish({
      id: `item-${action.id}`,
      ts: this.ports.now(),
      role: "assistant",
      text: "",
      action,
      agentSessionKey,
      ...(image && { imageSources: [image] }),
    }, anchor, reference && { checks: [reference], selected: reference }, {
      completionGoal, question: typeof source === "symbol" ? undefined : source,
    });
    if (state === "pending")
      this.ports.event({
        kind: "action",
        msg: `${action.kind} proposed, waiting for confirmation`,
        device: action.device,
      });
    return item;
  }

  findAction(id: unknown): AssistantItem {
    return this.resolveAction(id);
  }

  private resolveAction(id: unknown, confirming?: string): AssistantItem {
    const it = this.ports.items().find((x) => x.action && x.action.id === id);
    if (!it) {
      if (confirming && typeof id === "string" && !this.ports.closed() && this.ports.permissions.owner(confirming) &&
          this.ports.rejectSuperseded(confirming, id, this.ports.now(), current => {
            const a = current.action!;
            const agent = a.agent && this.ports.agentByKey(a.agent);
            return !!agent && !!a.origin && agent.sessionKey === current.agentSessionKey &&
              sameOrigin(a.origin, agent) && this.authorized(a);
          })) throw new Error("旧版草稿的确认已失效，这次点击未发送消息。");
      throw new Error("没有这个操作");
    }
    const act = it.action!;
    if (act.held && (!this.held.has(it) || !this.authorized(act) || !this.referencesCurrent(act) ||
      this.ports.now() >= act.createdAt + ACTION_TTL_MS || (act.dueAt !== undefined && act.dueAt <= this.ports.now())))
      return this.releaseHold(it, "暂停的草稿已失效，请重新核对。", "expired");
    if (act.state !== "pending") return it;
    let expired: string | undefined;
    if (act.kind === "send" && (!this.authorized(act) || !this.matchesBody(act)))
      expired = "原会话或草稿版本已变，请重新核对。";
    if (act.kind !== "send" && act.kind !== "supervise") expired = "旧版操作已失效。";
    if (act.kind === "supervise") {
      const target = act.agent && this.ports.agentByKey(act.agent);
      const draft = act.supervisionDraft;
      const previous = this.ports.supervisions().find(s => s.agent === act.agent && s.expiresAt > this.ports.now());
      if (!target || !draft || !act.grantVersion || draft.grantVersion !== act.grantVersion ||
          previous?.id !== act.replacesSupervisionId ||
          this.drafts.get(act) !== JSON.stringify(act) || !this.ports.matchesSupervision(draft, target) ||
          !this.ports.permissions.check(target, "read", act.grantVersion) ||
          !this.ports.permissions.check(target, "notify", act.grantVersion))
        expired = "原会话或分工已经变化，交接卡已失效。";
    }
    if (act.supervisionId) {
      const sup = this.ports.supervisions().find((s) => s.id === act.supervisionId);
      const expected = act.supervisionTarget;
      const target = act.agent ? this.ports.agentByKey(act.agent) : undefined;
      if (!sup || sup.expiresAt <= this.ports.now()) expired = "对应托管已结束，操作作废。";
      else if (
        act.agent &&
        (!expected ||
          !target ||
          target.deviceId !== act.device ||
          !this.ports.matchesSupervision(sup, target) ||
          !sameSupervisionTarget(expected, supervisionTarget(target)) ||
          (act.kind === "send" && target.canSend === false))
      ) {
        expired = "目标会话或任务状态已变，请重新查看。";
      }
    } else if (act.kind === "send" && act.dueAt !== undefined && act.dueAt <= this.ports.now()) {
      expired = "汇报时间已过，未发送。请重新核对约定。";
    } else if (this.ports.now() - act.createdAt >= ACTION_TTL_MS) {
      expired = "等了 10 分钟没确认，作废了。";
    }
    if (!expired && act.kind === "send" && act.agent && it.agentSessionKey) {
      const target = this.ports.agentByKey(act.agent);
      if (
        target &&
        (target.sessionKey !== it.agentSessionKey || target.deviceId !== act.device || !sameOrigin(act.origin, target))
      )
        expired = "原会话已切换，请重新拟稿。";
    }
    return expired ? this.expire(it, expired) : it;
  }

  unresolvedSupervisionAction(id: string): AssistantAction | undefined {
    const waiting = (a: AssistantAction) => ["pending", "running", "queued", "unknown"].includes(a.state);
    const pending = this.ports.items().find((it) => it.action?.supervisionId === id && waiting(it.action))?.action;
    if (!pending) return undefined;
    const action = this.findAction(pending.id).action;
    return action && waiting(action) ? action : undefined;
  }

  private replaceDraft(it: AssistantItem, act: AssistantAction, changes: DraftChanges, reference?: DraftReference,
    question?: AssistantItem, literal = false) {
    if (this.findAction(it.action!.id) !== it || act.state !== "pending" || act.kind !== "send" || act.supervisionId)
      throw new Error("草稿已变化，请重新核对。");
    const { completionGoal, ...publicChanges } = changes;
    const next = { ...act, ...publicChanges, id: newId("act"), delivery: newDelivery() };
    checkBody(next.text);
    if (!this.authorized(next)) throw new Error("原会话或汇报权限已变化。");
    if ("dueAt" in changes) next.watch = !!(next.dueAt || next.onCompletion);
    if (next.text !== act.text) next.summary = `拟发给「${act.agentTitle}」：${clip(next.text, 80)}`;
    const prior = this.references.get(it.action!);
    if (reference && !reference()) throw new Error("引用资料已变化，请重新核对。");
    // A later choice replaces the displayed excerpt, not the dependency
    // checks. Explicit verbatim replacement no longer represents a suggestion.
    const refs = reference ? { checks: [...prior?.checks ?? [], reference], selected: reference }
      : literal && prior ? { checks: prior.checks } : prior;
    const updated = this.publish({ ...it, ...(it.action?.state === "expired" && { ts: next.createdAt }), action: next }, this.ports.draftProof(it),
      refs, { completionGoal, question });
    this.held.delete(it);
    return updated;
  }

  editDraft(id: string, text: string): AssistantItem {
    const item = this.findAction(id);
    return this.replaceDraft(item, item.action!, { text });
  }

  cancel(actionId: string, actor: string) {
    // A phone may discard the unchanged draft while restoration awaits
    // review. Acknowledge the exact visible action AND request. Only this
    // cancellation can cross the pending replacement, never an approval.
    for (const current of this.ports.items()) {
      const pending = this.restoring.get(current);
      if (pending?.from.action?.id !== actionId) continue;
      if (!this.verifiedDraft(actor, current) || !this.matchesBody(current.action!))
        throw new Error("没有可取消的原始草稿，请重新核对。");
      pending.restoreSource();
      const { held: _, ...action } = pending.from.action;
      return this.ports.put({ ...pending.from, action: { ...action, state: "cancelled", result: "草稿已取消。" } });
    }
    const it = this.findAction(actionId);
    if (this.held.has(it)) return this.halt(it, false) ?? it;
    if (it.action!.state === "expired") {
      if (!this.archived(actor, it)) throw new Error("没有可取消的原始草稿，请重新核对。");
      return this.ports.put({ ...it, action: { ...it.action!, state: "cancelled", result: "已取消这份过期草稿。" } });
    }
    if (it.action!.state !== "pending") return it;
    this.ports.event({ kind: "action", msg: `${it.action!.kind} cancelled in the app`, device: it.action!.device });
    return this.ports.put({ ...it, action: { ...it.action!, state: "cancelled", result: "不做了" } });
  }

  // Pausing invalidates approval immediately. After a restart only explicit
  // renewal with fresh evidence can create a new draft, never an old tap.
  private readonly held = new WeakMap<AssistantItem, AssistantItem>();
  private readonly restoring = new WeakMap<AssistantItem, {
    from: AssistantItem; restoreSource: () => void; superseded?: boolean;
  }>();

  private expire(item: AssistantItem, result: string) {
    const pending = this.restoring.get(item);
    if (pending) pending.restoreSource();
    const it = pending?.from ?? item;
    if (it.action?.held) return this.releaseHold(it, result, "expired");
    return this.ports.put({ ...it, action: { ...it.action!, state: "expired", result } });
  }

  /** A reconnect can fetch a snapshot before the first broadcast. */
  forViewer(it: AssistantItem): AssistantItem {
    const from = this.restoring.get(it)?.from;
    if (!from && it.action?.state === "pending" && this.paused(it))
      return { ...it, action: { ...it.action, state: "cancelled", held: true, result: "正在改稿，旧确认已失效。" } };
    if (!from) return it;
    return { ...from, action: { ...from.action!, result: "正在核对草稿，暂不能确认。" } };
  }

  /** Restoring and held versions have no pending preview. A shared card
   * may flag the use of advice, but never reveal which passage was read.
   * This projection is transient and has no path into the action payload. */
  suggestion(owner: string, it: AssistantItem, visible: readonly string[]): AssistantDraftSuggestion | undefined {
    const a = it.action;
    if (a?.kind !== "send" || a.state !== "pending" || !a.delivery || a.held || a.supervisionId) return;
    const refs = this.references.get(a);
    if (!refs?.selected) return;
    const marker = { itemId: it.id, actionId: a.id, requestId: a.delivery.requestId };
    const expiresAt = Math.min(a.createdAt + ACTION_TTL_MS, a.dueAt ?? Infinity);
    if (!visible.includes(a.id) || this.ports.now() >= expiresAt || !this.verifiedDraft(owner, it) ||
        this.drafts.get(a) !== JSON.stringify(a)) return marker;
    const grants = new Map([[a.agent!, a.grantVersion!]]);
    let selected;
    for (const check of refs.checks) {
      const source = check();
      if (!source || source.deviceId !== owner) return marker;
      for (const grant of source.grantVersions) grants.set(grant.agent, grant.version);
      if (check === refs.selected) selected = source;
    }
    const grantVersions = Array.from(grants, ([agent, version]) => ({ agent, version }));
    return selected ? { ...marker, source: { ...selected, grantVersions, expiresAt } } : marker;
  }

  discardable(owner: string, it: AssistantItem) {
    const from = this.restoring.get(it)?.from.action;
    if (from?.state === "expired" && this.verifiedDraft(owner, it) && this.matchesBody(it.action!)) return from.id;
    return this.archived(owner, it) ? it.action!.id : undefined;
  }

  supersedeRestoration(it: AssistantItem) {
    const pending = this.restoring.get(it);
    if (pending) pending.superseded = true;
  }

  receiptCurrent(it: AssistantItem) {
    return !this.restoring.get(it)?.superseded && this.ports.items().includes(it) &&
      this.findAction(it.action!.id) === it;
  }

  private releaseHold(it: AssistantItem, result: string, state: "cancelled" | "expired" = "cancelled", broadcast = true) {
    if (!it.action?.held) return it;
    const { held: _, ...action } = it.action;
    this.held.delete(it);
    return this.ports.put({ ...it, action: { ...action, state, result } }, broadcast);
  }

  // A grant change must retire stale cards immediately without starting any
  // background reads. A re-grant cannot adjudicate the old action.
  expireInvalid() {
    for (const { action } of this.ports.items())
      if (action && (action.held || action.state === "pending")) this.findAction(action.id);
  }

  // Foreground inspection can add evidence to an accepted request, even
  // without background follow permission. It cannot confirm or dispatch.
  readback(it: AssistantItem, expected: Agent, page: RpcResult<"session.events">) {
    const act = it.action;
    const d = act?.delivery;
    const agent = act?.agent && this.ports.agentByKey(act.agent);
    if (!agent || !d || d.status !== "accepted" || !d.turnId || act?.kind !== "send" ||
      act.state !== "done" || !act.text || !this.ports.items().includes(it) || this.ports.closed() ||
      !this.ports.permissions.check(agent, "read", act.grantVersion) || !act.origin ||
      !sameOrigin(act.origin, agent) || agent.sessionKey !== it.agentSessionKey ||
      !page.sessionKey || !validPage(expected, agent, page))
      throw new Error("原会话或投递记录已变化，请重新核对。");
    // Reconcile this page independently. Historical IDs alone do not
    // authenticate current text, and missing pages cannot erase old proof.
    const observed = reconcileDelivery(
      { requestId: d.requestId, status: "accepted", turnId: d.turnId }, page.sessionKey, act.text, page.events,
    );
    const prior = act.replyToEventId ?? act.after;
    if (!observed.originalId || observed.originalId === prior || (d.originalId && observed.originalId !== d.originalId) ||
      (observed.replyId && observed.replyId === prior)) return { item: it };
    const delivery = { ...d, ...observed };
    const item = delivery.originalId === d.originalId && delivery.replyId === d.replyId
      ? it : this.ports.put({ ...it, action: { ...act, delivery, result: deliveryText(delivery) } });
    const reply = observed.replyId && page.events.find(e => e.id === observed.replyId);
    return { item, originalId: observed.originalId, reply: reply && reply.kind === "assistant_message" ? reply : undefined };
  }

  paused(it: AssistantItem) {
    return this.held.has(it) || this.reviews.get(it)?.retiring === true;
  }

  // Once a change of body is bound, this exact confirmation is spent.
  // Keep its id addressable for an in-turn repair or a concurrent manual
  // edit. Ending the review can only leave a replacement or a stopped card.
  retireApproval(owner: string, it: AssistantItem) {
    const review = this.reviews.get(it);
    if (!review?.active.size || !this.verifiedDraft(owner, it) || this.findAction(it.action!.id) !== it)
      throw new Error("草稿或授权已变化，请重新核对。");
    review.retiring = true;
  }

  // Each reviewer blocks approval of this exact pending version. Replacing
  // the set also invalidates an older tap that is still reading the window,
  // even if review finishes before that read returns. Never replay a tap.
  private readonly reviews = new WeakMap<AssistantItem, { active: Set<object>; retiring?: boolean }>();
  reviewDraft(it: AssistantItem, token: object) {
    if (it.action?.kind !== "send" || it.action.state !== "pending" || it.action.supervisionId) return;
    const previous = this.reviews.get(it);
    const active = new Set(previous?.active);
    active.add(token);
    this.reviews.set(it, { active, retiring: previous?.retiring });
    return () => {
      const review = this.reviews.get(it);
      if (!review?.active.delete(token) || review.active.size || !review.retiring ||
          this.ports.closed() || !this.ports.items().includes(it)) return;
      this.halt(it, true);
    };
  }

  halt(it: AssistantItem, pause: boolean) {
    const draft = it.action;
    if (!draft || draft.kind !== "send" || draft.supervisionId || this.findAction(draft.id) !== it) return;
    if (this.held.has(it)) {
      if (pause) return it;
      return this.releaseHold(it, "草稿已取消。");
    }
    if (draft.state !== "pending") return;
    const keep = pause && this.matchesBody(draft);
    const result = !keep ? "草稿已取消。" : this.reviews.get(it)?.retiring
      ? "改稿未完成，原稿已暂停，旧确认已失效。" : "发送已暂停，旧确认已失效。";
    const stopped: AssistantItem = { ...it, action: {
      ...draft, id: newId("act"), state: "cancelled", ...(keep && { held: true }), result,
    } };
    // A spoken cancellation rotates the control ID too. Bind that exact
    // stopped version for subsequent status lookups, without a live seal.
    const checks = this.references.get(draft);
    const anchor = this.ports.draftProof(it);
    if (keep || anchor) this.ports.recordDraft(stopped, anchor, !!checks);
    if (keep) {
      if (checks) this.references.set(stopped.action!, checks);
      this.held.set(stopped, structuredClone(it));
    }
    this.ports.put(stopped);
    this.ports.event({ kind: "action", msg: "send cancelled by owner", device: draft.device });
    return stopped;
  }

  private restorable(it: AssistantItem) {
    const prior = this.held.get(it);
    const draft = prior?.action;
    if (!prior || !draft || !draft.agent || !draft.text) return;
    const target = this.ports.agentByKey(draft.agent);
    if (this.ports.closed() || !this.ports.items().includes(it) || !this.ports.draftProof(it) ||
        this.findAction(it.action!.id) !== it || !target || target.deviceId !== draft.device ||
        target.sessionKey !== prior.agentSessionKey || !sameOrigin(draft.origin, target) || target.canSend === false ||
        this.ports.items().some(({ action }) => action?.kind === "send" && action.agent === draft.agent &&
          action !== it.action && action.createdAt >= draft.createdAt && action.state !== "cancelled")) return;
    return draft;
  }

  /** Revising a held body must never restore its old confirmation. Read the
   * sealed exchange before sharing it with the writer and re-read after a
   * slow rewrite. Only the final version can become a new confirmation. */
  async reviseDraft(owner: string, it: AssistantItem, changes: DraftChanges, check: () => void,
    rewrite?: () => Promise<string>, reference?: DraftReference, question?: AssistantItem) {
    if (this.reviews.get(it)?.retiring && !rewrite && !changes.text)
      throw new Error("旧正文已暂停，请先核对要改成的内容。");
    const original = () => {
      check();
      // No intermediate renewal. The old version stays expired during
      // the reads and rewrite, even if any of them is interrupted.
      if (it.action?.state === "expired") {
        if (!this.archived(owner, it) || !this.renewable(it)) throw new Error("旧草稿的依据已变化，请重新拟稿。");
        const { result: _result, ...draft } = it.action;
        return { ...draft, state: "pending" as const, createdAt: this.ports.now() };
      }
      const draft = this.held.has(it) ? this.restorable(it) : it.action;
      if (!draft || draft.state !== "pending" || !this.ports.items().includes(it) ||
          this.findAction(it.action!.id) !== it || !this.ports.draftProof(it))
        throw new Error("草稿、原话或授权已变化，请重新核对。");
      return draft;
    };
    original();
    if (rewrite) {
      await this.readDraft(it);
      original();
      changes = { ...changes, text: await rewrite() };
      original();
    }
    await this.readDraft(it);
    return this.replaceDraft(it, original(), changes, reference, question, !rewrite && changes.text !== undefined);
  }

  async resume(it: AssistantItem, current: () => boolean) {
    const draft = current() && this.restorable(it);
    if (!draft) return;
    await this.readDraft(it);
    if (!current() || this.restorable(it) !== draft) return;
    return this.publish({
      ...it, action: { ...draft, id: newId("act"), delivery: newDelivery() },
    }, this.ports.draftProof(it), this.references.get(it.action!), { restoreFrom: it });
  }

  // The restored version is durable and visible to the tool loop. Delay its
  // broadcast while the owner may still be requesting a different body.
  // A cancellation or any replacement wins over both release and rollback.
  settleRestoration(it: AssistantItem, accepted: boolean) {
    const pending = this.restoring.get(it);
    if (!pending) return;
    const act = it.action!;
    if (this.ports.closed() || !this.ports.items().includes(it) || this.findAction(act.id) !== it) return;
    this.restoring.delete(it);
    if (accepted && !pending.superseded) this.ports.put(it);
    else {
      pending.restoreSource();
      this.ports.put(pending.from);
    }
  }

  /** Approval expires independently of the original, authenticated draft.
   * A historical quote has extra dependencies whose checks may not survive
   * a restart. Never reuse those bodies, unbound legacy cards or submissions. */
  archived(owner: string, it: AssistantItem): boolean {
    return it.action?.state === "expired" && !this.ports.referenced(it.id) && this.verifiedDraft(owner, it);
  }

  private verifiedDraft(owner: string, it: AssistantItem) {
    const draft = it.action;
    if (!draft || draft.kind !== "send" ||
        !draft.agent || !draft.origin || !it.agentSessionKey || draft.supervisionId || draft.held ||
        draft.doneAt !== undefined || draft.delivery?.status !== "unknown" ||
        !isRuntimeRequestId(draft.delivery.requestId) || (draft.replyToEventId ?? draft.after) === undefined ||
        this.ports.closed() || !this.ports.items().includes(it) || !this.ports.permissions.owner(owner) ||
        !this.ports.belongsTo(owner, it) || !this.ports.draftProof(it) || !this.authorized(draft)) return false;
    const agent = this.ports.agentByKey(draft.agent);
    return !!agent && agent.sessionKey === it.agentSessionKey && sameOrigin(draft.origin, agent);
  }

  private renewable(it: AssistantItem) {
    const draft = it.action!;
    const agent = this.ports.agentByKey(draft.agent!);
    return (draft.dueAt === undefined || draft.dueAt > this.ports.now()) &&
      !!agent?.originalWindow && canReplyToAgent(agent) && !this.ports.items().some(other => {
        const a = other.action;
        return other !== it && a?.kind === "send" && a.agent === draft.agent &&
          other.agentSessionKey === it.agentSessionKey &&
          (a.createdAt >= draft.createdAt || a.held || ["pending", "running", "queued", "unknown"].includes(a.state) ||
            (a.state === "done" && (a.replyToEventId ?? a.after) === (draft.replyToEventId ?? draft.after)));
      });
  }

  // A fresh, explicit request can propose the same body only after reading
  // the unchanged original and checking that no newer draft superseded it.
  async renew(owner: string, it: AssistantItem, current: () => boolean) {
    if (!this.archived(owner, it)) return;
    const draft = it.action!;
    const proof = this.ports.draftProof(it);
    checkBody(draft.text);
    const valid = () => current() && it.action === draft && this.archived(owner, it) &&
      this.ports.draftProof(it) === proof && this.renewable(it);
    if (!valid()) return;
    await this.readDraft(it);
    if (!valid()) return;
    const now = this.ports.now();
    const { result: _result, ...prior } = draft;
    return this.publish({
      ...it, ts: now,
      action: { ...prior, id: newId("act"), createdAt: now, state: "pending", delivery: newDelivery() },
    }, proof, undefined, { restoreFrom: it });
  }

  private async readDraft(it: AssistantItem) {
    const action = it.action!;
    const proof = this.ports.draftProof(it);
    if (!this.authorized(action)) throw new Error("原会话已变化。");
    if (action.replyToEventId) {
      const target = () => replyTarget(this.ports.agentByKey(action.agent!), it.agentSessionKey);
      const { anchor } = await this.ports.readReply(target(), action.replyToEventId);
      target();
      if (proof && proof !== anchor) throw new Error("原话已变化，请重新核对并拟稿。");
      return;
    }
    const a = action.agent && this.ports.agentByKey(action.agent);
    if (!a || !a.sessionKey || a.sessionKey !== it.agentSessionKey) throw new Error("原会话暂时离线或已变化。");
    const page = await this.ports.ask(a.deviceId, "session.events", { agent: a.key, limit: 60 });
    if (
      !validPage(a, this.ports.agentByKey(a.key), page) ||
      page.canSend === false ||
      conversationHead(page.events) !== action.after ||
      (it.imageSources?.length && !proof) ||
      (proof && proof !== draftAnchor(page, it.imageSources?.[0])) ||
      page.pendingQuestions?.length
    )
      throw new Error("原话已变化，请重新核对并拟稿。");
  }

  /** The person pressed a button on the action card. */
  async decide(actionId: string, decision: "confirm" | "cancel", actor: string): Promise<AssistantItem> {
    if (!this.ports.permissions.owner(actor)) throw new Error("本人身份已失效，未执行操作。");
    if (decision === "cancel") return this.cancel(actionId, actor);
    return this.submit(actionId, actor);
  }

  /** A foreground instruction can submit only the exact body this owner reviewed
   * in this turn. It cannot approve supervision, a restored draft or another turn. */
  async sendRequested(it: AssistantItem, owner: string, reviewer: object, current: () => void) {
    const action = it.action!;
    const verify = () => {
      current();
      const agent = action.agent && this.ports.agentByKey(action.agent);
      if (!agent || !agent.originalWindow || !canReplyToAgent(agent) ||
          !this.verifiedDraft(owner, it) || this.restoring.has(it) ||
          this.findAction(action.id) !== it || action.state !== "pending" || !this.matchesBody(action))
        throw new Error("原窗口或草稿不可用，未直接发送。请核对当前会话。");
    };
    verify();
    return this.submit(action.id, owner, { reviewer, verify });
  }

  private async submit(actionId: string, actor: string, request?: { reviewer: object; verify: () => void }) {
    const verify = () => {
      if (!this.ports.permissions.owner(actor)) throw new Error("本人身份已失效，未执行操作。");
      request?.verify();
    };
    const it = this.resolveAction(actionId, actor);
    if (it.action!.state !== "pending") return it;
    if (it.action!.kind === "send" && it.action!.after === undefined && !it.action!.replyToEventId) {
      return this.ports.put({
        ...it,
        action: { ...it.action!, state: "expired", result: "缺少原会话依据，请复制草稿到原窗口。" },
      });
    }
    if (it.action!.kind === "send") {
      const reviews = this.reviews.get(it);
      if (reviews?.retiring) throw new Error("正在核对新稿，旧确认已失效，这次点击未发送消息。");
      if (request ? reviews?.active.size !== 1 || !reviews.active.has(request.reviewer) : reviews?.active.size)
        throw new Error("正在核对你对草稿的新要求，没发送。请稍后重新确认。");
      try {
        await this.readDraft(it);
      } catch (error) {
        verify();
        const current = this.resolveAction(actionId, actor);
        if (current !== it) return current;
        return this.ports.put({ ...it, action: { ...it.action!, state: "expired", result: (error as Error).message } });
      }
      // A second tap, cancellation, expiration or thread clear may have won during the read.
      const current = this.resolveAction(actionId, actor);
      if (current !== it || this.ports.closed()) return current;
      if (this.reviews.get(it) !== reviews) throw new Error("核对期间收到新要求，没发送。请重新确认草稿。");
    }
    verify();
    const outcome = await this.ports.execute(it);
    return this.ports.items().find((x) => x.id === it.id) ?? { ...it, action: outcome };
  }

  private draftChecked = new WeakMap<AssistantItem, number>();

  private async refreshDraft(it: AssistantItem, now: number) {
    const act = it.action!;
    const anchor = act.replyToEventId ?? act.after;
    const agent = act.agent && this.ports.agentByKey(act.agent);
    if (
      !agent ||
      !agent.sessionKey ||
      anchor === undefined ||
      now < (this.draftChecked.get(it) ?? act.createdAt + 15_000)
    )
      return;
    // Polling an unconfirmed card is a background read, independent of a foreground tap.
    if (!this.ports.permissions.check(agent, "background", act.grantVersion)) return;
    this.draftChecked.set(it, now + 30_000);
    try {
      const page = await this.ports.ask(agent.deviceId, "session.events", { agent: agent.key, limit: 60 });
      if (this.ports.closed() || !this.ports.items().includes(it) ||
          !this.ports.permissions.check(agent, "background", act.grantVersion)) return;
      if (
        page.sessionKey !== it.agentSessionKey ||
        conversationHead(page.events) !== anchor ||
        page.pendingQuestions?.length
      ) {
        this.expire(it, "原话已变化，请重新核对并拟稿。");
      }
    } catch {
      /* Offline is not evidence that a different conversation took over. */
    }
  }

  checkPending(now: number) {
    for (const it of this.ports.items()) {
      const act = it.action;
      if (act?.held) this.findAction(act.id);
      if (act?.kind === "send" && act.state === "pending" && this.findAction(act.id) === it)
        void this.refreshDraft(it, now);
    }
  }

  restore(touched: (agent: string, at: number, session?: string, origin?: AssistantAction["origin"]) => void) {
    for (const it of this.ports.items()) {
      const act = it.action;
      if (!act) continue;
      if (act.held) {
        this.releaseHold(it, "服务重启，暂停的草稿已失效。", "expired", false);
      } else if (act.state === "pending" || act.state === "running") {
        // A user has not confirmed an old proposal. In-flight delivery, however,
        // may already have reached the desktop and must only be queried.
        const action: AssistantAction =
          act.kind === "send" && act.state === "running"
            ? { ...act, state: "unknown", result: "服务重启，正在核对原请求，请勿重发。" }
            : { ...act, state: "expired", result: "服务重启，旧操作已作废。" };
        this.ports.put({ ...it, action }, false);
      } else if (act.state === "done" && (act.kind === "send" || act.kind === "keys") && act.agent) {
        touched(act.agent, act.doneAt ?? Math.max(it.ts, act.createdAt), it.agentSessionKey, act.origin);
      }
    }
  }

  reassigned(command: { agent: string; session: string }) {
    // Confirmations bind a visible role to its original conversation. A
    // reassignment cannot retarget a draft or leave the old recipient active.
    for (const it of [...this.ports.items()]) {
      const action = it.action;
      if (action?.agent === command.agent && it.agentSessionKey === command.session)
        this.releaseHold(it, "项目分工已变化，暂停的草稿已失效。");
      if (
        action?.state === "pending" &&
        action.supervisionDraft?.assignment?.agent === command.agent &&
        action.supervisionDraft.assignment.session === command.session
      ) {
        this.ports.put({ ...it, action: { ...action, state: "expired", result: "分工已变化，原交接卡失效。" } });
      }
      if (action?.kind !== "send" || action.state !== "pending") continue;
      if (action.agent !== command.agent || it.agentSessionKey !== command.session) continue;
      this.expire(it, "项目分工已变化，请重新选人并核对原话。");
    }
  }

  checkDevice(deviceId: string, agents: Agent[]) {
    for (const item of this.ports.items()) {
      const draft = item.action;
      if (draft?.kind !== "send" || draft.device !== deviceId || (draft.state !== "pending" && !this.held.has(item)))
        continue;
      const current = agents.find((a) => a.key === draft.agent);
      if (!current || current.sessionKey !== item.agentSessionKey || !sameOrigin(draft.origin, current)) {
        if (draft.held) {
          this.releaseHold(item, "原会话已离开或切换，暂停的草稿已失效。");
          continue;
        }
        this.expire(item, "原会话已离开或切换，请重新核对。");
      }
    }
  }
}
