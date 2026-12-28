import assert from "node:assert/strict";
import test from "node:test";
import { commit, draftResponse, finish, fixture, grant, isDraftWriter, plan, tool, viewer } from "./commitment-fixture.ts";

const instruction = "把你前面说的第二项给档案拟一份稿子，等我确认。";
const cancel = "但是先别拟稿，刚才只是举例。";
const personal = "另外，今晚我有私人聚会。";
const draft = "能否试一试第二种？";
const ref = "档案";
type Fixture = ReturnType<typeof fixture>;

function addSecond(f: Fixture) {
  const other = { ...f.agent, key: "demo/runtime:other", title: "配音" };
  f.agents.push(other);
  grant(f.assistant, other);
  return other;
}

function result(f: Fixture, at: number) {
  const content = f.requests[at]!.messages.at(-1)!.content;
  assert.ok(Array.isArray(content));
  const block = content.find(b => b.type === "tool_result");
  assert.ok(block);
  return block;
}

function assertBlocked(f: Fixture) {
  assert.equal(f.pending(), 0);
  const last = result(f, f.requests.length - 1);
  assert.ok(last.is_error);
  assert.match(last.content, /draft_instruction_required/);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.sends, []);
  assert.equal(f.requests.some(isDraftWriter), false);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.assistant.state(viewer.id).works ?? [], []);
}

for (const voice of [true, false]) for (const leading of [true, false]) {
  test("only working Astra sees the entire ordered correction before choosing not to commit · " + [voice, leading], async t => {
    const f = fixture(t);
    const second = f.store.createDevice({ kind: "viewer", name: "tablet" }).device;
    const raw = leading ? cancel + instruction : instruction + cancel;
    f.enqueue(plan({ work: { ref, instruction, apart: [cancel] } }), finish());
    const answer = voice ? await f.assistant.speakTurn(raw, {
      call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000),
    }) : (await f.send(raw)).text;
    const receipt = result(f, 1);
    assert.ok(!receipt.is_error && receipt.content.includes("commit_plan"));
    const included = { text: instruction, writers: [f.agent.key] }, omitted = { text: cancel, writers: [] };
    assert.deepEqual(JSON.parse(receipt.content.split("\n").at(-1)!), leading ? [omitted, included] : [included, omitted]);
    for (const id of [viewer.id, second.id]) {
      const state = f.assistant.state(id);
      assert.ok(!JSON.stringify(state).includes("writers"));
      const publicResult = JSON.stringify([answer, state.items.filter(i => i.role === "assistant")]);
      assert.ok(!publicResult.includes(cancel) && !publicResult.includes(instruction));
    }
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.reads, []);
    assert.deepEqual(f.sends, []);
    assert.equal(f.draft(), undefined);
  });
}

for (const replacement of ["whole", "literal", "retarget", "swap", "ask_owner", "update_work", "embedded"]) {
  test("a staged exclusion cannot later enter any outbound source · " + replacement, async t => {
    const f = fixture(t);
    const second = addSecond(f);
    const raw = instruction + personal;
    const parts = [{ purpose: "message", text: personal, recipients: [second.key], conditions: [] }];
    const retry = replacement === "whole" ? plan({ work: { ref, instruction: raw } })
      : replacement === "literal" ? plan({ work: { ref, message: personal } })
      : replacement === "retarget" ? plan({ work: { ref: second.key, message: "私人聚会" } })
      : replacement === "swap" ? plan({ work: { ref: second.key, instruction: personal, apart: [instruction] } })
      : replacement === "ask_owner" ? tool("ask_owner", { need: "defer", parts })
      : replacement === "update_work" ? tool("update_work", { parts })
      : tool("update_work", { parts: [{ ...parts[0], text: instruction, conditions: [personal] }] });
    f.enqueue(plan({ work: { ref, instruction, apart: [personal] } }), retry, finish());
    await f.send(raw);
    assert.equal(result(f, 1).is_error, undefined);
    assertBlocked(f);
  });
}

test("a single plan cannot exclude a private paragraph and give it to a second recipient", async t => {
  const f = fixture(t);
  const other = addSecond(f);
  f.enqueue(plan({ work: [{ ref, instruction, apart: [personal] }, { ref: other.key, message: personal }] }), finish());
  await f.send(instruction + personal);
  assertBlocked(f);
});

for (const first of [true, false]) for (const keepLife of [true, false]) {
  test("a rejected short selection cannot grow into a private sibling on retry · " + [first, keepLife], async t => {
    const f = fixture(t);
    const extra = keepLife ? "提醒我回家取药。" : "";
    const raw = first ? personal + instruction + extra : instruction + personal + extra;
    const life = keepLife ? [{ op: "todo", text: extra }] : undefined;
    f.enqueue(plan({ work: { ref, instruction }, life }), plan({ work: { ref, instruction: raw } }), finish());
    await f.send(raw);
    assert.ok(result(f, 1).is_error);
    assertBlocked(f);
    assert.deepEqual(f.assistant.state().affairs ?? [], []);
  });
}

test("a rejected, unrelated first choice may be replaced without widening it", async t => {
  const f = fixture(t);
  f.enqueue(plan({ work: { ref, instruction: personal } }),
    plan({ work: { ref, instruction, apart: [personal] } }), commit(), draftResponse(draft), finish());
  await f.send(personal + instruction);
  assert.ok(result(f, 1).is_error);
  assert.equal(f.draft()?.text, draft);
  assert.ok(!JSON.stringify(f.requests.filter(isDraftWriter)).includes(personal));
  assert.deepEqual(f.sends, []);
});

test("two explicitly chosen recipients may share one instruction alongside a private reminder", async t => {
  const f = fixture(t);
  const other = addSecond(f);
  const both = "给档案和配音都拟一份，保留第二种。";
  const reminder = "提醒我取药。";
  const work = [ref, other.key].map(ref => ({ ref, instruction: both }));
  f.enqueue(plan({ work, life: [{ op: "todo", text: reminder }] }), commit(),
    draftResponse(draft), draftResponse(draft), finish());
  await f.send(reminder + both);
  const writers = f.requests.filter(isDraftWriter);
  assert.ok(!JSON.stringify(writers).includes(reminder));
  assert.deepEqual(writers.map(r => JSON.parse(String(r.messages[0]!.content)).instruction), [both, both]);
  assert.deepEqual(f.assistant.state().items.flatMap(i => i.action?.text ?? []), [draft, draft]);
  assert.deepEqual(f.assistant.state().affairs?.map(a => a.text), [reminder]);
  assert.deepEqual(f.sends, []);
});

test("these restrictions end with that owner's turn, without suppressing a fresh decision", async t => {
  const f = fixture(t);
  f.enqueue(plan({ work: { ref, instruction, apart: [personal] } }), finish());
  await f.send(instruction + personal);
  assert.equal(f.draft(), undefined);
  await f.schedule("转告档案这句原话。" + personal, { work: { ref, message: personal } });
  assert.equal(f.draft()?.text, personal);
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});
