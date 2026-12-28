import { noticeGrant } from "./notice-publisher.ts";
import {
  deliveryText,
  type Delivery,
  type ProjectLink,
  type Agent,
  type AssistantAction,
  type AssistantItem,
  type Supervision,
} from "@xiaoaixiaoai/protocol";
import { active, sameOrigin } from "./affairs.ts";
import { projectFor } from "./projects.ts";
import type { Permissions } from "./permissions.ts";
import type { AgentDirectory } from "./agent-directory.ts";
import type { PublishNotice } from "./assistant-ports.ts";
import { newId } from "./assistant-format.ts";
import type { OriginalDelivery, DispatchTarget } from "./original-delivery.ts";
import { type Agenda, affairSubject } from "./agenda.ts";
import type { FollowMonitor } from "./follow-monitor.ts";
import type { DraftControls } from "./draft-controls.ts";
import type { Supervisions, StoredSupervision } from "./supervisions.ts";

interface Ports {
  permissions: Pick<Permissions, "check">;
  matchesBody: (action: AssistantAction) => boolean;
  completionFor: DraftControls["completionFor"];
  now: () => number;
  closed: () => boolean;
  items: () => readonly AssistantItem[];
  put: (item: AssistantItem, broadcast?: boolean) => AssistantItem;
  projects: () => readonly ProjectLink[];
  agentByKey: (key: string) => Agent | undefined;
  supervisions: () => readonly StoredSupervision[];
  matchesSupervision: (s: Supervision, a: Agent, d?: AgentDirectory) => boolean;
  later: (ms: number, fn: () => Promise<void>) => void;
  emit: PublishNotice;
  pollAffair: FollowMonitor["pollAffair"];
  agenda: Pick<Agenda, "entries" | "saveAffair" | "removeRejected">;
  supervision: Pick<Supervisions, "reserveReceipt" | "resolveReceipt">;
  dispatch: OriginalDelivery["dispatch"];
  reportDue: FollowMonitor["reportDue"];
  checkSupervisedReply: Supervisions["checkSupervisedReply"];
}

export class ReceiptTracker {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  private polling = new Set<string>();

  // Claim before the first await, across chat drafts, named work and
  // supervision. Two different request ids can still refer to one original.
  // A durable follow remains authoritative after chat clear or restart.
  private conflicts(act: AssistantAction, session: string | undefined) {
    const after = act.replyToEventId ?? act.after;
    if (!session || after === undefined || !act.agent) return false;
    const blocked = this.ports.agenda.entries.some(
      (f) =>
        f.actionId &&
        f.actionId !== act.id &&
        f.agent === act.agent &&
        f.session === session &&
        f.origin?.device === act.device &&
        ((f.receipt && !f.receipt.rejection && f.receipt.after === after) ||
          (f.submittedAfter === after && f.text === act.text)),
    );
    if (blocked) return true;
    if (
      this.ports.supervisions().some((s) => {
        const p = s.pendingReceipt;
        return (
          p &&
          p.actionId !== act.id &&
          p.session === session &&
          p.target.agent === act.agent &&
          p.target.device === act.device &&
          p.target.after === after
        );
      })
    )
      return true;
    return this.ports
      .items()
      .some(
        ({ action: a, agentSessionKey }) =>
          a?.kind === "send" &&
          a.id !== act.id &&
          a.agent === act.agent &&
          a.device === act.device &&
          agentSessionKey === session &&
          (a.replyToEventId ?? a.after) === after &&
          (["running", "queued", "unknown"].includes(a.state) || (a.state === "done" && a.text === act.text)),
      );
  }

  async submit(act: AssistantAction, session?: string): Promise<Delivery> {
    if (!this.ports.matchesBody(act) || (act.onCompletion && !this.ports.completionFor(act.id)))
      return {
        status: "rejected",
        requestId: act.delivery?.requestId ?? "",
        reason: "正文或汇报条件与核对过的草稿不一致，没有提交。请重新拟稿。",
      };
    if (this.conflicts(act, session))
      return {
        status: "rejected",
        requestId: act.delivery?.requestId ?? "",
        reason: "这条没有重复提交。请先核对同一轮的原文和回执。",
      };
    this.polling.add(act.id);
    try {
      this.reserveFollow(act, session);
      return await this.ports.dispatch(act, session, false);
    } finally {
      this.polling.delete(act.id);
    }
  }

  restore() {
    // Upgrade saved action cards from versions that only polled the chat.
    for (const it of this.ports.items()) {
      const act = it.action;
      if (act?.kind !== "send") continue;
      const follow = this.ports.agenda.entries.find((f) => f.actionId === act.id);
      if (!follow && (act.state === "unknown" || act.state === "queued"))
        this.reserveFollow(act, it.agentSessionKey, false);
      else if (
        (follow?.receipt || act.supervisionId) &&
        (act.state === "done" || act.state === "failed") &&
        act.delivery
      )
        this.resolveFollow(act.id, act.delivery, false);
    }
  }

  tick() {
    for (const sup of this.ports.supervisions()) {
      if (sup.pendingReceipt) this.pollReceipt(sup.pendingReceipt.actionId);
    }
    // A pending follow is polled by FollowMonitor, including when the chat
    // has been pruned. Starting it here too would make its own deadline check
    // race the freshly started lookup and report a stale "unknown" result.
    const owned = new Set(this.ports.agenda.entries.filter((f) => f.receipt).map((f) => f.actionId));
    for (const { action } of this.ports.items()) {
      if (
        action?.kind === "send" &&
        !owned.has(action.id) &&
        action.delivery &&
        (action.state === "queued" || action.state === "unknown")
      )
        this.pollReceipt(action.id);
    }
  }

  /** Reserve once, before submit. Pending receipts never read an unrelated turn. */
  private reserveFollow(act: AssistantAction, session?: string, broadcast = true) {
    const after = act.replyToEventId ?? act.after;
    if (
      !act.delivery?.requestId ||
      !act.agent ||
      !act.text ||
      !session ||
      after === undefined ||
      this.ports.agenda.entries.some((a) => a.actionId === act.id)
    )
      return;
    const agent = this.ports.agentByKey(act.agent);
    const same = agent && agent.sessionKey === session && sameOrigin(act.origin, agent) ? agent : undefined;
    const origin = act.origin;
    if (!origin || origin.device !== act.device) return;
    if (act.supervisionId) {
      const { agent, device, text, delivery } = act;
      this.ports.supervision.reserveReceipt(
        act.supervisionId,
        { actionId: act.id, session, at: act.createdAt, target: { agent, device, text, delivery, origin, after } },
        broadcast,
      );
      return;
    }
    const link = same && projectFor(this.ports.projects(), same);
    this.ports.agenda.saveAffair(
      {
        id: newId("f"),
        kind: "follow",
        grantVersion: act.grantVersion,
        state: "waiting",
        agent: act.agent,
        session,
        origin,
        project: link?.project ?? origin.cwd ?? origin.where,
        target: link?.role ?? act.agentTitle,
        actionId: act.id,
        submittedAfter: after,
        onCompletion: act.onCompletion,
        completionGoal: act.onCompletion ? this.ports.completionFor(act.id) : undefined,
        onlyIfPending: act.onlyIfPending,
        onlyIfNoReply: act.onlyIfNoReply,
        text: act.text,
        createdAt: this.ports.now(),
        dueAt: act.dueAt,
        receipt: { requestId: act.delivery.requestId, after },
        nextCheck: this.ports.now(),
        problem: act.state === "queued" ? deliveryText(act.delivery) : "还没确认接收，先别重复发送。",
      },
      broadcast,
    );
  }

  /** Re-read after every await. Pause, cancellation, rescheduling and a reported
   * deadline must all survive a late receipt. Never re-create a removed follow. */
  resolveFollow(actionId: string, delivery: Delivery, broadcast = true) {
    if (this.ports.supervision.resolveReceipt(actionId, delivery, broadcast)) return;
    const a = this.ports.agenda.entries.find((f) => f.actionId === actionId);
    if (a && !active(a) && delivery.status === "rejected" && a.submittedAfter !== undefined) {
      this.ports.agenda.saveAffair({ ...a, submittedAfter: undefined }, broadcast);
      return;
    }
    if (!a?.receipt || a.receipt.requestId !== delivery.requestId || !active(a)) return;
    if (delivery.status === "rejected") {
      if (a.state === "paused") {
        // An answer to a query already in flight may outlive the chat or the
        // host connection. Keep it for the owner, without interrupting a pause.
        const rejection = deliveryText(delivery);
        this.ports.agenda.saveAffair(
          { ...a, submittedAfter: undefined, receipt: { ...a.receipt, rejection }, problem: rejection },
          broadcast,
        );
        return;
      }
      this.ports.agenda.removeRejected(a, broadcast);
      return;
    }
    if (delivery.status !== "accepted" || !delivery.turnId) {
      if (delivery.status === "queued" && a.problem !== deliveryText(delivery))
        this.ports.agenda.saveAffair({ ...a, problem: deliveryText(delivery) }, broadcast);
      return;
    }
    // The exact request receipt survives lost access. It confers no
    // permission to open a transcript or continue a previous delegation.
    const agent = a.agent && this.ports.agentByKey(a.agent);
    const canFollow = a.grantVersion !== undefined && (!agent || (
      this.ports.permissions.check(agent, "background", a.grantVersion) !== undefined &&
      this.ports.permissions.check(agent, "follow", a.grantVersion) !== undefined
    ));
    const next = {
      ...a,
      state: canFollow || a.state === "paused" ? a.state : "done" as const,
      receipt: undefined,
      submittedAfter: a.receipt.after,
      acceptedRequest: delivery.requestId,
      turnId: delivery.turnId,
      problem: undefined,
      nextCheck: !canFollow || a.state === "paused" ? undefined : this.ports.now(),
    };
    this.ports.agenda.saveAffair(next, broadcast);
    if (canFollow) return next;
  }

  pollReceipt(actionId: string) {
    const it = this.ports.items().find((item) => item.action?.id === actionId);
    const act = it?.action;
    const follow = this.ports.agenda.entries.find((f) => f.actionId === actionId);
    if (follow && (!active(follow) || follow.state === "paused")) return;
    if (this.polling.has(actionId)) {
      // A lookup will either reconcile the exact original or report the
      // unresolved state itself. A submission can still be awaiting its RPC.
      if (follow?.receipt && act?.state === "running") this.ports.reportDue(follow, this.ports.now());
      return;
    }
    const sup = this.ports.supervisions().find((s) => s.pendingReceipt?.actionId === actionId);
    if (act?.supervisionId && !sup && !this.ports.supervisions().some((s) => s.id === act.supervisionId)) return;
    let target: DispatchTarget, session: string | undefined;
    if (sup?.pendingReceipt) {
      if (sup.expiresAt <= this.ports.now()) return;
      const agent = sup.pendingReceipt.target.agent && this.ports.agentByKey(sup.pendingReceipt.target.agent);
      if (!agent) return;
      ({ target, session } = sup.pendingReceipt);
      if (target.delivery?.status === "accepted") {
        if (!this.ports.matchesSupervision(sup, agent)) return;
        this.polling.add(actionId);
        void this.ports
          .checkSupervisedReply(sup, sup.pendingReceipt, { ...agent })
          .catch(() => {
            /* Retry the same turn after a disconnect. */
          })
          .finally(() => this.polling.delete(actionId));
        return;
      }
    } else if (follow?.receipt) {
      target = {
        agent: follow.agent,
        device: follow.origin?.device,
        text: follow.text,
        origin: follow.origin,
        delivery: { requestId: follow.receipt.requestId, status: "unknown" },
        after: follow.receipt.after,
      };
      session = follow.session;
    } else {
      if (!act?.delivery || act.kind !== "send" || (act.state !== "unknown" && act.state !== "queued")) return;
      target = act;
      session = it?.agentSessionKey;
    }
    // A confirmed request can be reconciled after revocation. It cannot
    // authorize a history read, and a legacy key alone is not a recipient.
    if (!target.origin || target.origin.device !== target.device || !target.delivery?.requestId) return;
    this.polling.add(actionId);
    void this.ports
      .dispatch(target, session, true)
      .then((delivery) => {
        if (this.ports.closed()) return;
        if (sup && !this.ports.supervisions().includes(sup)) return;
        const current = this.ports.agenda.entries.find((f) => f.actionId === actionId);
        if (delivery.status !== "accepted" && delivery.status !== "rejected") {
          if (current?.receipt) this.ports.reportDue(current, this.ports.now());
          return;
        }
        const visible = it && act && this.ports.items().includes(it) && act.delivery?.requestId === delivery.requestId;
        if (visible) {
          this.ports.put({
            ...it,
            action: {
              ...act,
              delivery,
              state: delivery.status === "accepted" ? "done" : "failed",
              result: deliveryText(delivery),
              doneAt: this.ports.now(),
            },
          });
        }
        const resolved = this.resolveFollow(actionId, delivery);
        if (sup && delivery.status === "rejected") {
          void this.ports.emit(
            {
              kind: "reminder",
              verdict: "failed",
              title: sup.scope || "托管跟进",
              body: deliveryText(delivery),
              agent: target.agent,
              grantVersions: noticeGrant(target.agent, session, sup.grantVersion),
            },
            session,
          );
        } else if (resolved && resolved.state !== "paused") this.ports.pollAffair(resolved);
        else if (
          delivery.status === "rejected" &&
          current?.receipt &&
          current.state !== "paused" &&
          (!visible || current.reportedAt || current.dueAt)
        ) {
          void this.ports.emit(
            {
              kind: "reminder",
              agent: current.agent,
              grantVersions: noticeGrant(current.agent, current.session, current.grantVersion),
              title: affairSubject(current),
              body: deliveryText(delivery),
              verdict: "failed",
            },
            current.session,
          );
        }
      })
      .finally(() => this.polling.delete(actionId));
  }

  // The normal reminder tick can be 15s away. During this short window only
  // query the saved request, then the matching follow-up. Never submit again.
  checkSoon(actionId: string) {
    for (const delay of [400, 1800, 5000, 10000]) {
      this.ports.later(delay, async () => {
        if (this.ports.closed()) return;
        const item = this.ports.items().find((i) => i.action?.id === actionId);
        const act = item?.action;
        const follow = this.ports.agenda.entries.find((a) => a.actionId === actionId);
        if (
          follow?.receipt ||
          act?.state === "queued" ||
          act?.state === "unknown" ||
          this.ports.supervisions().some((s) => s.pendingReceipt?.actionId === actionId)
        )
          return this.pollReceipt(actionId);
        if (act?.delivery?.replyId) return;
        if (follow && follow.state === "waiting" && !follow.observed && !follow.problem) this.ports.pollAffair(follow);
      });
    }
  }
}
