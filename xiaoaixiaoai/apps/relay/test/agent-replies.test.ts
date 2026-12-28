import assert from "node:assert/strict";
import { test } from "node:test";
import type { Agent, ConvEvent, RpcMethod, RpcParams, RpcResult } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { draftResponse, grant, viewer } from "./commitment-fixture.ts";
import { Store } from "../src/store.ts";

const asked: ConvEvent = { turnId:"turn", id: "q", session: "s", ts: 10, kind: "user_message", text: "先做哪一步？" };
const answer: ConvEvent = { turnId:"turn", id: "a", session: "s", ts: 12, kind: "assistant_message", text: "先构建，然后发布。" };

test("reply drafts are pinned, never auto-approved and rechecked before dispatch", async (t) => {
  const store = new Store(":memory:");
  const agent: Agent = { originalWindow: true, deviceId: "d", key: "d/hc:1", localId: "1", sessionKey: "s", title: "同名", source: "hc", harness: "codex", status: "done", isShell: false, updatedAt: 12 };
  const input = { itemId: "report", replyId: "a", instruction: "只构建，别发布" };
  store.putAssistantItem("report", 12, {
    id: "report", ts: 12, role: "notice", text: "一个汇报", agentSessionKey: "s",
    notice: { agent: agent.key, id: "n", kind: "done", title: "同名", ts: 12, body: "一个汇报" },
  });
  const sends: RpcParams<"runtimeSessions.submit">[] = [];
  let events = [asked, answer];
  let reads = 0;
  const assistant = new Assistant({
    store, now: () => 15, confirm: "never",
    host: {
      devices: () => [],
      agents: () => [{ ...agent, key: "d/hc:2", localId: "2", sessionKey: "other" }, agent],
      log() {}, toViewers() {},
      async call<M extends RpcMethod>(_device: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
        if (method === "session.events") {
          reads++;
          assert.deepEqual(params, { agent: agent.key, limit: 60 });
          return { sessionKey: "s", events, more: false } as RpcResult<M>;
        }
        assert.equal(method, "runtimeSessions.submit");
        sends.push(params as RpcParams<"runtimeSessions.submit">);
        return { status: "accepted", requestId: sends[0]!.requestId, turnId: "new" } as RpcResult<M>;
      },
    },
    llm: async ({ tools, messages }) => {
      assert.deepEqual(tools.map(t => t.name), ["draft_reply", "withhold_draft"]);
      assert.deepEqual(JSON.parse(String(messages[0]!.content)), { request: asked.text, reply: answer.text, instruction: input.instruction });
      return draftResponse("先完成构建，不要发布。");
    },
  });
  t.after(() => { assistant.close(); store.close(); });
  grant(assistant, agent);
  await assert.rejects(assistant.prepareReply({ ...input, itemId: "unrelated" }, viewer), /原会话/);
  agent.canSend = false;
  await assert.rejects(assistant.prepareReply(input, viewer), /仅可查看/);
  assert.equal(reads, 0);
  agent.canSend = true;
  const first = (await assistant.prepareReply(input, viewer)).action!;
  assert.equal(first.state, "pending");
  assert.equal(first.agent, agent.key);
  events = [...events, { ...asked, id: "new" }];
  assert.equal((await assistant.decide(first.id, "confirm", "admin")).action!.state, "expired");
  events = [asked, answer];
  const superseded = (await assistant.prepareReply(input, viewer)).action!;
  events = [asked, answer, { ...answer, id: "new-answer", text: "有新情况，先别构建。" }];
  assert.equal((await assistant.decide(superseded.id, "confirm", "admin")).action!.state, "expired");
  events = [asked, answer];
  const switched = (await assistant.prepareReply(input, viewer)).action!;
  agent.sessionKey = "new";
  assert.equal((await assistant.decide(switched.id, "confirm", "admin")).action!.state, "expired");
  agent.sessionKey = "s";
  const cancelled = (await assistant.prepareReply(input, viewer)).action!;
  await Promise.all([assistant.decide(cancelled.id, "confirm", "admin"), assistant.decide(cancelled.id, "cancel", "admin")]);
  assert.equal((await assistant.decide(cancelled.id, "confirm", "admin")).action!.state, "cancelled");
  const draft = (await assistant.prepareReply(input, viewer)).action!;
  assert.equal(sends.length, 0);
  await Promise.all([assistant.decide(draft.id, "confirm", "admin"), assistant.decide(draft.id, "confirm", "admin")]);
  assert.deepEqual(sends, [{ agent: agent.key, session: "s", after: "a", input: "先完成构建，不要发布。", requestId: draft.delivery!.requestId }]);
  assert.equal(assistant.watcherCount(agent.key), 1);
  await assert.rejects(assistant.prepareReply(input, viewer), /已经有回复/);
});
