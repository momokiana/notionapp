import { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import {
  grantTarget, type Device, type Agent, type AgentCapability, type ConvEvent, type Notice,
  type OriginalRequest, type RpcMethod, type RpcParams, type RpcResult,
} from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import type { AssistantHost } from "../src/assistant/assistant-ports.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

export const start = Date.parse("2026-04-01T00:00:00Z");
export const owner = { id: "admin", name: "fixture" };
export function text(value: string): LlmResult {
  return { content: [{ type: "text", text: value }], stopReason: "end_turn", model: "test" };
}
export function call(name: string, input: unknown): LlmResult {
  return { content: [{ type: "tool_use", name, input, id: name }], stopReason: "tool_use", model: "test" };
}
export const message = (say = "由模型决定提醒。", verdict = "review") => text(JSON.stringify({ say, verdict }));

export function workspace(t: TestContext, script?: Llm, image?: AssistantHost["image"]) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: start });
  const store = new Store(":memory:");
  const agents = ["sample", "other"].map((id): Agent => ({
    key: "pc/runtime:" + id, deviceId: "pc", source: "runtime", harness: "codex", localId: id,
    title: "会话" + id, sessionKey: id, cwd: "/work/" + id, status: "working", updatedAt: start,
    isShell: false, originalWindow: true, canSend: true, turn: 1,
  }));
  const a = agents[0]!;
  const b = agents[1]!;
  const pages = new Map(agents.map((agent) => [agent.key, [{
    id: agent.localId + "-reply", session: agent.localId, kind: "assistant_message",
    ts: start, turnId: "first", text: agent.localId + " 的原话",
  }] as ConvEvent[]]));
  const devices: Device[] = [];
  const notices: Notice[] = [];
  const history: LlmRequest[] = [];
  const audits: LlmRequest[] = [];
  const reads: string[] = [];
  const submissions: OriginalRequest[] = [];
  const receipts: OriginalRequest[] = [];
  const other: string[] = [];
  const hooks = {
    script,
    review: async (_req: LlmRequest) => call("audit_reply", {kind:"conversation",speech:"由模型决定提醒。"}),
    onRead: async (_page: RpcResult<"session.events">) => {},
    receipt: async (req: OriginalRequest, _lookup: boolean): Promise<RpcResult<"runtimeSessions.submit">> =>
      ({ status: "accepted", requestId: req.requestId, turnId: "ours" }),
  };
  let now = start;
  const build = () => {
    const assistant = new Assistant({
      store, now: () => now, reminderTickMs: 1000, supervisionTickMs: 1000, doneDelayMs: 50,
      blockedDelayMs: 50, batchSize: 2, noticeGapMs: 0, wakeTimeoutMs: 500, blockedWakeTimeoutMs: 500,
      llm: hooks.script && (async (request) => {
        if (request.tools[0]?.name === "audit_reply") {
          audits.push(request);
          return hooks.review(request);
        }
        history.push(request);
        return hooks.script!(request);
      }),
      host: {
        image,
        agents: () => agents, devices: () => devices, log() {}, toViewers() {},
        async call<M extends RpcMethod>(_device: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
          if (method === "session.events") {
            const key = (params as RpcParams<"session.events">).agent;
            reads.push(key);
            const agent = agents.find((x) => x.key === key)!;
            const page = { sessionKey: agent.sessionKey!, events: structuredClone(pages.get(key)!), more: false,
              observation: structuredClone(agent.observation) };
            await hooks.onRead(page);
            return page as RpcResult<M>;
          }
          if (method === "runtimeSessions.submit" || method === "runtimeSessions.receipt") {
            const lookup = method === "runtimeSessions.receipt";
            const req = params as OriginalRequest;
            (lookup ? receipts : submissions).push({ ...req });
            return await hooks.receipt(req, lookup) as RpcResult<M>;
          }
          other.push(method);
          throw new Error("Unexpected fixture RPC");
        },
      },
    });
    assistant.onNotice((n) => notices.push(n));
    return assistant;
  };
  let assistant = build();
  t.after(() => { assistant.close(); store.close(); });
  return {
    store, devices, agents, a, b, pages, submissions, receipts, reads, notices, other, history, audits, hooks,
    get assistant() { return assistant; },
    get now() { return now; },
    restart() { assistant.close(); assistant = build(); },
    async advance(ms: number) { now += ms; t.mock.timers.tick(ms); await flush(); },
    publish(update: Partial<Agent> = {}) {
      Object.assign(a, update);
      assistant.onAgents("pc", agents);
    },
    async bind(agent = a, project = "浮岛") {
      const old = assistant.state().projects?.find((s) => s.agent === agent.key);
      await assistant.manage({
        op: "bind", agent: agent.key, session: agent.sessionKey!, previous: old?.updatedAt,
        role: agent.localId, project, goal: "核对原话",
      });
    },
    grant(agent = a, capabilities: AgentCapability[] = ["read", "background", "notify", "follow"], expiresAt: number | null = null) {
      const link = assistant.state().projects?.find((s) => s.agent === agent.key);
      const previous = store.getAgentGrant(agent.key, agent.sessionKey!)?.version ?? null;
      return assistant.permissions.change(owner.id, {
        op: "grant", target: grantTarget(agent, link), capabilities, previous, expiresAt, confirmed: true,
      });
    },
    revoke(agent = a) {
      assistant.permissions.change(owner.id, {
        op: "revoke", agent: agent.key, session: agent.sessionKey!, confirmed: true,
        previous: store.getAgentGrant(agent.key, agent.sessionKey!)!.version,
      });
    },
    async follow(dueAt?: number) {
      await assistant.manage({
        op: "create", kind: "follow", text: "跟进此轮", agent: a.key, session: a.sessionKey, dueAt,
      });
      return assistant.state().affairs!.find((e) => e.agent === a.key)!;
    },
    reply(body = "还在进行") {
      pages.get(a.key)!.push({
        id: "next", session: a.sessionKey!, kind: "assistant_message", ts: now, turnId: "first", text: body,
      });
    },
  };
}
