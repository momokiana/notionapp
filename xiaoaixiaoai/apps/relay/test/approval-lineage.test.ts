import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { RpcResult } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { ACTION_TTL_MS } from "../src/assistant/assistant-format.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { commit, finish, fixture, grant, plan, draftResponse, start, tool, viewer } from "./commitment-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const recipient = "档案";
const old = "请保留编号为晨雾的那页目录。";
const revised = "请为夜雨的录音留两份副本。";
const edit = "按原稿改成请她为夜雨的录音留两份副本。";
const question = "旧的那条确认现在还能用吗？哪句还等我点？";
const rejected = /旧版草稿的确认已失效，这次点击未发送消息/;
const rejectionAt = (at: number) => ({ at, reason: "superseded", submitted: false });
const read = (target: string) => tool("read_execution", { target, subject: recipient, via: "context" });
const restore = (target: string, expired: boolean) => expired ? tool("renew_draft", { target }) :
  tool("pause_draft", { target, op: "resume" });

function result(request: LlmRequest) {
  const content = request.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && !content[0].is_error);
  return JSON.parse(content[0].content);
}

const select = (request: LlmRequest) => tool("finish_turn", { materials: [{ id: result(request).material.id, topic: "旧的那条确认", via: "context" }] });

async function prepare(f: Fixture, state: "pending" | "paused" | "expired") {
  const instruction = "请给档案拟个条子，要求保留原目录";
  f.enqueue(plan({ work: { ref: recipient, instruction } }), commit(), draftResponse(old), finish());
  await f.send(instruction);
  assert.equal(f.draft()!.text, old);
  if (state !== "pending") await f.control("先搁着。", "pause");
  if (state === "expired") {
    f.advance(ACTION_TTL_MS + 1);
    await f.assistant.decide(f.draft()!.id, "confirm", viewer.id);
  }
  const item = f.assistant.state(viewer.id).items.find(it => it.action)!;
  assert.equal(item.action?.state, state === "paused" ? "cancelled" : state);
  return item;
}

for (const state of ["pending", "paused", "expired"] as const) {
  test("the next question can verify exactly which approval survived a rewrite · " + state, async t => {
    const f = fixture(t);
    const before = await prepare(f, state);
    const target = before.action!.id;
    if (state === "expired") f.enqueue(tool("read_execution", { target }));
    f.enqueue(plan({ revision: { target, instruction: edit } }), commit(), draftResponse(revised), finish());
    const answer = await f.send(edit);
    assert.match(answer.text, /旧确认失效/);
    const next = f.draft()!;
    assert.notEqual(next.id, target);
    assert.notEqual(next.delivery?.requestId, before.action!.delivery?.requestId);
    await assert.rejects(f.assistant.decide(target, "confirm", viewer.id));
    const offset = f.requests.length;
    f.enqueue(read(next.id), tool("search_execution", { query: recipient }), () => select(f.requests[offset + 1]!));
    const report = await f.send(question);
    const fact = result(f.requests[offset + 1]!);
    assert.equal(fact.card, before.id);
    assert.equal(fact.target, next.id);
    assert.equal(fact.state, "pending");
    assert.equal(fact.body, revised);
    assert.equal(fact.priorApprovals, "invalidated");
    if (state === "pending") {
      assert.deepEqual(fact.rejectedApproval, rejectionAt(start));
      assert.match(report.text, /你点过这张卡的旧确认.*被拒绝.*那次点击未发送/);
    } else {
      // prepare paused the original first. This id controlled the hold,
      // even if that hold later expired. It could never approve a send.
      assert.equal(fact.rejectedApproval, undefined);
    }
    const candidates = result(f.requests[offset + 2]!).candidates;
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].priorApprovals, fact.priorApprovals);
    assert.ok(!JSON.stringify([fact, candidates, f.store.getSetting("assistantCardOrigins")]).includes(old));
    assert.match(report.text, /夜雨.*同一张卡的旧确认已失效.*这版草稿等待你确认，尚未发送/);
    assert.doesNotMatch(report.text, /晨雾|不能确定|未核实/);
    assert.equal(f.sends.length, 0);
    await f.assistant.decide(next.id, "confirm", viewer.id);
    assert.deepEqual(f.sends.map(s => [s.input, s.requestId]), [[revised, next.delivery?.requestId]]);
  });
}

test("only an actual rejected confirmation is reported, independently of a later successful submission", async t => {
  const f = fixture(t);
  const first = await prepare(f, "pending");
  const middle = f.assistant.editDraft(first.action!.id, "再留一份。").action!;
  const current = f.assistant.editDraft(middle.id, revised).action!;
  const check = async () => {
    f.enqueue(tool("read_execution", { target: current.id, subject: recipient }), finish());
    const answer = await f.send("档案那张卡我有点过旧确认吗？");
    return { text: answer.text, fact: result(f.requests.at(-1)!) };
  };
  await assert.rejects(f.assistant.decide("invented", "confirm", viewer.id), /没有这个操作/);
  await assert.rejects(f.assistant.decide(middle.id, "cancel", viewer.id), /没有这个操作/);
  assert.throws(() => f.assistant.editDraft(middle.id, old), /没有这个操作/);
  const untouched = await check();
  assert.equal(untouched.fact.rejectedApproval, undefined);
  assert.doesNotMatch(untouched.text, /你点过|被拒绝/);
  const reads = f.reads.length;
  await assert.rejects(f.assistant.decide(first.action!.id, "confirm", viewer.id), rejected);
  f.advance(2000);
  await assert.rejects(f.assistant.decide(middle.id, "confirm", viewer.id), rejected);
  assert.equal(f.reads.length, reads);
  assert.equal(f.sends.length, 0);
  assert.deepEqual(f.draft(), current);
  const evidence = JSON.stringify(f.store.getSetting("assistantCardOrigins"));
  for (const data of [old, middle.id, middle.text!, middle.delivery!.requestId]) assert.ok(!evidence.includes(data));
  const pending = await check();
  assert.deepEqual(pending.fact.rejectedApproval, rejectionAt(start + 2000));
  assert.match(pending.text, /这版草稿等待你确认.*你点过这张卡的旧确认.*那次点击未发送/);
  await f.assistant.decide(current.id, "confirm", viewer.id);
  const sent = await check();
  assert.deepEqual(sent.fact.rejectedApproval, pending.fact.rejectedApproval);
  assert.equal(sent.fact.state, "accepted");
  assert.match(sent.text, /原会话已接收.*你点过这张卡的旧确认.*那次点击未发送/);
  f.advance(1000);
  await assert.rejects(f.assistant.decide(first.action!.id, "confirm", viewer.id), rejected);
  assert.deepEqual((await check()).fact.rejectedApproval, rejectionAt(start + 3000));
  assert.deepEqual(f.sends.map(s => [s.input, s.requestId]), [[revised, current.delivery!.requestId]]);
});

for (const loss of ["grant", "session", "directory", "actor"] as const) {
  test("a retired confirmation is indistinguishable from an unknown id after a change of " + loss, async t => {
    const f = fixture(t);
    const oldId = (await prepare(f, "pending")).action!.id;
    const target = f.assistant.editDraft(oldId, revised).action!.id;
    await assert.rejects(f.assistant.decide(oldId, "confirm", viewer.id), rejected);
    f.advance(1000);
    if (loss === "grant") { f.revoke(); grant(f.assistant, f.agent); }
    if (loss === "session") f.agent.sessionKey = "another";
    if (loss === "directory") f.agent.cwd = "/other";
    const actor = loss === "actor" ? f.store.createDevice({ kind: "viewer", name: "second" }).device : viewer;
    const before = f.store.getSetting("assistantCardOrigins");
    const offset = f.requests.length;
    for (const id of [oldId, "invented"])
      await assert.rejects(f.assistant.decide(id, "confirm", actor.id), /^Error: 没有这个操作$/);
    assert.deepEqual(f.store.getSetting("assistantCardOrigins"), before);
    f.enqueue(tool("read_execution", { target, subject: recipient }), finish());
    const answer = await f.send("我点了档案的旧确认吗？", actor);
    assert.doesNotMatch(JSON.stringify(f.requests.slice(offset).map(r => r.messages)), /rejectedApproval|晨雾|夜雨/);
    assert.doesNotMatch(answer.text, /你点过|被拒绝|夜雨|晨雾/);
    assert.deepEqual(f.sends, []);
  });
}

test("editing during the original-window check invalidates the in-flight confirmation without replay", async t => {
  const f = fixture(t);
  const oldId = (await prepare(f, "pending")).action!.id;
  f.onRead(() => { f.assistant.editDraft(oldId, revised); });
  await assert.rejects(f.assistant.decide(oldId, "confirm", viewer.id), rejected);
  f.enqueue(tool("read_execution", { target: f.draft()!.id, subject: recipient }), finish());
  assert.match((await f.send("刚才给档案点的那次确认呢？")).text, /你点过这张卡的旧确认.*被拒绝/);
  assert.deepEqual(result(f.requests.at(-1)!).rejectedApproval, rejectionAt(start));
  assert.deepEqual(f.sends, []);
});

test("rolling back a provisional renewal retains a stale tap on an earlier published approval only", async t => {
  const f = fixture(t);
  const oldId = (await prepare(f, "pending")).action!.id;
  const current = f.assistant.editDraft(oldId, revised).action!;
  f.advance(ACTION_TTL_MS + 1);
  assert.equal((await f.assistant.decide(current.id, "confirm", viewer.id)).action!.state, "expired");
  let temporary = "";
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  f.enqueue(restore(current.id, true), async req => {
    temporary = result(req).records.deliveries[0].target;
    await blocked;
    return finish();
  });
  const request = f.assistant.say("档案那份再给我确认一下。", viewer);
  await flush();
  try {
    assert.ok(temporary && temporary !== current.id);
    await assert.rejects(f.assistant.decide(oldId, "confirm", viewer.id), rejected);
    f.assistant.interrupt(viewer.id, request.id);
  } finally { release(); }
  await flush();
  assert.equal(f.draft()?.id, current.id);
  assert.equal(f.draft()?.state, "expired");
  await assert.rejects(f.assistant.decide(temporary, "confirm", viewer.id), /没有这个操作/);
  f.enqueue(tool("read_execution", { target: current.id, subject: recipient }), finish());
  const answer = await f.send("档案那张，我是不是点了旧版？");
  assert.deepEqual(result(f.requests.at(-1)!).rejectedApproval, rejectionAt(start + ACTION_TTL_MS + 1));
  assert.match(answer.text, /草稿还在.*你点过这张卡的旧确认.*那次点击未发送/);
  assert.deepEqual(f.sends, []);
});

test("a new card for the same recipient has no inherited approval and a re-grant restores neither card", async t => {
  const f = fixture(t);
  const first = await prepare(f, "pending");
  const edited = f.assistant.editDraft(first.action!.id, revised);
  await assert.rejects(f.assistant.decide(first.action!.id, "confirm", viewer.id), rejected);
  await f.assistant.decide(edited.action!.id, "cancel", viewer.id);
  const body = "请留一份新素材。";
  await f.schedule(body, { work: { ref: recipient, message: body } });
  const current = f.draft()!;
  f.enqueue(read(current.id), select);
  const answer = await f.send(question);
  const detail = result(f.requests.at(-1)!);
  assert.notEqual(detail.card, first.id);
  assert.equal(detail.priorApprovals, undefined);
  assert.equal(detail.rejectedApproval, undefined);
  assert.match(answer.text, /新素材.*等待你确认/);
  assert.doesNotMatch(answer.text, /旧确认|已失效|夜雨|晨雾/);
  f.enqueue(restore(edited.action!.id, true), restore("invented", true), finish());
  await f.send("重新确认");
  assert.equal(f.draft()!.id, current.id);
  f.revoke();
  grant(f.assistant, f.agent);
  const offset = f.requests.length;
  f.enqueue(read(edited.action!.id), read(current.id), finish());
  const missing = await f.send(question);
  assert.doesNotMatch(missing.text, /旧确认|等待你确认|夜雨|晨雾|新素材/);
  assert.doesNotMatch(JSON.stringify(f.requests.slice(offset).map(r => r.messages)), /priorApprovals|夜雨|晨雾|新素材/);
  assert.deepEqual(f.sends, []);
});

for (const expired of [true, false]) for (const rewrite of [true, false]) {
  const mode = expired ? "renew" : "resume";
  test("discard wins during " + mode + (rewrite ? " and rewrite" : " before publication"), async t => {
    const f = fixture(t);
    const before = await prepare(f, expired ? "expired" : "paused");
    const target = before.action!.id;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    let temporary = "";
    f.enqueue(restore(target, expired), async request => {
      temporary = result(request).records.deliveries[0].target;
      if (rewrite) return plan({ revision: { target: temporary, instruction: edit } });
      await blocked;
      return finish();
    });
    if (rewrite) f.enqueue(commit(), async () => { await blocked; return draftResponse(revised); }, finish());
    f.assistant.say(rewrite ? edit : "把刚才那份重新拿给我确认。", viewer);
    await flush();
    try {
      assert.ok(temporary && temporary !== target);
      const snapshot = f.assistant.state(viewer.id);
      const visible = snapshot.items.find(it => it.id === before.id)!;
      assert.equal(visible.action!.id, target);
      assert.equal(visible.action!.state, before.action!.state);
      assert.deepEqual(visible.action!.delivery, before.action!.delivery);
      assert.deepEqual(snapshot.discardableDrafts, expired ? [target] : []);
      const other = f.store.createDevice({ name: "second", kind: "viewer" }).device;
      assert.deepEqual(f.assistant.state(other.id).discardableDrafts, []);
      await assert.rejects(f.assistant.decide(target, "cancel", other.id));
      await assert.rejects(f.assistant.decide(target, "confirm", viewer.id));
      await assert.rejects(f.assistant.decide(temporary, "confirm", viewer.id), /正在核对/);
      const cancelled = await f.assistant.decide(target, "cancel", viewer.id);
      assert.equal(cancelled.id, before.id);
      assert.equal(cancelled.action!.id, target);
      assert.deepEqual(cancelled.action!.delivery, before.action!.delivery);
      assert.equal(cancelled.action!.state, "cancelled");
      assert.equal(cancelled.action!.held, undefined);
    } finally { release(); }
    await flush();
    assert.equal(f.draft()!.state, "cancelled");
    assert.equal(f.draft()!.id, target);
    assert.doesNotMatch(f.assistant.state().items.at(-1)!.text, /已恢复|已更新正文|请查看新版本/);
    const reads = f.reads.length;
    f.enqueue(restore(target, expired), restore(temporary, expired), finish());
    await f.send("继续");
    assert.equal(f.reads.length, reads);
    assert.equal(f.draft()!.state, "cancelled");
    assert.deepEqual(f.sends, []);
  });
}

for (const expired of [true, false]) for (const cutoff of ["interrupt", "expiry"]) {
  test("the visible cancel button survives " + cutoff + " during " + (expired ? "renew" : "resume"), async t => {
    const f = fixture(t);
    const before = await prepare(f, expired ? "expired" : "paused");
    const target = before.action!.id;
    let release!: () => void;
    const blocked = new Promise<void>(resolve => { release = resolve; });
    f.enqueue(restore(target, expired), async () => { await blocked; return finish(); });
    const question = f.assistant.say("重新给我确认一下。", viewer);
    await flush();
    assert.equal(f.pending(), 0);
    if (cutoff === "interrupt") f.assistant.interrupt(viewer.id, question.id);
    else f.advance(ACTION_TTL_MS + 1);
    release();
    await flush();
    assert.equal(f.draft()?.id, target);
    assert.deepEqual(f.draft()?.delivery, before.action!.delivery);
    assert.deepEqual(f.assistant.state(viewer.id).discardableDrafts, expired || cutoff === "expiry" ? [target] : []);
    f.enqueue(tool("read_execution", { target, subject: recipient }), finish());
    await f.send("档案的草稿呢？");
    assert.equal(result(f.requests.at(-1)!).priorApprovals, undefined);
    const cancelled = await f.assistant.decide(target, "cancel", viewer.id);
    assert.equal(cancelled.action?.state, "cancelled");
    assert.equal(cancelled.action?.held, undefined);
    assert.deepEqual(f.sends, []);
  });
}

test("a restart retains evidence of replacement but never a usable confirmation", async t => {
  const f = fixture(t);
  const before = await prepare(f, "pending");
  const edit = f.assistant.editDraft(before.action!.id, revised);
  await assert.rejects(f.assistant.decide(before.action!.id, "confirm", viewer.id), rejected);
  f.assistant.close();
  const requests: LlmRequest[] = [];
  const steps: (LlmResult | typeof select)[] = [];
  const calls: string[] = [];
  const restarted = new Assistant({
    store: f.store, now: () => start + 86400000, reminderTickMs: 60000,
    llm: async request => {
      requests.push(request);
      const step = steps.shift()!;
      return typeof step === "function" ? step(request) : step;
    },
    host: {
      devices: () => [], agents: () => f.agents, log() {}, toViewers() {},
      async call(_, method) {
        calls.push(method);
        return { sessionKey: "session", more: false, events: structuredClone(f.events) } as RpcResult<typeof method>;
      },
    },
  });
  try {
    const target = edit.action!.id;
    assert.deepEqual(restarted.state(viewer.id).discardableDrafts, [target]);
    assert.equal((await restarted.decide(target, "confirm", viewer.id)).action!.state, "expired");
    steps.push(tool("read_execution", { target, subject: recipient }), finish());
    restarted.say("档案那份还在吗？", viewer);
    await flush();
    assert.equal(result(requests.at(-1)!).priorApprovals, "invalidated");
    assert.deepEqual(result(requests.at(-1)!).rejectedApproval, rejectionAt(start));
    await assert.rejects(restarted.decide(before.action!.id, "confirm", viewer.id), rejected);
    assert.deepEqual(calls, []);
    steps.push(restore(target, true), finish());
    restarted.say("把那份重新给我确认。", viewer);
    await flush();
    const renewed = restarted.state(viewer.id).items.find(i => i.id === before.id)!.action!;
    assert.equal(renewed.state, "pending");
    steps.push(read(renewed.id), select);
    restarted.say(question, viewer, "voice");
    await flush();
    assert.match(restarted.state().items.at(-1)!.text, /夜雨.*旧确认已失效.*等待你确认/);
    assert.deepEqual(result(requests.at(-1)!).rejectedApproval, rejectionAt(start + 86400000));
    assert.match(restarted.state().items.at(-1)!.text, /你点过这张卡的旧确认.*那次点击未发送/);
    assert.deepEqual(calls, ["session.events"]);
  } finally { restarted.close(); }
});
