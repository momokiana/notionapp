import { grant, admin, call } from "./owner-fixture.ts";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Agent, RpcResult } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";

function fixture(t: TestContext, tool: "read_agent" | "plan_commitments") {
  const store = new Store(":memory:");
  const now = Date.parse("2026-01-05T09:00:00+08:00");
  const agent: Agent = {
    key: "d/runtime:test",
    deviceId: "d",
    source: "runtime",
    harness: "codex",
    localId: "test",
    sessionKey: "one",
    title: "重构",
    cwd: "/fixture",
    isShell: false,
    status: "done",
    canSend: true,
    originalWindow: true,
    updatedAt: now,
  };
  const calls: string[] = [];
  let signalRead!: () => void, finishRead!: () => void;
  const reading = new Promise<void>((resolve) => {
    signalRead = resolve;
  });
  const pending = new Promise<void>((resolve) => {
    finishRead = resolve;
  });
  const text = "帮我给重构发一条消息，内容是测试";
  const expected = "session.events";
  const input = tool === "read_agent" ? {agent:agent.key} : {work:{ref:"重构",message:"测试"}};
  let turns = 0;
  const assistant = new Assistant({
    store,
    now: () => now,
    promptEpoch: 1,
    confirm: "never",
    llm: async () => ++turns === 1 ? call(tool,input) : call(tool==="plan_commitments" && turns===2 ? "commit_plan" : "finish_turn"),
    host: {
      devices: () => [
        { id: "d", name: "测试电脑", kind: "host", platform: "linux", online: true, lastSeenAt: now, createdAt: now },
      ],
      agents: () => [agent],
      log() {},
      toViewers() {},
      async call(_, method) {
        calls.push(method);
        if (method !== expected) throw new Error("Fixture forbids writes");
        signalRead();
        await pending;
        return { sessionKey: "one", events: [{id:"a",session:"one",kind:"assistant_message",text:"正常",ts:1}], more:false,canSend:true } as RpcResult<typeof method>;
      },
    },
  });
  grant(assistant,agent);
  t.after(() => {
    finishRead();
    assistant.close();
    store.close();
  });
  return {
    assistant,
    text,
    reading,
    finishRead,
    check() {
      assert.deepEqual(calls, [expected]);
      assert.deepEqual(
        assistant.state().items.flatMap((i) => (i.action ? [i.action.kind] : [])),
        [],
      );
    },
  };
}

for (const tool of ["read_agent", "plan_commitments"] as const) {
  test("revising a live transcript during the preflight read invalidates " + tool, { timeout: 4000 }, async (t) => {
    const f = fixture(t, tool);
    const call = { deviceId: "admin" };
    const context = [{ role: "user", content: f.text }];
    f.assistant.voiceLine("user", f.text, "live", call);
    const run = f.assistant.delegate("伪造描述", context, new AbortController().signal, call);
    await f.reading;
    f.assistant.voiceLine("user", "我还没决定要不要做。", "live", call);
    f.finishRead();
    assert.match((await run).say, /核对.*原话/);
    await setImmediate();
    f.check();
  });
  test(
    "voice cancellation during the preflight read prevents " + tool + " and any resulting card",
    { timeout: 4000 },
    async (t) => {
      const f = fixture(t, tool);
      const ac = new AbortController();
      const run = f.assistant.speakTurn(f.text, { signal: ac.signal, turnId: "voice", call:{deviceId:"admin"} });
      await f.reading;
      ac.abort();
      f.finishRead();
      const answer = await run.catch((e) => {
        if (e !== ac.signal.reason) throw e;
        return "";
      });
      assert.equal(answer, "");
      f.check();
    },
  );
  test(
    "clearing a text conversation during the preflight read prevents " + tool + " and any resulting card",
    { timeout: 4000 },
    async (t) => {
      const f = fixture(t, tool);
      f.assistant.say(f.text, admin);
      await f.reading;
      f.assistant.clear();
      f.finishRead();
      await setImmediate();
      f.check();
      assert.equal(f.assistant.state().items.length, 0);
    },
  );
}
