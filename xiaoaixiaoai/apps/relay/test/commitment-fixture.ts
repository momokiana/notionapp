import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import {
  grantTarget, type Agent, type AgentCapability, type ConvEvent, type OriginalRequest, type RpcResult,
} from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";

export const viewer = { id: "admin", name: "viewer" };
export const start = Date.parse("2026-01-05T09:00:00+08:00");
export const time = (hour: number) => "2026-01-05T" + String(hour).padStart(2, "0") + ":00";
export const stamp = (hour: number) => start + (hour - 9) * 3600000;

export function grant(a: Assistant, agent: Agent, capabilities: AgentCapability[] = ["read", "background", "follow", "notify"]) {
  const previous = a.permissions.list().find(g => g.target.agent === agent.key && g.target.session === agent.sessionKey);
  return a.permissions.change(viewer.id, {
    op: "grant", target: grantTarget(agent, a.state().projects?.find(link => link.agent === agent.key)),
    capabilities, previous: previous?.version ?? null, expiresAt: null, confirmed: true,
  });
}

let sequence = 0;
export const tool = (name: string, input: Record<string, unknown> = {}): LlmResult => ({
  model: "controlled",
  stopReason: "tool_use",
  content: [{ type: "tool_use", name, id: "call" + sequence++, input }],
});
export const response = (text: string): LlmResult => ({
  model: "controlled", stopReason: "end_turn", content: [{ type: "text", text }],
});
export const draftResponse = (draft: string) => tool("draft_reply", { draft });
export const isDraftWriter = (req: Pick<LlmRequest, "tools">) => req.tools.some(t => t.name === "draft_reply");
export const finish = () => tool("finish_turn");
export function suggestionRef(req: LlmRequest, source = 1) {
  for (const { content } of req.messages.toReversed()) {
    if (typeof content === "string") continue;
    for (const part of content) {
      if (part.type !== "tool_result" || part.is_error || !part.content.startsWith("{")) continue;
      let row;
      try { row = JSON.parse(part.content); } catch { continue; }
      if (row.source === source && row.suggestion?.id) return row.suggestion.id as string;
    }
  }
  throw new Error("missing proposal for project source " + source);
}
export const showSuggestion = (req: LlmRequest) => tool("finish_turn", { materials: [suggestionRef(req)] });
/** Explicit per-target choice made by a scripted model. Do not pick an
 * arbitrary material or compensate for a read the service did not offer. */
export function executionRef(request: LlmRequest, target: string): string {
  for (const { content } of request.messages.toReversed()) {
    if (typeof content === "string") continue;
    for (const block of content.toReversed()) {
      if (block.type !== "tool_result" || block.is_error || !block.content.startsWith("{")) continue;
      let row;
      try { row = JSON.parse(block.content); } catch { continue; }
      if (row.target === target && row.material) return row.material.id;
    }
  }
  throw new Error("missing execution candidate for " + target);
}
export const showExecution = (target: string, topic: string | { context: string }, unverified?: string[]) =>
  (request: LlmRequest) =>
    tool("finish_turn", { materials: [{ id: executionRef(request, target),
      ...(typeof topic === "string" ? { topic } : { topic: topic.context, via: "context" }) }], unverified });
export const commit = () => tool("commit_plan");
/** The paired voice-only test host has no authorized work sessions. */
export const emptyDirectory = "本轮会话目录里没有可读会话。";
export function directoryRead(req: LlmRequest) {
  const content = req.messages.at(-1)!.content;
  if (typeof content === "string") return tool("list_agents");
  const result = content.find(c => c.type === "tool_result");
  assert.ok(result && !result.is_error);
  const rows = JSON.parse(result.content.split("finish_turn.materials）")[1]!);
  assert.deepEqual(rows.map(({text}:{text:string}) => text), [emptyDirectory]);
  return tool("finish_turn", { materials: [rows[0].id] });
}
export const plan = (input: Record<string, unknown>) => tool("plan_commitments", input);

type Step = LlmResult | ((request: LlmRequest) => Promise<LlmResult> | LlmResult);

/** Explicit tool traces, not a language-understanding oracle. The real
 * Assistant, permission store and card state machine run against a fake host. */
export function fixture(t: TestContext, capabilities: AgentCapability[] = ["read", "background", "follow", "notify"]) {
  const store = new Store(":memory:");
  const agent: Agent = {
    key: "demo/runtime:s", deviceId: "demo", localId: "s", source: "runtime", harness: "codex",
    title: "档案", status: "done", sessionKey: "session", originalWindow: true, canSend: true,
    isShell: false, cwd: "/example", updatedAt: start,
  };
  const agents = [agent];
  const events: ConvEvent[] = [
    { session: "session", kind: "user_message", ts: start - 1000, id: "q", turnId: "prior", text: "核对草案" },
    { session: "session", kind: "assistant_message", ts: start, id: "r", turnId: "prior", text: "已核对两个版本。" },
  ];
  const sends: OriginalRequest[] = [], reads: string[] = [], requests: LlmRequest[] = [];
  const steps: Step[] = [];
  let now = start;
  let onRead: (() => void | Promise<void>) | undefined;
  const assistant = new Assistant({
    store, now: () => now, promptEpoch: 0, reminderTickMs: 60000,
    llm: async (request) => {
      requests.push(structuredClone({ ...request, signal: undefined }));
      const step = steps.shift();
      if (!step) throw new Error("unexpected model call");
      return typeof step === "function" ? step(request) : step;
    },
    host: {
      devices: () => [], agents: () => agents, log() {}, toViewers() {},
      async call(_, method, input) {
        if (method === "session.events") {
          reads.push((input as { agent: string }).agent);
          await onRead?.();
          return { sessionKey: "session", more: false, events: structuredClone(events) } as RpcResult<typeof method>;
        }
        assert.equal(method, "runtimeSessions.submit");
        const request = input as OriginalRequest;
        sends.push(request);
        return { requestId: request.requestId, status: "accepted", turnId: "sent" } as RpcResult<typeof method>;
      },
    },
  });
  if (capabilities.length) grant(assistant, agent, capabilities);
  t.after(() => {
    assistant.close();
    store.close();
  });
  const draft = () => assistant.state().items.findLast(i => i.action?.kind === "send")?.action;
  const enqueue = (...responses: Step[]) => steps.push(...responses);
  const send = async (text: string, actor = viewer) => {
    const question = assistant.say(text, actor);
    await setImmediate();
    const last = assistant.state().items.at(-1)!;
    assert.notEqual(last, question, "missing foreground result");
    assert.equal(last.role, "assistant");
    return last;
  };
  return {
    assistant, store, agent, agents, draft, enqueue, send, reads, sends, requests, events,
    schedule: async (text: string, input: Record<string, unknown>) => {
      enqueue(plan(input), commit(), finish());
      return send(text);
    },
    control: async (text: string, op: string, target = draft()?.id) => {
      enqueue(tool("pause_draft", { target, op }), finish());
      return send(text);
    },
    revoke() {
      assistant.permissions.change(viewer.id, {
        op: "revoke", agent: agent.key, session: agent.sessionKey!,
        previous: assistant.permissions.list()[0]!.version, confirmed: true,
      });
    },
    onRead(handler: () => void | Promise<void>) { onRead = handler; },
    advance(ms: number) { now += ms; },
    pending: () => steps.length,
  };
}
