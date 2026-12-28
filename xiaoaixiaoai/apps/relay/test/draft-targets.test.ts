import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { commit, finish, fixture, grant, plan, draftResponse, time, tool, viewer } from "./commitment-fixture.ts";
import { draftChoice } from "./draft-target-fixture.ts";

const old = "请直接存门房。";
const message = "改送南门。";
const text = "清点工具";
const ref = "档案";
const work = { ref, message };
const life = [{ op: "reminder", at: time(16), text }];
const mixed = "现在这两件都要改，给档案说「" + message + "」，提醒是下午四点" + text + "。";
const separate = "另外单独拟一条";
const another = separate + "，" + message;

function result(r: LlmRequest) {
  const blocks = r.messages.at(-1)?.content;
  assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result");
  return blocks[0];
}

async function setup(t: TestContext) {
  const f = fixture(t);
  await f.schedule("给档案捎话「" + old + "」，五点提醒我冲洗砚台。", {
    work: { ref, message: old }, life: [{ op: "reminder", text: "冲洗砚台", at: time(17) }],
  });
  const draft = f.draft()!;
  const reminder = f.assistant.state().affairs![0]!;
  const pending = () => f.assistant.state().items.flatMap(i => i.action?.state === "pending" ? [i.action] : []);
  assert.deepEqual(pending(), [draft]);
  return { ...f, draft, reminder, pendingCards: pending };
}

function additional(req: LlmRequest, order: object = work, request = separate) {
  const { snapshot } = draftChoice(req);
  assert.ok(snapshot);
  return plan({ work: { ...order, separate: { snapshot, request } } });
}

for (const ending of ["empty commit", "read", "provider error", "call"]) {
  test("an unresolved recipient choice survives a failed mixed proposal and " + ending, async t => {
    const f = await setup(t);
    const active = f.assistant.editDraft(f.draft.id, "给门卫保管。").action!;
    const offset = f.requests.length;
    f.enqueue(plan({ work, life }), req => {
      const offer = draftChoice(req);
      assert.equal(offer.agent, f.agent.key);
      assert.deepEqual(offer.drafts.map(d => [d.target, d.state, d.priorApprovals]),
        [[active.id, "pending", "invalidated"]]);
      if (ending === "provider error") throw Error("offline");
      return ending === "read" ? tool("list_reminders") : commit();
    });
    if (ending !== "provider error") f.enqueue(finish());
    const answer = ending === "call" ? await f.assistant.speakTurn(mixed, {
      call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000),
    }) : (await f.send(mixed)).text;
    const choice = draftChoice(f.requests[offset + 1]!);
    assert.deepEqual(choice.drafts.map(d => d.target), [active.id]);
    assert.doesNotMatch(JSON.stringify(choice), /门卫|门房|砚台|清点工具/);
    assert.match(answer, /档案.*没有改动.*仍待确认.*原文.*更早版本的确认已失效/);
    assert.doesNotMatch(answer, /门卫|门房|已更新正文|已暂停|已接收|提醒已记录/);
    assert.deepEqual(f.assistant.state().affairs, [f.reminder]);
    assert.deepEqual(f.pendingCards(), [active]);
    assert.equal(f.sends.length, 0);
    await assert.rejects(f.assistant.decide(f.draft.id, "confirm", viewer.id), /旧版草稿/);
    await f.assistant.decide(active.id, "confirm", viewer.id);
    assert.deepEqual(f.sends.map(s => s.input), [active.text]);
    assert.equal(f.pending(), 0);
  });
}

for (const repair of [false, true]) {
  test("Astra can bind a correction before a rejected agenda operation, repair = " + repair, async t => {
    const f = await setup(t);
    const revision = { target: f.draft.id, message };
    const { id: target, version } = f.reminder;
    f.enqueue(plan({ work, life }), req => {
      const { drafts } = draftChoice(req);
      assert.deepEqual(drafts.map(d => d.target), [revision.target]);
      return plan({ revision, life });
    }, req => {
      assert.equal(JSON.parse(result(req).content).code, "appointment_choice_required");
      assert.equal(f.pendingCards().length, 0);
      return repair ? tool("read_execution", { target, version }) : commit();
    });
    if (repair) f.enqueue(plan({ revision, life: [{ ...life[0], op: "edit", target, version, basis: [{ authored: "下午四点" }] }] }), commit());
    f.enqueue(finish());
    const answer = await f.send(mixed);
    assert.equal(f.pending(), 0, answer.text);
    await assert.rejects(f.assistant.decide(f.draft.id, "confirm", viewer.id), /旧版草稿/);
    assert.equal(f.sends.length, 0);
    if (!repair) {
      assert.match(answer.text, /改稿未完成.*已暂停.*旧确认已失效/);
      assert.doesNotMatch(answer.text, /仍待确认|已更新正文/);
      assert.deepEqual(f.assistant.state().affairs, [f.reminder]);
      assert.equal(f.pendingCards().length, 0);
    } else {
      assert.match(answer.text, /已更新正文.*旧确认失效/);
      assert.doesNotMatch(answer.text, /仍待确认|没有改动|改稿未完成|已暂停/);
      assert.deepEqual(f.pendingCards().map(a => a.text), [message]);
      assert.deepEqual(f.assistant.state().affairs!.map(a => [a.id, a.text]), [[target, text]]);
      await f.assistant.decide(f.pendingCards()[0]!.id, "confirm", viewer.id);
      assert.deepEqual(f.sends.map(s => s.input), [message]);
    }
  });
}

test("independent literal drafts keep their identities, then revision addresses one of two exact targets", async t => {
  const f = await setup(t);
  f.enqueue(plan({ work }), req => additional(req), commit(), finish());
  const addition = await f.send(another);
  assert.equal(addition.draftNote, undefined);
  const [first, second] = f.pendingCards();
  assert.deepEqual(first, f.draft);
  assert.equal(second?.text, message, addition.text);
  assert.notEqual(first!.delivery?.requestId, second.delivery?.requestId);
  const third = "请改放到值班室。";
  f.enqueue(plan({ work: { ref, message: third } }), req => {
    const { drafts } = draftChoice(req);
    assert.deepEqual(drafts.map(d => d.target), [first!.id, second.id]);
    return tool("read_execution", { target: first!.id, subject: ref });
  }, req => {
    const row = JSON.parse(result(req).content);
    assert.equal(row.body, old);
    return plan({ revision: { target: row.target, message: third } });
  }, commit(), finish());
  const answer = await f.send("给档案的第一条改为「" + third + "」。");
  assert.match(answer.text, /已更新正文/);
  assert.match(answer.text, /第 2 份.*仍待确认/);
  assert.equal(f.pendingCards()[0]?.text, third);
  assert.deepEqual(f.pendingCards()[1], second);
  await assert.rejects(f.assistant.decide(first!.id, "confirm", viewer.id), /旧版草稿/);
  assert.deepEqual(f.sends, []);
});

for (const fault of ["quoted", "outbound", "invented", "prior turn", "other recipient", "changed version", "grant"]) {
  test("an independent addition needs the current set and an owner request · " + fault, async t => {
    const f = await setup(t);
    const sibling = { ...f.agent, key: "demo/runtime:second", localId: "second", title: "样衣" };
    f.agents.push(sibling);
    grant(f.assistant, sibling);
    const body = "请留两匹棉布。";
    await f.schedule(body, { work: { ref: sibling.key, message: body } });
    const other = f.pendingCards()[1]!;
    const offset = f.requests.length;
    if (fault === "prior turn") {
      f.enqueue(plan({ work }), finish());
      await f.send(another);
    }
    f.enqueue(plan({ work }), req => {
      const offer = draftChoice(req);
      assert.deepEqual(offer.drafts.map(d => d.target), [f.draft.id]);
      if (fault === "changed version") f.assistant.editDraft(f.draft.id, "已由我接手。");
      if (fault === "grant") { f.revoke(); grant(f.assistant, f.agent); }
      const snapshot = fault === "prior turn" ? draftChoice(f.requests[offset + 1]!).snapshot : offer.snapshot;
      const request = fault === "outbound" ? message : fault === "invented" ? "保留原卡" : separate;
      return plan({ work: { ...work, ...(fault === "other recipient" && { ref: sibling.key }),
        separate: { snapshot, request } } });
    }, commit(), finish());
    const answer = await f.send(fault === "quoted" ? "> " + separate + "\n\n" + message : another);
    assert.doesNotMatch(answer.text, /拟好了|已更新正文/);
    assert.equal(f.pendingCards().length, fault === "grant" ? 1 : 2);
    assert.deepEqual(f.pendingCards().at(-1), other);
    assert.ok(!f.pendingCards().some(a => a.text === message));
    if (fault === "changed version") assert.doesNotMatch(answer.text, /没有改动|已由我接手/);
    assert.deepEqual(f.sends, []);
  });
}

test("a slow proposal loses to a manual edit while the original is being read", async t => {
  const f = await setup(t);
  const manual = "本人手写的新版本。";
  f.onRead(() => { f.assistant.editDraft(f.draft.id, manual); });
  f.enqueue(plan({ work }), req => additional(req), commit(), finish());
  const answer = await f.send(another);
  assert.match(answer.text, /待确认草稿已变化/);
  assert.match(answer.text, /当前版本仍待确认.*更早版本的确认已失效/);
  assert.doesNotMatch(answer.text, /拟好了|没有改动|本人手写/);
  assert.deepEqual(f.pendingCards().map(a => a.text), [manual]);
  assert.deepEqual(f.sends, []);
});

test("the independent choice cannot bypass the original reply fence", async t => {
  const f = fixture(t);
  const instruction = "帮我拟一条回复";
  f.enqueue(draftResponse(old));
  const existing = await f.assistant.compose(f.agent.key, "session", "r", instruction, viewer);
  const order = { ref, instruction: separate + "，" + instruction };
  f.enqueue(plan({ work: order }), req => additional(req, order), commit(), draftResponse(message), finish());
  const answer = await f.send(separate + "，" + instruction);
  assert.match(answer.text, /这条原话已经有回复/);
  assert.deepEqual(f.draft(), existing.action);
  assert.deepEqual(f.sends, []);
});

test("submitting two independent controls for the same body and anchor is still idempotent", async t => {
  const f = await setup(t);
  const order = { ref, message: old };
  f.enqueue(plan({ work: order }), req => additional(req, order), commit(), finish());
  await f.send(separate + "，" + old);
  assert.equal(f.pendingCards().length, 2);
  await Promise.all(f.pendingCards().map(a => f.assistant.decide(a.id, "confirm", viewer.id)));
  assert.deepEqual(f.sends.map(s => s.input), [old]);
});

test("the other paired device cannot use the speaker's draft choice to change a card", async t => {
  const f = await setup(t);
  const actor = f.store.createDevice({ name: "second", kind: "viewer" }).device;
  f.enqueue(plan({ work }), finish());
  await f.send(another, actor);
  const block = result(f.requests.at(-1)!);
  assert.ok(!block.is_error);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), new RegExp(f.draft.id));
  assert.deepEqual(f.pendingCards(), [f.draft]);
  assert.deepEqual(f.sends, []);
});

test("a prior in-flight tap cannot become a new owner choice after a mismatch", async t => {
  const f = await setup(t);
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  f.onRead(() => gate);
  const tap = assert.rejects(f.assistant.decide(f.draft.id, "confirm", viewer.id), /重新确认/);
  await flush();
  f.enqueue(plan({ work, life }), finish());
  await f.send(mixed);
  release();
  await tap;
  assert.deepEqual(f.pendingCards(), [f.draft]);
  assert.deepEqual(f.sends, []);
});

test("an explicit independent request still needs a valid agenda and cannot silently replace its sibling", async t => {
  const f = await setup(t);
  f.enqueue(plan({ work, life }), req => {
    const { snapshot } = draftChoice(req);
    return plan({ work: { ...work, separate: { snapshot, request: separate } }, life });
  }, commit(), finish());
  const answer = await f.send(another + "再提醒我" + text);
  assert.equal(JSON.parse(result(f.requests.at(-2)!).content).code, "appointment_choice_required");
  assert.match(answer.text, /仍待确认.*按原文/);
  assert.doesNotMatch(answer.text, /拟好了|已更新正文/);
  assert.deepEqual(f.pendingCards(), [f.draft]);
  assert.deepEqual(f.assistant.state().affairs, [f.reminder]);
});

test("observation without a message never controls a pending draft", async t => {
  const f = await setup(t);
  const answer = await f.schedule("单独帮我跟进一下档案。", { work: { ref } });
  assert.match(answer.text, /已跟进/);
  assert.doesNotMatch(answer.text, /原稿|仍待确认/);
  assert.deepEqual(f.pendingCards(), [f.draft]);
  assert.deepEqual(f.sends, []);
});

test("a bounded preview binds every card, including one omitted from the model reply", async t => {
  const f = await setup(t);
  for (let n = 1; n <= 32; n++) {
    const order = { ref, message: "请另存样稿" + n + "。" };
    f.enqueue(plan({ work: order }), req => additional(req, order), commit(), finish());
    await f.send(separate + "，" + order.message);
  }
  const all = f.pendingCards();
  assert.equal(all.length, 33);
  const dropped = all.at(-1)!;
  const offset = f.requests.length;
  f.enqueue(plan({ work }), req => {
    const choice = draftChoice(req);
    assert.equal(choice.drafts.length, 32);
    assert.ok(!choice.drafts.some(d => d.target === dropped.id));
    f.assistant.editDraft(dropped.id, "本人已修改最后一份。");
    return additional(req);
  }, finish());
  const answer = await f.send(another);
  const fresh = draftChoice(f.requests[offset + 2]!);
  assert.notEqual(fresh.snapshot, draftChoice(f.requests[offset + 1]!).snapshot);
  assert.match(answer.text, /另有 29 份仍待确认/);
  assert.deepEqual(f.pendingCards().map(a => a.text), [...all.slice(0, -1).map(a => a.text), "本人已修改最后一份。"]);
  assert.deepEqual(f.sends, []);
});
