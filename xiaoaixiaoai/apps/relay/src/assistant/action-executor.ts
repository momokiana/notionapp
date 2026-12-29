import {
  deliveryText,
  type Agent,
  type AssistantAction,
  type AssistantItem,
  type Supervision,
} from "@xiaoaixiaoai/protocol";
import type { EventInput } from "../eventlog.ts";
import type { AgentDirectory } from "./agent-directory.ts";
import { noticeGrant } from "./notice-publisher.ts";
import type { PublishNotice } from "./assistant-ports.ts";
import { fmtTime } from "./assistant-format.ts";
import type { StoredAffair } from "./agenda.ts";
import type { ReceiptTracker } from "./receipt-tracker.ts";
import type { StoredSupervision } from "./supervisions.ts";

interface Ports {
  items: () => readonly AssistantItem[];
  put: (item: AssistantItem, broadcast?: boolean) => AssistantItem;
  now: () => number;
  closed: () => boolean;
  supervisions: () => readonly StoredSupervision[];
  matchesSupervision: (s: Supervision, a: Agent, d?: AgentDirectory) => boolean;
  agentByKey: (key: string) => Agent | undefined;
  event: (e: EventInput) => void;
  emit: PublishNotice;
  affairs: () => readonly StoredAffair[];
  addSupervision: (s: Supervision, replaces?: string) => void;
  receipts: Pick<ReceiptTracker, "resolveFollow" | "submit" | "checkSoon">;
}

export class ActionExecutor {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  async execute(it: AssistantItem): Promise<AssistantAction> {
    const act = it.action!;
    const running = this.ports.put({ ...it, action: { ...act, state: "running" } });
    let result: string;
    let delivery = act.delivery;
    let state: AssistantAction["state"] = "done";
    const t0 = Date.now();
    try {
      if (act.kind === "supervise") {
        const draft = act.supervisionDraft;
        if (!draft?.handoff || !draft.scope) throw new Error("交接计划不完整");
        const createdAt = this.ports.now();
        const sup = { ...draft, createdAt, expiresAt: act.replacesSupervisionId ? draft.expiresAt :
          createdAt + draft.expiresAt - draft.createdAt };
        const target = sup.agent && this.ports.agentByKey(sup.agent);
        if (!target || !this.ports.matchesSupervision(sup, target))
          throw new Error("原会话或分工已经变化，请重新交接。");
        this.ports.addSupervision(sup, act.replacesSupervisionId);
        result = `已接班，托管「${draft.scope}」至 ${fmtTime(sup.expiresAt)}。`;
      } else if (act.kind === "send") {
        delivery = await this.ports.receipts.submit(act, it.agentSessionKey);
        result = deliveryText(delivery);
        state = delivery.status === "accepted" ? "done" : delivery.status === "rejected" ? "failed" : delivery.status;
      } else {
        throw new Error("旧版操作已失效，请本人在对应页面处理。");
      }
    } catch (e) {
      state = "failed";
      result = (e as Error).message;
    }
    const done: AssistantAction = {
      ...act,
      state,
      result,
      ...(delivery ? { delivery } : {}),
      ...(state === "done" ? { doneAt: this.ports.now() } : {}),
    };
    if (this.ports.closed()) return done;
    // A clear or a long burst of chat must not resurrect the original card.
    const visible = this.ports.items().includes(running);
    if (visible) this.ports.put({ ...it, action: done });
    if (done.kind === "send" && delivery) {
      const prior = this.ports.affairs().find((f) => f.actionId === done.id);
      this.ports.receipts.resolveFollow(done.id, delivery);
      if (!visible && delivery.status === "rejected" && prior?.receipt && prior.state !== "paused") {
        void this.ports.emit(
          {
            kind: "reminder",
            agent: act.agent,
            title: act.agentTitle || "代发未送出",
            body: deliveryText(delivery),
            verdict: "failed",
            grantVersions: noticeGrant(act.agent, it.agentSessionKey, act.grantVersion),
          },
          it.agentSessionKey,
        );
      }
      if (state === "queued" || state === "unknown" || state === "done") this.ports.receipts.checkSoon(done.id);
    }
    this.ports.event({
      kind: "action",
      level: state === "done" ? "info" : "warn",
      msg: [act.kind, state, String(Date.now() - t0) + "ms"].join(" "),
      device: act.device,
      data: { agent: act.agent },
    });
    return done;
  }
}
