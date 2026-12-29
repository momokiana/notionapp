import { noticeGrant } from "./notice-publisher.ts";
import { SupervisionHandover, type HandoverPorts } from "./supervision-handover.ts";
import {
  type Delivery, deliveryText, reconcileDelivery, sameRuntimeObservation, type Affair, type ProjectLink, type Agent, type Notice,
  type AssistantAction, type AssistantItem, type ReleaseReport, type Supervision, type SupervisionCheck,
} from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";
import type { EventInput } from "../eventlog.ts";
import { followHistory, observe, sameOrigin } from "./affairs.ts";
import { projectFor, projectName, validPage } from "./projects.ts";
import { currentReply } from "./project-bindings.ts";
import type { AgentDirectory } from "./agent-directory.ts";
import { clip, oneLine } from "./speech.ts";
import { isCredential } from "./memory.ts";
import { ReleaseSupervisor, type ReleasePorts, preserveReleaseRecord } from "./release-supervisor.ts";
import type { AssistantHost, PublishNotice } from "./assistant-ports.ts";
import type { DispatchTarget } from "./original-delivery.ts";
import type { WakeEngine } from "./wake-engine.ts";
import type { Permissions, SupervisionHistoryScope } from "./permissions.ts";
import { finishCheck, missedPolls, pollsDue, summarizeSupervision, SupervisionReview } from "./supervision-review.ts";

// Persist the exact unresolved request with its owner, independent of chat
// retention. Keep its body and receipt arguments out of public supervision data.
export type StoredSupervision = Supervision & {
  nextPollAt?: number;
  // Internal retry cursor only. Failure must leave a published decision intact.
  handoverRetry?: { event: string; attempts: number; after: number };
  pendingReceipt?: {
    actionId: string;
    session: string;
    target: DispatchTarget;
    at: number;
    notified?: string;
  };
};

interface Ports extends ReleasePorts {
  handover: HandoverPorts;
  wake: WakeEngine;
  permissions: Permissions;
  agentByKey: (key: string) => Agent | undefined;
  ask: AssistantHost["call"];
  emit: PublishNotice;
  event: (e: EventInput) => void;
  findAction: (id: unknown) => AssistantItem;
  handleByKey: (key?: string) => string;
  items: () => readonly AssistantItem[];
  projects: () => readonly ProjectLink[];
  put: (item: AssistantItem, broadcast?: boolean) => AssistantItem;
  reset: () => void;
  unresolvedSupervisionAction: (id: string) => AssistantAction | undefined;
  store: Pick<Store, "listSupervisions" | "putSupervision" | "deleteSupervision">;
}

function publicRecord(s: StoredSupervision): Supervision {
  const { id, agent, session, assignment, scope, grantVersion, goal, handoff, createdAt, confirmedAt, expiresAt,
    checkEveryMs, maxTurns, turns, checks, lastCheckedAt, lastSummary, endedAt, endReason, legacyReceiptOnly } = s;
  return { id, agent, session, assignment, scope, grantVersion, goal, handoff, createdAt, confirmedAt, expiresAt,
    checkEveryMs, maxTurns, turns, checks, lastCheckedAt, lastSummary, endedAt, endReason, legacyReceiptOnly,
    ...(s.handover && { handover: s.handover }), ...(s.grants?.release && { grants: s.grants }) };
}

function delivered(s: Supervision, actionId: string, delivery: SupervisionCheck["delivery"]) {
  return s.checks?.map(c => c.actionId === actionId ? { ...c, delivery } : c);
}

export class Supervisions {
  private readonly ports: Ports;
  private readonly releases: ReleaseSupervisor;
  private readonly handover: SupervisionHandover;
  constructor(ports: Ports) {
    this.ports = ports;
    this.handover = new SupervisionHandover({
      ...ports.handover, now: ports.now, emit: ports.emit, items: ports.items,
      connected: s => !!s.agent && ports.agentByKey(s.agent)?.sessionKey === s.session,
      current: s => ports.wake.available && ports.permissions.canReadSupervisionHistory(s) &&
        !this.supervisions.some(active => active.agent === s.agent || active.id === s.id),
      save: (s, handover, handoverRetry) => this.save(s, { handover, handoverRetry }, !handoverRetry),
    });
    for (const s of ports.store.listSupervisions<StoredSupervision>()) {
      if (s.endedAt !== undefined) {
        this.completed.push({ ...publicRecord(s), handoverRetry: s.handoverRetry });
        continue;
      }
      // Older versions wrote lastCheckedAt before any I/O. Preserve the
      // schedule cursor, never expose that reservation as a successful read.
      if (!s.checks && !s.grants?.release) {
        s.nextPollAt = pollsDue(s, ports.now()).first;
        s.checks = [];
        delete s.lastCheckedAt;
      }
      if (s.expiresAt <= ports.now()) {
        this.archive(s, "expired");
        continue;
      }
      if (s.checks?.some(c => c.outcome === "running")) {
        s.checks = s.checks.map(c => finishCheck(c, ports.now(), "服务重启，巡查未完成"));
        ports.store.putSupervision(s.id, s);
      }
      this.supervisions.push(s);
    }
    this.releases = new ReleaseSupervisor(ports, {
      entries: () => this.supervisions,
      commit: (sup, change) => {
        if (ports.closed() || !this.supervisions.includes(sup) || sup.expiresAt <= ports.now())
          throw new Error("发布报告目标已结束。");
        this.ports.store.putSupervision(sup.id, { ...sup, ...change });
        Object.assign(sup, change);
        this.ports.reset();
      },
    });
  }

  private supervisions: StoredSupervision[] = [];
  private completed: StoredSupervision[] = [];
  /** Only an exact archived decision is a valid offline notice. No live
   * read, delivery, prompt, or unrelated message inherits this route. */
  allowsHandover(n: Omit<Notice, "id" | "ts">, historyItem?: AssistantItem) {
    const s = this.completed.find(x => x.id === n.supervisionId);
    const r = s?.handover, grants = n.grantVersions;
    if (!s || !r || !this.ports.permissions.canReadSupervisionHistory(s)) return false;
    // An updated item is visible only in the owner's history. Delivery and
    // reconnect catch-up never pass an item and cannot replay the old choice.
    const archived = historyItem?.notice === n && historyItem.supervisionId === s.id &&
      r.state === "silent" && !!r.decision && r.replaces?.includes(historyItem.id) && n.verdict === "decide";
    const current = (r.state === "notify" || r.state === "decide") &&
      n.body === r.summary && n.details === r.next && n.verdict === (r.state === "decide" ? "decide" : "review");
    return !!(archived || current) &&
      n.kind === "progress" && !n.service && n.agent === s.agent && n.agentSessionKey === s.session &&
      grants?.length === 1 && grants[0]!.agent === s.agent && grants[0]!.session === s.session &&
      grants[0]!.version === s.grantVersion;
  }
  private supervisionRuns = new Map<string, AbortController>();
  get entries(): readonly StoredSupervision[] {
    return this.supervisions;
  }
  close() {
    this.handover.close();
    for (const ac of this.supervisionRuns.values()) ac.abort();
  }
  private readable(s: Supervision, versions: ReadonlyMap<string, number>) {
    if (!s.agent || s.grants?.release || s.grantVersion === undefined || versions.get(s.agent) !== s.grantVersion)
      return false;
    const current = this.ports.agentByKey(s.agent);
    return !!current && this.matchesSupervision(s, current) &&
      this.ports.permissions.check(current, "read", s.grantVersion) === s.grantVersion;
  }

  /** An older relay removed ended handoffs. An original confirmed card can
   * still prove the terms, never whether or when those checks ran. */
  private legacyReceipts(known: ReadonlySet<string>): Supervision[] {
    const receipts: Supervision[] = [];
    for (const { action: a, agentSessionKey: session } of this.ports.items()) {
      const s = a?.supervisionDraft;
      if (!s || !a || a.kind !== "supervise" || a.state !== "done" || !a.doneAt || a.doneAt > this.ports.now() ||
          known.has(s.id) || !s.handoff || s.grants || !s.agent || s.agent !== a.agent || !s.grantVersion ||
          s.grantVersion !== a.grantVersion || !a.origin || !session || (s.session && s.session !== session) ||
          !Number.isSafeInteger(s.expiresAt - s.createdAt) || s.expiresAt <= s.createdAt) continue;
      const live = this.ports.agentByKey(s.agent);
      if (!live || live.sessionKey !== session || !sameOrigin(a.origin, live) ||
          [s.goal, s.scope, s.handoff.acceptance, s.handoff.confirmBefore].some(v => v && isCredential(v))) continue;
      receipts.push({
        id: s.id, agent: s.agent, session, grantVersion: s.grantVersion, goal: s.goal, scope: s.scope,
        handoff: s.handoff, assignment: s.assignment, createdAt: a.doneAt, confirmedAt: a.doneAt,
        expiresAt: a.doneAt + (s.expiresAt - s.createdAt), checkEveryMs: s.checkEveryMs,
        maxTurns: s.maxTurns, turns: 0, legacyReceiptOnly: true,
      });
    }
    return receipts;
  }

  /** Both history tools and the initial owner context see only the same
   * checked grants. No pending request, secret argument or release grant. */
  visible(versions: ReadonlyMap<string, number>, history?: SupervisionHistoryScope): Supervision[] {
    if (!versions.size && !history) return [];
    const known = [...this.supervisions, ...this.completed];
    const old = this.legacyReceipts(new Set(known.map(s => s.id)));
    return [...known, ...old]
      .flatMap(s => {
        const record = this.project(s);
        if (this.readable(record, versions)) return [record];
        if (!record.endedAt || !history?.disclose(record)) return [];
        return [{ ...record, historyOnly: true as const }];
      })
      .sort((a, b) => b.createdAt - a.createdAt || Number(!!a.endedAt) - Number(!!b.endedAt));
  }

  private project(s: StoredSupervision) {
    // The clock may cross the deadline between two scheduler ticks.
    return !s.legacyReceiptOnly && s.endedAt === undefined && s.expiresAt <= this.ports.now()
      ? this.ended(s, "expired") : publicRecord(s);
  }

  snapshot() {
    const versions = this.ports.permissions.snapshot("read");
    return this.supervisions
      .filter(s => s.expiresAt > this.ports.now() && (s.grants?.release || this.readable(s, versions)))
      .map(publicRecord)
      .sort((a, b) => a.createdAt - b.createdAt);
  }
  history() {
    // Keep entire checks together so the phone and model always compute
    // identical counts. Older records stay queryable through the paged tool.
    const recent: Supervision[] = [];
    let bytes = 1024 * 1024 - 2;
    const permissions = this.ports.permissions;
    for (const s of this.visible(permissions.snapshot("read"), permissions.supervisionHistoryScope())) {
      if (s.endedAt === undefined && !s.legacyReceiptOnly) continue;
      const size = Buffer.byteLength(JSON.stringify(s)) + 1;
      if (size > bytes) continue;
      recent.push(s);
      bytes -= size;
      if (recent.length === 24) break;
    }
    return recent;
  }

  private save(s: StoredSupervision, change: Partial<StoredSupervision>, broadcast = true) {
    this.ports.store.putSupervision(s.id, { ...s, ...change });
    Object.assign(s, change);
    if (broadcast) this.ports.reset();
  }

  private ended(s: StoredSupervision, endReason: NonNullable<Supervision["endReason"]>): Supervision {
    const now = endReason === "expired" ? s.expiresAt : this.ports.now();
    const { first, count } = pollsDue(s, now);
    const checks = (s.checks ?? []).map(c => finishCheck(c, now, "托管结束，巡查未完成"));
    return { ...publicRecord(s), endReason, endedAt: now,
      checks: missedPolls(checks, first, count, "已过巡查时间，没有执行记录", now) };
  }

  private archive(s: StoredSupervision, reason: NonNullable<Supervision["endReason"]>) {
    if (s.grants?.release) {
      this.ports.store.deleteSupervision(s.id);
      return;
    }
    const ended = this.ended(s, reason);
    if ((reason === "expired" || reason === "limit") && ended.confirmedAt && ended.session)
      ended.handover = { state: "pending", after: this.ports.now(), attempts: 0 };
    this.ports.store.putSupervision(s.id, ended);
    this.completed.push(ended);
  }
  reserveReceipt(id: string, receipt: NonNullable<StoredSupervision["pendingReceipt"]>, live: boolean) {
    const sup = this.supervisions.find((s) => s.id === id);
    if (!sup || sup.grants?.release) return;
    if (sup.pendingReceipt) {
      if (live && sup.pendingReceipt.actionId !== receipt.actionId) throw new Error("上一条托管原文还在核对。");
      return;
    }
    this.save(sup, { pendingReceipt: receipt }, false);
  }
  resolveReceipt(actionId: string, delivery: Delivery, broadcast: boolean) {
    const sup = this.supervisions.find((s) => s.pendingReceipt?.actionId === actionId);
    if (sup?.pendingReceipt && sup.pendingReceipt.target.delivery?.requestId === delivery.requestId) {
      if (delivery.status === "accepted" || delivery.status === "rejected") {
        const agent = sup.agent && this.ports.agentByKey(sup.agent);
        // Receiving an id is not evidence the original text or answer is visible.
        const pendingReceipt = delivery.status === "accepted" && (!agent || this.matchesSupervision(sup, agent))
          ? { ...sup.pendingReceipt, target: { ...sup.pendingReceipt.target, delivery } } : undefined;
        this.save(sup, { pendingReceipt, checks: delivered(sup, actionId, delivery.status),
          lastSummary: deliveryText({ ...delivery, reason: undefined }) }, broadcast);
      }
      return true;
    }
    return false;
  }
  checkHandoff(s?: Supervision) {
    if (!s) return;
    if (this.ports.closed() || !this.supervisions.includes(s) || s.expiresAt <= this.ports.now())
      throw new Error("这项托管已经结束。");
    const current = s.agent && this.ports.agentByKey(s.agent);
    if (!current || !this.matchesSupervision(s, current)) throw new Error("这项托管的授权或分工已经变化。");
  }

  addSupervision(s: Supervision, replaces?: string): void {
    const agent = s.agent && this.ports.agentByKey(s.agent);
    if (!agent || !this.matchesSupervision(s, agent)) throw new Error("请核对托管会话和跟进授权。");
    if (s.expiresAt <= this.ports.now() || this.completed.some(previous => previous.id === s.id))
      throw new Error("这份交接已经结束。");
    s = { ...s, session: agent.sessionKey, confirmedAt: this.ports.now(), checks: [] };
    const existing = this.supervisions.find(x => x.agent === s.agent);
    if (existing?.id !== replaces || existing?.id === s.id ||
        (existing && (existing.expiresAt <= this.ports.now() || existing.grantVersion !== s.grantVersion ||
          existing.grants?.release || !this.matchesSupervision(existing, agent))))
      throw new Error("原交接已变化，请重新核对后再交接。");
    if (existing?.pendingReceipt) throw new Error("还有一条托管原文在等回执，请先核对。");
    preserveReleaseRecord(existing, s);
    const replaced = existing && this.ended(existing, "replaced");
    this.ports.store.putSupervision(s.id, s, replaced && { id: replaced.id, value: replaced });
    this.supervisions.push(s);
    if (existing && replaced) {
      this.completed.push(replaced);
      this.deactivate(existing);
    }
    this.ports.reset();
    this.ports.event({
      kind: "supervision",
      msg: `started: ${s.id} every=${Math.round(s.checkEveryMs / 60_000)}m maxTurns=${s.maxTurns}`,
    });
  }

  private deactivate(removed: StoredSupervision) {
    this.supervisions.splice(this.supervisions.indexOf(removed), 1);
    this.supervisionRuns.get(removed.id)?.abort();
    for (const it of this.ports.items()) {
      const a = it.action;
      if (a?.state === "pending" && (a.supervisionId === removed.id || a.replacesSupervisionId === removed.id))
        this.ports.findAction(a.id);
    }
  }

  stopSupervision(id: string, reason: NonNullable<Supervision["endReason"]> = "stopped"): boolean {
    const removed = this.supervisions.find(s => s.id === id);
    if (!removed) return false;
    this.archive(removed, removed.expiresAt <= this.ports.now() ? "expired" : reason);
    this.deactivate(removed);
    this.ports.reset();
    this.ports.event({
      kind: "supervision",
      msg: `stopped: ${id} (${reason})`,
    });
    return true;
  }

  releaseJobs() {
    return this.releases.jobs();
  }

  submitReleaseReport(report: ReleaseReport) {
    this.releases.submit(report);
  }

  /** An assigned handoff keeps the same delivery barrier through receipt,
   * original and answer. Never run a second plan against the previous turn. */
  async checkSupervisedReply(
    sup: StoredSupervision,
    pending: NonNullable<StoredSupervision["pendingReceipt"]>,
    agent: Agent,
  ) {
    const { actionId, session, target } = pending;
    if (!target.text || !target.delivery?.turnId || target.agent !== agent.key || session !== agent.sessionKey) return;
    const current = () => {
      this.checkHandoff(sup);
      if (sup.pendingReceipt !== pending) throw new Error("本次回执已处理。");
    };
    const follow: Affair = {
      id: sup.id,
      kind: "follow",
      grantVersion: sup.grantVersion,
      actionId,
      agent: agent.key,
      session,
      state: "waiting",
      origin: target.origin,
      turnId: target.delivery.turnId,
      text: target.text,
      createdAt: pending.at,
    };
    const read = (before?: string) => {
      current();
      return this.ports.ask(agent.deviceId, "session.events", { agent: agent.key, limit: 100, before }, 5000);
    };
    const page = await followHistory(follow, await read(), read);
    current();
    const live = this.ports.agentByKey(agent.key);
    if (!validPage(agent, live, page) || !sameRuntimeObservation(agent.observation, live?.observation) ||
        !sameRuntimeObservation(agent.observation, page.observation) || agent.observation?.phase === "unknown") return;
    const delivery = reconcileDelivery(target.delivery, session, target.text, page.events);
    const item = this.ports.items().find((i) => i.action?.id === actionId);
    const old = item?.action?.delivery;
    if (
      item?.action &&
      old?.requestId === delivery.requestId &&
      (old.originalId !== delivery.originalId || old.replyId !== delivery.replyId)
    ) {
      this.ports.put({ ...item, action: { ...item.action, delivery, result: deliveryText(delivery) } });
    }
    const next = observe(follow, agent, page, this.ports.now());
    if (next.takeover) {
      this.stopSupervision(sup.id, "takeover");
      return;
    }
    if (!delivery.originalId || !currentReply(agent, page, target.delivery.turnId)) return;
    if (next.awaitingInput || agent.errored) {
      const signature = agent.errored ? "failed" : "prompt:" + next.observed;
      if (pending.notified === signature) return;
      pending.notified = signature;
      this.ports.store.putSupervision(sup.id, sup);
      const target = this.ports.wake.target(agent, sup.grantVersion, true);
      if (!target) return;
      const result = await this.ports.wake.assess({
        kind: "reply", targets: [target], facts: { state: next.state,
          question: next.latest && !isCredential(next.latest) ? next.latest : undefined, error: agent.errored },
        current: () => this.supervisions.includes(sup) && sup.pendingReceipt === pending &&
          pending.notified === signature && sup.expiresAt > this.ports.now(),
      });
      if (result?.current()) await this.ports.emit({
        kind: "progress", service: "reply", agent: agent.key, eventId: next.observed, supervisionId: sup.id,
        title: result.title, verdict: result.verdict, stage: result.stage,
        body: result.body, details: result.details, images: result.images, grantVersions: result.grantVersions,
      }, session, result.sources);
      return;
    }
    if (!delivery.replyId || next.observed !== delivery.replyId || next.state !== "replied") return;
    // A matching reply clears the delivery barrier. Its meaning belongs to
    // Astra; a successful receipt is never a judgement about the outcome.
    this.save(sup, { pendingReceipt: undefined, lastSummary: deliveryText(delivery),
      checks: delivered(sup, actionId, "replied") });
    await this.runSupervision(sup, "reply", agent, undefined, {
      event: delivery.replyId, text: next.latest && !isCredential(next.latest) ? next.latest : undefined, at: next.latestAt,
    });
  }

  matchesSupervision(s: Supervision, a: Agent, _directory?: AgentDirectory): boolean {
    if (a.isShell || s.agent !== a.key || (s.session !== undefined && a.sessionKey !== s.session) ||
        !this.ports.wake.follows(a, s.grantVersion)) return false;
    if (!s.assignment) return true;
    const link = projectFor(this.ports.projects(), a);
    const expected = s.assignment;
    return !!link && !!projectFor([expected], a) && expected.project === link.project &&
      expected.role === link.role && expected.goal === link.goal && expected.updatedAt === link.updatedAt;
  }

  supervisionsFor(a: Agent, now = this.ports.now()): Supervision[] {
    return this.supervisions.filter((s) =>
      !s.grants?.release && s.expiresAt > now && s.turns < s.maxTurns && this.matchesSupervision(s, a),
    );
  }

  endReassignedSupervision(s: Supervision) {
    if (s.assignment) this.stopSupervision(s.id, "reassigned");
  }

  tickSupervisions(): void {
    const p = this.ports;
    if (p.closed()) return;
    this.handover.tick(this.completed);
    const now = p.now();
    for (const s of [...this.supervisions]) {
      if (s.expiresAt <= now) {
        this.stopSupervision(s.id, "expired");
        continue;
      }
      if (s.grants?.release || this.supervisionRuns.has(s.id)) continue;
      const a = s.agent && p.agentByKey(s.agent);
      // A pinned confirmation may still reconcile its request id after
      // revocation. It cannot authorize another read or a new task.
      if (a && !this.matchesSupervision(s, a) && (!s.pendingReceipt || s.pendingReceipt.target.delivery?.status === "accepted")) {
        this.stopSupervision(s.id, "permission");
        continue;
      }
      const pending = s.pendingReceipt || p.unresolvedSupervisionAction(s.id);
      if (!pending && s.turns >= s.maxTurns) {
        this.stopSupervision(s.id, "limit");
        continue;
      }
      const due = pollsDue(s, now);
      if (!due.count) continue;
      if (!a || pending || !p.wake.available || !p.wake.target(a, s.grantVersion, true)) {
        const reason = !a ? "原会话离线或暂不可用" : pending ? "等待跟进确认、回执或同轮答复" :
          p.wake.quiet ? "处于免打扰时段" : !p.wake.configured ? "Astra 暂不可用" : "没有有效的巡查授权";
        this.save(s, {
          checks: missedPolls(s.checks ?? [], due.first, due.count, reason, now),
          nextPollAt: due.nextPollAt, lastSummary: reason,
        });
        continue;
      }
      void this.runSupervision(s, "poll", a);
    }
  }

  async runSupervision(
    sup: Supervision,
    trigger: "status_change" | "blocked" | "poll" | "reply",
    agent: Agent,
    unchanged: () => boolean = () => true,
    reply?: { event: string; text?: string; at?: number },
  ): Promise<void> {
    const p = this.ports;
    const live = this.supervisions.find((s) => s === sup);
    if (!live || live.grants?.release || live.pendingReceipt || live.turns >= live.maxTurns ||
      p.unresolvedSupervisionAction(live.id) || this.supervisionRuns.has(live.id)) return;
    const current = () => !p.closed() && this.supervisions.includes(live) && live.expiresAt > p.now() &&
      this.matchesSupervision(live, agent) && unchanged();
    const target = p.wake.target(agent, live.grantVersion, true);
    if (!target || !p.wake.available || !current()) return;
    const now = p.now();
    const due = pollsDue(live, now);
    if (trigger === "poll" && !due.count) return;
    const history = summarizeSupervision(live);
    const checks = trigger === "poll"
      ? missedPolls(live.checks ?? [], due.first, due.count - 1, "已过巡查时间，没有执行记录", now)
      : live.checks ?? [];
    const reservation: SupervisionCheck = { at: now, trigger, outcome: "running" };
    const ac = new AbortController();
    this.supervisionRuns.set(live.id, ac);
    const save = (check: SupervisionCheck, lastSummary?: string) => {
      if (p.closed() || !this.supervisions.includes(live) || live.checks?.at(-1)?.outcome !== "running") return;
      this.save(live, { checks: [...checks, check], ...(check.readAt !== undefined && { lastCheckedAt: check.readAt }),
        ...(lastSummary && { lastSummary }) }, check.outcome !== "running");
    };
    const review = new SupervisionReview({ agent, now: p.now, current, save }, reservation, history.latest);
    try {
      // The slot survives a crash, but it never populates lastCheckedAt.
      this.save(live, {
        turns: live.turns + 1, checks: [...checks, reservation],
        nextPollAt: trigger === "poll" ? due.nextPollAt : due.first,
      });
      const title = live.assignment ? projectName(live.assignment) : live.scope || p.handleByKey(agent.key);
      const remaining = Math.min(live.maxTurns - live.turns, pollsDue(live, live.expiresAt).count);
      const result = await p.wake.assess({
        kind: "supervision",
        heading: { title },
        targets: [target],
        current,
        signal: ac.signal,
        supervision: live,
        supervisionReview: review,
        facts: {
          trigger, reply, id: live.id, goal: live.goal, handoff: live.handoff, turn: live.turns,
          remainingPolls: remaining, nextPollAt: remaining ? live.nextPollAt : null,
          maxTurns: live.maxTurns, expiresAt: live.expiresAt, latest: history.latest,
          latestReview: history.latestReview, followUp: history.followUp, lastCheck: history.lastCheck,
        },
      });
      if (!current() || !p.wake.target(agent, live.grantVersion, true) || p.wake.quiet) return;
      const pending = p.unresolvedSupervisionAction(live.id);
      const needsConfirmation = pending?.state === "pending";
      if (needsConfirmation) {
        save(review.finish(pending.id), "跟进草稿待确认，尚未发送。");
        if (!await p.wake.recheck(target) || !current() || p.wake.quiet) return;
        const latest = p.unresolvedSupervisionAction(live.id);
        if (latest?.state !== "pending" || latest.id !== pending.id) return;
      } else if (!result?.current()) return;
      const body = needsConfirmation ? "跟进草稿等你确认，尚未发送。" : result!.body;
      if (!needsConfirmation) save(review.finish(), clip(oneLine(body), 160));
      if (!current()) return;
      await p.emit({
        kind: "progress", agent: agent.key, title, supervisionId: live.id,
        grantVersions: noticeGrant(agent.key, agent.sessionKey, live.grantVersion),
        service: reply ? "reply" : undefined, eventId: reply?.event,
        body, verdict: needsConfirmation ? "decide" : result?.verdict,
        stage: needsConfirmation ? "待确认" : result?.stage,
        details: needsConfirmation ? undefined : result?.details,
        images: needsConfirmation ? undefined : result?.images,
      }, agent.sessionKey, result?.sources);
    } catch {
      review.fail("巡查未完成");
      p.event({ kind: "supervision", level: "warn", msg: "supervision could not complete" });
    } finally {
      this.supervisionRuns.delete(live.id);
      const check = review.finish();
      save(check, check.assessment ?? check.reason);
    }
  }
}
