import { grantTarget, type AgentCapability } from "@xiaoaixiaoai/protocol";
import assert from "node:assert/strict";
import type { TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Agent, RpcResult } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import type { Llm, LlmRequest, LlmResult } from "../src/assistant/llm.ts";

const time = Date.parse("2026-02-10T09:00:00+08:00");
const ask = "我今天有点累，你帮我看看游戏项目那边有没有什么需要我处理的，不重要的明天再说。";
const revision = "帮我问问重构那边，读档还会崩吗？下午五点没回就告诉我，晚上八点提醒我喂猫。只取消汇报。";
const event = "需要你决定保留几个旧存档？";
const before = "原话里还有三个灰度账号。";
const offScope = /海面材质|商店专用|书架暗格|看牙|小猫手术/;
const advice = "今天先歇歇，只要选一下保留数量就好。";
const call = (name: string, input: Record<string, unknown> = {}): LlmResult => ({
  model: "fixture",
  stopReason: "tool_use",
  content: [{ type: "tool_use", id: name, name, input }],
});
const say = (text: string): LlmResult => ({
  model: "fixture",
  stopReason: "end_turn",
  content: [{ type: "text", text }],
});

async function setup(
  t: TestContext,
  answer?: (request: LlmRequest, i: number) => LlmResult | Promise<LlmResult>,
  clock = () => time,
  turnTimeoutMs?: number,
) {
  const hooks = { onRead: (_session: string) => {} };
  const store = new Store(":memory:");
  const agents: Agent[] = ["重构", "配音", "商店专用"].map((title, index) => ({
    key: "pc/runtime:s" + index,
    source: "runtime",
    deviceId: "pc",
    localId: "s" + index,
    sessionKey: "s" + index,
    status: "idle",
    isShell: false,
    harness: "codex",
    originalWindow: true,
    title,
    updatedAt: time,
  }));
  const reads: string[] = [],
    writes: string[] = [],
    logs: string[] = [],
    requests: LlmRequest[] = [];
  const llm: Llm | undefined =
    answer &&
    (async (req) => {
      requests.push({ ...req, messages: structuredClone(req.messages) });
      return answer(req, requests.length);
    });
  const assistant = new Assistant({
    now: clock,
    turnTimeoutMs,
    store,
    promptEpoch: 0,
    llm,
    host: {
      agents: () => agents,
      devices: () => [],
      toViewers() {},
      log(line) {
        logs.push(line);
      },
      async call(_device, method, params) {
        if (method !== "session.events") {
          writes.push(method);
          throw Error("unavailable");
        }
        const a = agents.find((a) => a.key === (params as { agent: string }).agent)!;
        const session = a.sessionKey!;
        reads.push(session);
        hooks.onRead(session);
        const text = [event, "配音已归档，供周末复听。", "海面材质"][agents.indexOf(a)];
        return {
          sessionKey: session,
          more: false,
          events: [
            { id: "q" + session, session, kind: "user_message", ts: time - 2000, turnId: "turn", text: before },
            { id: "a" + session, session, kind: "assistant_message", ts: time - 1000, turnId: "turn", text },
          ],
        } as RpcResult<typeof method>;
      },
    },
  });
  t.after(() => {
    assistant.close();
    store.close();
  });
  for (const a of agents)
    await assistant.manage({
      op: "bind",
      agent: a.key,
      session: a.sessionKey!,
      project: a === agents[2] ? "商店" : "游戏",
      role: a.title!,
      goal: "校对",
    });
  assistant.memory.remember({ content: "书架暗格", category: "note", pinned: true });
  await assistant.manage({ op: "create", kind: "todo", text: "小猫手术后看牙" });
  return {
    a: assistant,
    hooks,
    store,
    agents,
    reads,
    writes,
    requests,
    logs,
    async text(input: string) {
      assistant.say(input, admin);
      await setImmediate();
      const answer = assistant.state().items.at(-1)!;
      assert.equal(answer.role, "assistant");
      return answer;
    },
  };
}

export { time, ask, revision, event, before, offScope, advice, call, say, setup };

export const admin = {id: "admin", name:"模拟本人"};
export function grant(a: Assistant, agent: Agent, capabilities: AgentCapability[] = ["read"],expiresAt: number|null = null) {
  const state = a.state();
  const previous = state.grants?.find(g => g.target.agent === agent.key && g.target.session === agent.sessionKey)?.version ?? null;
  return a.permissions.change(admin.id, {
    op: "grant", previous, confirmed:true, expiresAt, capabilities,
    target:grantTarget(agent,state.projects?.find(p => p.agent === agent.key && p.session === agent.sessionKey)),
  });
}
