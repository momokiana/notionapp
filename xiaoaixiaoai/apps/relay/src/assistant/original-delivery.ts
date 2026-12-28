import {
  isRuntimeId,
  canReplyToAgent,
  type Delivery,
  type OriginalRequest,
  type Agent,
  type AssistantAction,
} from "@xiaoaixiaoai/protocol";
import { sameOrigin } from "./affairs.ts";
import type { AssistantHost } from "./assistant-ports.ts";

export type DispatchTarget = Pick<
  AssistantAction,
  "agent" | "device" | "text" | "origin" | "after" | "replyToEventId" | "delivery"
>;

interface Ports {
  agentByKey: (key: string) => Agent | undefined;
  host: Pick<AssistantHost, "call">;
}

export class OriginalDelivery {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  async dispatch(act: DispatchTarget, session: string | undefined, lookup: boolean): Promise<Delivery> {
    const requestId = act.delivery?.requestId ?? "";
    const unknown: Delivery = { requestId, status: "unknown" };
    const a = act.agent && this.ports.agentByKey(act.agent);
    const after = act.replyToEventId ?? act.after;
    if (
      !a ||
      !requestId ||
      !act.text ||
      !a.sessionKey ||
      a.sessionKey !== session ||
      a.deviceId !== act.device ||
      !sameOrigin(act.origin, a) ||
      after === undefined ||
      !a.originalWindow ||
      (!lookup && !canReplyToAgent(a))
    ) {
      return lookup
        ? unknown
        : { requestId, status: "rejected", reason: "未送出。原窗口未核验或状态已变，请核对后复制原文。" };
    }
    const request: OriginalRequest = { agent: a.key, session: a.sessionKey, requestId, after, input: act.text };
    try {
      const r = await this.ports.host.call(
        a.deviceId,
        lookup ? "runtimeSessions.receipt" : "runtimeSessions.submit",
        request,
        20_000,
      );
      if (r?.requestId !== requestId) return unknown;
      if (r.status === "accepted" && isRuntimeId(r.turnId)) return { requestId, status: "accepted", turnId: r.turnId };
      if (!lookup && r.status === "queued") return { requestId, status: "queued" };
      // The RPC can attest to the status of this request. Its free-form
      // reason must not become card text or a spoken delivery notice.
      if (r.status === "rejected") return { requestId, status: "rejected", reason: "电脑拒绝了原请求。" };
    } catch (error) {
      if (!lookup && ["bad_request", "unsupported", "forbidden"].includes((error as { code?: string })?.code ?? "")) {
        return { requestId, status: "rejected", reason: "电脑拒绝了请求，请检查权限及版本。" };
      }
    }
    return unknown;
  }
}
