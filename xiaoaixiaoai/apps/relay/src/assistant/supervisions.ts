import { noticeGrant } from "./notice-publisher.ts";
import {
  type Delivery, deliveryText, reconcileDelivery, sameRuntimeObservation, type Affair, type ProjectLink, type Agent,
  type AssistantAction, type AssistantItem, type ReleaseReport, type Supervision,
} from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";
import type { EventInput } from "../eventlog.ts";
import { followHistory, observe } from "./affairs.ts";
import { projectFor, projectName, validPage } from "./projects.ts";
import { currentReply } from "./project-bindings.ts";
import type { AgentDirectory } from "./agent-directory.ts";
import { clip, oneLine } from "./speech.ts";
import { ReleaseSupervisor, type ReleasePorts, preserveReleaseRecord } from "./release-supervisor.ts";
import type { AssistantHost, PublishNotice } from "./assistant-ports.ts";
import type { DispatchTarget } from "./original-delivery.ts";
import type { WakeEngine } from "./wake-engine.ts";

// Persist the exact unresolved request with its owner, independent of chat
// retention. Keep its body and receipt arguments out of public supervision data.
export type StoredSupervision = Supervision & {
  pendingReceipt?: {
    actionId: string;
    session: string;
    target: DispatchTarget;
    at: number;
    notified?: string;
  };
};

interface Ports extends ReleasePorts {
  wake: WakeEngine;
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

export class Supervisions {
  private readonly ports: Ports;
  private readonly releases: ReleaseSupervisor;
  constructor(ports: Ports) {
    this.ports = ports;
    this.supervisions = ports.store.listSupervisions<StoredSupervision>();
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
  private supervisionRuns = new Map<string, AbortController>();
  get entries(): readonly StoredSupervision[] {
    return this.supervisions;
  }
  close() {
    for (const ac of this.supervisionRuns.values()) ac.abort();
  }
  snapshot() {
    return this.supervisions
      .map(({ pendingReceipt: _, ...visible }) => visible)
      .sort((a, b) => a.createdAt - b.createdAt);
  }
  reserveReceipt(id: string, receipt: NonNullable<StoredSupervision["pendingReceipt"]>, live: boolean) {
    const sup = this.supervisions.find((s) => s.id === id);
    if (!sup || sup.grants?.release) return;
    if (sup.pendingReceipt) {
      if (live && sup.pendingReceipt.actionId !== receipt.actionId) throw new Error("上一条托管原文还在核对。");
      return;
    }
    sup.pendingReceipt = receipt;
    this.ports.store.putSupervision(sup.id, sup);
  }
  resolveReceipt(actionId: string, delivery: Delivery, broadcast: boolean) {
    const sup = this.supervisions.find((s) => s.pendingReceipt?.actionId === actionId);
    if (sup?.pendingReceipt && sup.pendingReceipt.target.delivery?.requestId === delivery.requestId) {
      if (delivery.status === "accepted" || delivery.status === "rejected") {
        const agent = sup.agent && this.ports.agentByKey(sup.agent);
        if (delivery.status === "accepted" && (!agent || this.matchesSupervision(sup, agent))) {
          // Receiving an id is not evidence the original text or answer is visible.
          sup.pendingReceipt.target.delivery = delivery;
        } else delete sup.pendingReceipt;
        sup.lastCheckedAt = this.ports.now();
        sup.lastSummary = deliveryText(delivery);
        this.ports.store.putSupervision(sup.id, sup);
        if (broadcast) this.ports.reset();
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

  addSupervision(s: Supervision): void {
    const agent = s.agent && this.ports.agentByKey(s.agent);
    if (!agent || !this.matchesSupervision(s, agent)) throw new Error("请核对托管会话和跟进授权。");
    const existing = this.supervisions.find(
      (x) => x.id === s.id || (s.agent ? x.agent === s.agent : !x.agent && (x.scope ?? "") === (s.scope ?? "")),
    );
    if (existing?.pendingReceipt) throw new Error("还有一条托管原文在等回执，请先核对。");
    preserveReleaseRecord(existing, s);
    if (existing?.id === s.id) {
      this.supervisionRuns.get(s.id)?.abort();
      this.ports.store.putSupervision(s.id, s);
      this.supervisions[this.supervisions.indexOf(existing)] = s;
      for (const it of this.ports.items()) {
        if (it.action?.supervisionId === s.id && it.action.state === "pending") {
          this.ports.put({
            ...it,
            action: { ...it.action, state: "expired", result: "托管交接已更新，请重新查看操作。" },
          });
        }
      }
    } else {
      if (existing) this.stopSupervision(existing.id);
      this.ports.store.putSupervision(s.id, s);
      this.supervisions.push(s);
    }
    this.ports.reset();
    this.ports.event({
      kind: "supervision",
      msg: `started: ${s.id} scope=${s.scope ?? (s.agent ? this.ports.handleByKey(s.agent) : "all")} every=${Math.round(s.checkEveryMs / 60_000)}m maxTurns=${s.maxTurns}`,
    });
  }

  stopSupervision(id: string): boolean {
    const idx = this.supervisions.findIndex((s) => s.id === id);
    if (idx < 0) return false;
    const [removed] = this.supervisions.splice(idx, 1);
    this.supervisionRuns.get(id)?.abort();
    this.ports.store.deleteSupervision(id);
    for (const it of this.ports.items()) {
      if (it.action?.supervisionId === id && it.action.state === "pending") this.ports.findAction(it.action.id);
    }
    this.ports.reset();
    this.ports.event({
      kind: "supervision",
      msg: `stopped: ${id} (${removed?.scope ?? (removed?.agent ? this.ports.handleByKey(removed.agent) : "all")})`,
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
      this.stopSupervision(sup.id);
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
        kind: "reply", targets: [target], facts: { state: next.state, question: next.latest, error: agent.errored },
        current: () => this.supervisions.includes(sup) && sup.pendingReceipt === pending &&
          pending.notified === signature && sup.expiresAt > this.ports.now(),
      });
      if (result?.current()) await this.ports.emit({
        kind: "progress", service: "reply", agent: agent.key, eventId: next.observed,
        title: result.title, verdict: result.verdict, stage: result.stage,
        body: result.body, details: result.details, grantVersions: result.grantVersions,
      }, session, result.sources);
      return;
    }
    if (!delivery.replyId || next.observed !== delivery.replyId || next.state !== "replied") return;
    // A matching reply clears the delivery barrier. Its meaning belongs to
    // Astra; a successful receipt is never a judgement about the outcome.
    delete sup.pendingReceipt;
    sup.lastSummary = deliveryText(delivery);
    sup.lastCheckedAt = this.ports.now();
    this.ports.store.putSupervision(sup.id, sup);
    this.ports.reset();
    await this.runSupervision(sup, "reply", agent, undefined, {
      event: delivery.replyId, text: next.latest, at: next.latestAt,
    });
  }

  matchesSupervision(s: Supervision, a: Agent, _directory?: AgentDirectory): boolean {
    if (a.isShell || s.agent !== a.key || !this.ports.wake.follows(a, s.grantVersion)) return false;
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
    if (s.assignment) this.stopSupervision(s.id);
  }

  tickSupervisions(): void {
    const p = this.ports;
    if (p.closed()) return;
    const now = p.now();
    for (const s of [...this.supervisions]) {
      if (s.expiresAt <= now) {
        this.stopSupervision(s.id);
        continue;
      }
      if (s.grants?.release || s.pendingReceipt || p.unresolvedSupervisionAction(s.id)) continue;
      if (now - (s.lastCheckedAt ?? s.createdAt) < s.checkEveryMs) continue;
      if (s.turns >= s.maxTurns) {
        this.stopSupervision(s.id);
        continue;
      }
      const a = s.agent && p.agentByKey(s.agent);
      if (!a) continue;
      if (!this.matchesSupervision(s, a)) {
        this.endReassignedSupervision(s);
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
    if (!current()) return;
    const target = p.wake.target(agent, live.grantVersion, true);
    const ac = new AbortController();
    this.supervisionRuns.set(live.id, ac);
    try {
      // Persist the time slot before I/O, even if the configured model is
      // absent. Recovery never replays the missed supervision or a proposal.
      const canRun = !!target && p.wake.available;
      const reserved = {
        lastCheckedAt: p.now(), turns: live.turns + (canRun ? 1 : 0),
        ...(!p.wake.quiet && target && !canRun ? { lastSummary: "Astra 暂不可用，本轮没有执行新操作。" } : {}),
      };
      p.store.putSupervision(live.id, { ...live, ...reserved });
      Object.assign(live, reserved);
      p.reset();
      if (!target || !canRun) return;
      const title = live.assignment ? projectName(live.assignment) : p.handleByKey(agent.key);
      const result = await p.wake.assess({
        kind: "supervision",
        heading: { title },
        targets: [target],
        current,
        signal: ac.signal,
        supervision: live,
        facts: {
          trigger, reply, id: live.id, goal: live.goal, handoff: live.handoff, turn: live.turns,
          maxTurns: live.maxTurns, expiresAt: live.expiresAt, lastSummary: live.lastSummary,
        },
      });
      if (!current() || !p.wake.target(agent, live.grantVersion, true) || p.wake.quiet) return;
      const pending = p.unresolvedSupervisionAction(live.id);
      const needsConfirmation = pending?.state === "pending";
      if (needsConfirmation) {
        if (!await p.wake.recheck(target) || !current() || p.wake.quiet) return;
        const latest = p.unresolvedSupervisionAction(live.id);
        if (latest?.state !== "pending" || latest.id !== pending.id) return;
      } else if (!result?.current()) return;
      const body = needsConfirmation ? "跟进草稿等你确认，尚未发送。" : result!.body;
      const lastSummary = clip(oneLine(body), 160);
      p.store.putSupervision(live.id, { ...live, lastSummary });
      live.lastSummary = lastSummary;
      p.reset();
      if (!current()) return;
      await p.emit({
        kind: "progress", agent: agent.key, title,
        grantVersions: noticeGrant(agent.key, agent.sessionKey, live.grantVersion),
        service: reply ? "reply" : undefined, eventId: reply?.event,
        body, verdict: needsConfirmation ? "decide" : result?.verdict,
        stage: needsConfirmation ? "待确认" : result?.stage,
        details: needsConfirmation ? undefined : result?.details,
      }, agent.sessionKey, result?.sources);
    } catch {
      p.event({ kind: "supervision", level: "warn", msg: "supervision could not complete" });
    } finally {
      this.supervisionRuns.delete(live.id);
    }
  }
}
