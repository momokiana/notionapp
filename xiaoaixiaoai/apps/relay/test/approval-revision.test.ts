import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { commit, finish, fixture, grant, plan, draftResponse, stamp, time, tool, viewer } from "./commitment-fixture.ts";

const old = "请直接存门房。";
const message = "这次寄到南门收发室。";
const instruction = "改成提醒她这次寄到南门，客气点";
const text = "清点工具";
const mixed = (target: string) => plan({ revision: { target, message },
  life: [{ op: "reminder", text, at: time(18), source: "new" }] });
const request = "档案的草稿改为「" + message + "」，原提醒改成" + text + "，晚上六点。";
const read = (target: string) => tool("read_execution", { target, subject: "档案" });

function result(request: LlmRequest) {
  const blocks = request.messages.at(-1)!.content;
  assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result");
  return blocks[0];
}

async function setup(t: TestContext) {
  const f = fixture(t);
  await f.schedule("捎给档案：" + old + "五点提醒我冲洗砚台", {
    work: { ref: f.agent.key, message: old },
    life: [{ op: "reminder", text: "冲洗砚台", at: time(17) }],
  });
  const card = f.assistant.state().items.find(i => i.action)!;
  const reminder = f.assistant.state().affairs![0]!;
  assert.equal(card.action!.state, "pending");
  return { ...f, card, target: card.action!.id, reminder };
}

async function blocked(f: Awaited<ReturnType<typeof setup>>) {
  const active = f.assistant.state().items.find(i => i.id === f.card.id)!.action!;
  assert.equal(active.text, old);
  assert.equal(active.state, "cancelled");
  assert.equal(active.held, true);
  assert.notEqual(active.id, f.target);
  assert.match(active.result!, /旧确认已失效/);
  await assert.rejects(f.assistant.decide(f.target, "confirm", viewer.id), /旧版草稿的确认已失效/);
  assert.equal(f.sends.length, 0);
  return active;
}

for (const proposed of [old, "  " + old + " "]) {
  test("a writer returning the old words cannot mint an updated approval · " + proposed.length, async t => {
    const f = await setup(t);
    f.enqueue(plan({ revision: { target: f.target, instruction } }), commit(), draftResponse(proposed), finish());
    const answer = await f.send(instruction);
    assert.match(answer.text, /正文和原稿相同，改稿未完成/);
    assert.doesNotMatch(answer.text, /已更新正文|请在新草稿上/);
    await blocked(f);
    assert.equal(f.pending(), 0);
  });
}

test("a literal restatement keeps the approval fence and reports no change to the body", async t => {
  const f = await setup(t);
  f.enqueue(plan({ revision: { target: f.target, message: old } }), commit(), finish());
  const answer = await f.send("正文就照我的原话再留一份待确认稿，" + old);
  assert.match(answer.text, /正文与原稿相同/);
  assert.doesNotMatch(answer.text, /已更新正文/);
  assert.equal(f.draft()?.state, "pending");
  assert.notEqual(f.draft()?.id, f.target);
  await assert.rejects(f.assistant.decide(f.target, "confirm", viewer.id));
  assert.deepEqual(f.sends, []);
});

test("a rejected appointment choice cannot reopen the approval for the previous body", async t => {
  const f = await setup(t);
  f.enqueue(mixed(f.target), finish());
  await f.send(request);
  const failure = result(f.requests.at(-1)!);
  assert.ok(failure.is_error);
  assert.match(failure.content, /appointment_choice_required/);
  assert.deepEqual(f.assistant.state().affairs, [f.reminder]);
  const held = await blocked(f);
  f.enqueue(read(held.id), finish());
  const report = await f.send("档案的旧确认还生效吗？");
  assert.match(report.text, /草稿已暂停，旧确认失效.*那次点击未发送/);
  assert.doesNotMatch(report.text, /草稿等待你确认|已接收/);
  await f.schedule("改成「" + message + "」", { revision: { target: held.id, message } });
  const current = f.draft()!;
  assert.equal(current.state, "pending");
  assert.notEqual(current.delivery?.requestId, f.card.action!.delivery?.requestId);
  await f.assistant.decide(current.id, "confirm", viewer.id);
  assert.deepEqual(f.sends.map(r => r.input), [message]);
});

test("the model sees the stopped approval and can repair the schedule before committing the same rewrite", async t => {
  const f = await setup(t);
  const { id: target, version } = f.reminder;
  const offset = f.requests.length;
  let held: boolean | undefined;
  f.enqueue(mixed(f.target), read(f.target), () => {
    held = f.draft()!.held;
    return tool("read_execution", { target, version });
  }, plan({ revision: { target: f.target, message },
    life: [{ op: "edit", target, version, text, at: time(18), basis: [{ authored: "晚上六点" }] }] }), commit(), finish());
  const answer = await f.send(request);
  assert.equal(held, true);
  assert.equal(JSON.parse(result(f.requests[offset + 2]!).content).state, "paused");
  assert.match(answer.text, /已更新正文.*旧确认失效/);
  assert.doesNotMatch(answer.text, /改稿未完成|草稿已暂停|草稿等待你确认/);
  const current = f.draft()!;
  assert.equal(current.state, "pending");
  assert.equal(current.text, message);
  assert.deepEqual(f.assistant.state().affairs?.map(r => [r.id, r.text, r.dueAt]), [[target, text, stamp(18)]]);
  await assert.rejects(f.assistant.decide(f.target, "confirm", viewer.id));
  assert.equal(f.sends.length, 0);
  await f.assistant.decide(current.id, "confirm", viewer.id);
  assert.deepEqual(f.sends.map(r => r.input), [message]);
});

test("a prior pending read is stale after a rejected correction, even in the same turn", async t => {
  const f = await setup(t);
  f.enqueue(read(f.target), mixed(f.target), finish());
  const answer = await f.send(request);
  assert.doesNotMatch(answer.text, /等待你确认|已更新正文/);
  await blocked(f);
});

for (const reason of ["withdrawn plan", "writer error", "changed original", "terms only", "before preflight", "before commit"]) {
  test("an unfinished revision cannot leave the old approval live · " + reason, async t => {
    const f = await setup(t);
    const proposal = plan({ revision: { target: f.target, instruction } });
    const changeSchedule = () => f.assistant.manage({ id: f.reminder.id, op: "pause" });
    switch (reason) {
      case "withdrawn plan": f.enqueue(proposal, finish()); break;
      case "writer error": f.enqueue(proposal, commit(), () => { throw Error("writer offline"); }, finish()); break;
      case "changed original": {
        const reply = f.events[1]!;
        assert.ok(reply.kind === "assistant_message");
        reply.text = "同号异文";
        f.enqueue(proposal, commit(), finish());
        break;
      }
      case "terms only":
        f.enqueue(proposal, plan({ revision: { target: f.target, report: null } }), commit(), finish());
        break;
      case "before preflight": f.enqueue(async () => { await changeSchedule(); return proposal; }, finish()); break;
      case "before commit": f.enqueue(proposal, async () => { await changeSchedule(); return commit(); }, finish()); break;
    }
    await f.send(instruction);
    await blocked(f);
    if (reason.startsWith("before")) assert.equal(f.assistant.state().affairs?.[0]?.state, "paused");
  });
}

test("a delayed confirmation already reading the original cannot race a failed mixed correction", async t => {
  const f = await setup(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.onRead(() => gate);
  const tap = assert.rejects(f.assistant.decide(f.target, "confirm", viewer.id), /旧版草稿的确认已失效/);
  await flush();
  assert.equal(f.reads.length, 2);
  f.enqueue(mixed(f.target), finish());
  await f.send(request);
  release();
  await tap;
  await blocked(f);
});

for (const event of ["interrupt", "owner edit", "cancel", "regrant"]) {
  test("a delayed writer loses to " + event, async t => {
    const f = await setup(t);
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.enqueue(plan({ revision: { target: f.target, instruction } }), commit(),
      async () => { await gate; return draftResponse(message); }, finish());
    const q = f.assistant.say(instruction, viewer, "voice");
    await flush();
    try {
      assert.equal(f.draft()!.held, true);
      await assert.rejects(f.assistant.decide(f.target, "confirm", viewer.id), /正在核对/);
      if (event === "interrupt") f.assistant.interrupt(viewer.id, q.id);
      if (event === "owner edit") f.assistant.editDraft(f.target, "本人亲自改好的正文。");
      if (event === "cancel") await f.assistant.decide(f.target, "cancel", viewer.id);
      if (event === "regrant") { f.revoke(); grant(f.assistant, f.agent); }
    } finally { release(); }
    await flush();
    if (event === "interrupt") await blocked(f);
    if (event === "owner edit") {
      assert.equal(f.draft()!.state, "pending");
      assert.equal(f.draft()!.text, "本人亲自改好的正文。");
    }
    if (event === "cancel") {
      assert.equal(f.draft()!.state, "cancelled");
      assert.equal(f.draft()!.held, undefined);
    }
    if (event === "regrant") assert.equal(f.draft()!.state, "expired");
    assert.deepEqual(f.sends, []);
  });
}

for (const fault of ["made-up target", "older target", "other viewer", "unquoted text", "private overlap", "forged source"]) {
  test("an unbound proposal cannot disable an unrelated confirmation · " + fault, async t => {
    const f = await setup(t);
    if (fault === "older target") f.assistant.editDraft(f.target, "我手工重写的内容。");
    const prior = f.draft()!;
    const actor = fault === "other viewer" ? f.store.createDevice({ kind: "viewer", name: "other" }).device : viewer;
    const target = fault === "made-up target" ? "fake" : f.target;
    const source = fault === "forged source" ? { id: "fake", version: 1 } : undefined;
    f.enqueue(plan({ revision: { target, message: fault === "private overlap" ? text : message, source },
      life: [{ op: "reminder", text, at: time(18) }] }), finish());
    await f.send(fault === "unquoted text" ? "> " + message + "\n\n提醒我" + text : request, actor);
    assert.deepEqual(f.draft(), prior);
    assert.equal(f.sends.length, 0);
    await f.assistant.decide(prior.id, "confirm", viewer.id);
    assert.deepEqual(f.sends.map(r => r.input), [prior.text]);
  });
}

test("only the addressed version pauses when two recipients have live cards", async t => {
  const f = await setup(t);
  const other = { ...f.agent, key: "demo/runtime:second", localId: "second", title: "样衣" };
  f.agents.push(other);
  grant(f.assistant, other);
  const body = "纸样请单独寄出。";
  await f.schedule(body, { work: { ref: other.key, message: body } });
  const sibling = f.draft()!;
  assert.equal(sibling.agent, other.key);
  f.enqueue(mixed(f.target), finish());
  await f.send(request);
  await blocked(f);
  assert.deepEqual(f.draft(), sibling);
  await f.assistant.decide(sibling.id, "confirm", viewer.id);
  assert.deepEqual(f.sends.map(r => [r.agent, r.input]), [[other.key, body]]);
});
