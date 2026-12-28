import { grant,admin,call,say } from "./owner-fixture.ts";
import type { Llm } from "../src/assistant/llm.ts";
const scripted: Llm = async req => {
  if (req.tools[0]?.name === "audit_reply") return call("audit_reply",{kind:"conversation",speech:"登录页修复情况"});
  if (req.system.includes("按本次事件指定")) return say(JSON.stringify({verdict:"working",say:"登录页修复情况"}));
  return req.messages.length===1 ? call("plan_commitments",{work:{
    ref:"重构",message:"存档的问题修好了吗？",report:{at:"2026-04-01T17:00",when:"noResult"}
  }}) : call(req.messages.length===3 ? "commit_plan" : "finish_turn");
};
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { Agent, ConvEvent, Delivery, Notice, OriginalRequest, RpcMethod, RpcParams, RpcResult } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";

const start = Date.parse("2026-04-01T16:59:00+08:00");
const due = start + 60_000;
const session = "original";
const agent: Agent = {
  key: "device/runtime:one", deviceId: "device", localId: "one", sessionKey: session,
  source: "runtime", harness: "codex", title: "重构", cwd: "/work/example", isShell: false,
  status: "idle", updatedAt: start, canSend: true, originalWindow: true,
};

for (const initial of ["queued", "unknown"] as const) {
  test(`${initial} delivery keeps its deadline across ${initial === "queued" ? "chat clear and " : ""}restart`, async (t) => {
    t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
    const store = new Store(":memory:");
    const notices: Notice[] = [];
    const writes: OriginalRequest[] = [];
    const lookups: OriginalRequest[] = [];
    const events: ConvEvent[] = [
      { id: "before", turnId: "previous", session, ts: start - 1000, kind: "assistant_message", text: "之前的答复" },
    ];
    let now = start;
    let accepted = false;
    const build = () => {
      const assistant = new Assistant({
        store, llm:scripted, now: () => now, reminderTickMs: 15_000,
        host: {
          agents: () => [agent],
          devices: () => [],
          log() {},
          toViewers() {},
          async call<M extends RpcMethod>(_device: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
            if (method === "session.events") return { sessionKey: session, events, more: false } as RpcResult<M>;
            const request = params as OriginalRequest;
            if (method === "runtimeSessions.submit") {
              writes.push({ ...request });
              if (initial === "unknown") throw new Error("lost acknowledgement");
              return { requestId: request.requestId, status: "queued" } as RpcResult<M>;
            }
            assert.equal(method, "runtimeSessions.receipt");
            lookups.push({ ...request });
            return {
              requestId: request.requestId,
              ...(accepted ? { status: "accepted", turnId: "current" } : { status: "unknown" }),
            } as RpcResult<M>;
          },
        },
      });
      assistant.onNotice((notice) => notices.push(notice));
      return assistant;
    };
    let assistant = build();
    grant(assistant,agent,["read","background","follow","notify"]);
    const restart = () => {
      assistant.close();
      assistant = build();
    };
    t.after(() => {
      assistant.close();
      store.close();
    });
    const advance = async (ms: number) => {
      now += ms;
      t.mock.timers.tick(ms);
      await flush();
    };

    assistant.say("帮我问问重构那边，存档的问题修好了吗？下午五点前没结果也告诉我。",admin);
    await flush();
    const action = assistant.state().items.find((i) => i.action?.kind === "send")?.action;
    assert.ok(action);
    assert.equal(action.dueAt, due);
    assert.equal((await assistant.decide(action.id, "confirm", "admin")).action?.state, initial);
    assert.equal(writes.length, 1);
    assert.equal(writes[0]!.input, "存档的问题修好了吗？");
    assert.equal(writes[0]!.after, "before");
    if (initial === "queued") assistant.clear();
    restart();
    await advance(45_000);
    assert.equal(notices.length, 0);
    await advance(15_000);
    assert.equal(notices.length, 1);
    const reminder = notices[0]!;
    assert.equal(reminder.kind, "reminder");
    assert.equal(reminder.agent, agent.key);
    assert.equal(reminder.agentSessionKey, session);
    assert.equal(reminder.eventId, undefined);
    assert.match(reminder.body, /排队|待核对|未确认|尚未|无法确认|无法核对|还没/);
    assert.doesNotMatch(reminder.body, /之前的答复|已收到回复|已送达|已经发出/);

    restart();
    await advance(60_000);
    assert.equal(notices.length, 1);
    assert.ok(lookups.length > 0);
    accepted = true;
    events.push(
      { id: "input", turnId: "current", session, ts: now, kind: "user_message", text: writes[0]!.input },
      { id: "answer", turnId: "current", session, ts: now + 1, kind: "assistant_message", text: "存档已修复。" },
    );
    await advance(60_000);
    await advance(60_000);
    const follows = assistant.state().affairs?.filter((f) => f.kind === "follow") ?? [];
    assert.equal(follows.length, 1);
    assert.equal(follows[0]!.turnId, "current");
    assert.equal(follows[0]!.observed, "answer");
    assert.equal(follows[0]!.state, "replied");
    assert.equal(notices.filter((n) => n.kind === "reminder").length, 1);
    assert.equal(writes.length, 1);
    for (const lookup of lookups) assert.deepEqual(lookup, writes[0]);
  });
}

function queuedFixture(t: TestContext, receipt?: (requestId: string) => Promise<Delivery>) {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout"] });
  const store = new Store(":memory:");
  const notices: Notice[] = [];
  const events: ConvEvent[] = [
    { id: "before", turnId: "previous", session, ts: start - 1000, kind: "assistant_message", text: "之前的答复" },
  ];
  let now = start;
  let writes = 0;
  let reads = 0;
  let accepted = false;
  const build = () => new Assistant({
    store, llm:scripted, now: () => now, reminderTickMs: 15_000,
    host: {
      agents: () => [agent],
      devices: () => [],
      log() {},
      toViewers() {},
      async call<M extends RpcMethod>(_device: string, method: M, params: RpcParams<M>): Promise<RpcResult<M>> {
        if (method === "session.events") {
          reads++;
          return { sessionKey: session, events: [...events], more: false } as RpcResult<M>;
        }
        const { requestId } = params as OriginalRequest;
        if (method === "runtimeSessions.submit") {
          writes++;
          return { requestId, status: "queued" } as RpcResult<M>;
        }
        assert.equal(method, "runtimeSessions.receipt");
        if (receipt) return (await receipt(requestId)) as RpcResult<M>;
        if (!accepted) return { requestId, status: "unknown" } as RpcResult<M>;
        return { requestId, status: "accepted", turnId: "late" } as RpcResult<M>;
      },
    },
  });
  let assistant = build();
    grant(assistant,agent,["read","background","follow","notify"]);
  assistant.onNotice((notice) => notices.push(notice));
  t.after(() => { assistant.close(); store.close(); });
  return {
    get assistant() { return assistant; },
    get reads() { return reads; },
    get writes() { return writes; },
    events, notices,
    accept() { accepted = true; },
    restart() {
      assistant.close();
      assistant = build();
      assistant.onNotice((notice) => notices.push(notice));
    },
    async advance(ms: number) {
      now += ms;
      t.mock.timers.tick(ms);
      await flush();
    },
    async queue() {
      assistant.say("帮我问问重构那边，存档的问题修好了吗？下午五点前没结果也告诉我。",admin);
      await flush();
      const action = assistant.state().items.find((i) => i.action?.kind === "send")?.action;
      assert.ok(action);
      assert.equal((await assistant.decide(action.id, "confirm", "admin")).action?.state, "queued");
      const follow = assistant.state().affairs?.find((f) => f.actionId === action.id);
      assert.ok(follow);
      return follow;
    },
  };
}

test("pruning closed affairs must not revive a cancelled queued follow on restart or late receipt", async (t) => {
  const fixture = queuedFixture(t);
  const { assistant } = fixture;
  const follow = await fixture.queue();
  await assistant.manage({ op: "cancel", id: follow.id });
  const readsAtCancel = fixture.reads;
  // The chat can retain the original card longer than the 100 closed affairs.
  for (let i = 0; i < 100; i++) {
    await assistant.manage({ op: "create", kind: "todo", text: "日常待办" });
    const todo = assistant.state().affairs?.find((f) => f.kind === "todo" && f.state === "waiting");
    assert.ok(todo);
    await assistant.manage({ op: "done", id: todo.id });
  }
  fixture.restart();
  const resumed = () => fixture.assistant.state().affairs?.filter((f) => f.actionId === follow.actionId && f.state !== "cancelled");
  assert.deepEqual(resumed(), []);
  fixture.accept();
  await fixture.advance(60_000);
  assert.deepEqual(resumed(), []);
  assert.equal(fixture.reads, readsAtCancel);
  assert.equal(fixture.writes, 1);
  assert.deepEqual(fixture.notices, []);
});

test("a pending receipt deadline does not consume a different quiet reply in the same session", async (t) => {
  const fixture = queuedFixture(t);
  const { assistant, events, notices } = fixture;
  await assistant.manage({ op: "quiet", until: start + 120_000 });
  await assistant.manage({ op: "create", kind: "follow", agent: agent.key, session, text: "登录页修复情况" });
  events.push({
    id: "quiet-previous", turnId: "previous", session, ts: start + 1200, kind: "assistant_message", text: "登录页已修复。",
  });
  await fixture.advance(15_000);
  assert.equal(assistant.state().affairs?.[0]?.observed, "quiet-previous");
  assert.equal(notices.length, 0);
  const pending = await fixture.queue();
  await fixture.advance(45_000);
  assert.equal(notices.length, 1);
  assert.equal(notices[0]?.affairId, pending.id);
  assert.equal(notices[0]?.eventId, undefined);
  fixture.restart();
  await fixture.assistant.manage({ op: "quiet", until: 0 });
  await flush();
  const digests = fixture.assistant.state().items.filter((i) => i.notice?.service === "digest");
  assert.deepEqual(digests.map((i) => i.sources?.[0]?.event), ["quiet-previous"]);
  assert.equal(notices.filter((n) => n.kind === "reminder").length, 1);
  assert.equal(fixture.writes, 1);
});

test("a negative receipt arriving during pause must not silently erase the request after chat clear", async (t) => {
  let release!: () => void;
  const pending = new Promise<void>((resolve) => { release = resolve; });
  let polls = 0;
  const fixture = queuedFixture(t, async (requestId) => {
    polls++;
    await pending;
    return { requestId, status: "rejected", reason: "电脑拒绝了原请求。" };
  });
  const follow = await fixture.queue();
  fixture.assistant.clear();
  await fixture.advance(400);
  assert.equal(polls, 1);
  await fixture.assistant.manage({ op: "pause", id: follow.id });
  release();
  await flush();
  fixture.restart();
  await fixture.advance(60_000);
  assert.equal(fixture.notices.length, 0);
  assert.equal(polls, 1);
  assert.equal(fixture.assistant.state().affairs?.find((f) => f.id === follow.id)?.state, "paused");
  await fixture.assistant.manage({ op: "resume", id: follow.id });
  await fixture.advance(30_000);
  assert.equal(fixture.notices.length, 1);
  assert.equal(fixture.notices[0]?.verdict, "failed");
  assert.equal(fixture.notices[0]?.affairId, follow.id);
  assert.equal(fixture.notices[0]?.body, "电脑拒绝了原请求。");
  assert.equal(fixture.notices[0]?.agentSessionKey, session);
  assert.equal(polls, 1);
  assert.equal(fixture.writes, 1);
});
