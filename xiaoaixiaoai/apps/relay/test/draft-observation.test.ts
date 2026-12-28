import assert from "node:assert/strict";
import test from "node:test";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { fixture, finish, plan, commit, draftResponse, isDraftWriter, tool, viewer } from "./commitment-fixture.ts";
import { draftChoice } from "./draft-target-fixture.ts";

const privateBody = "请只留白色封条。";
const instruction = "替我给档案写一条便签，请她把竖排改成横排。";
const generated = "请把这一页调成横排，谢谢！";
const original = "已核对两个版本。";
function result(req: LlmRequest) {
  const last = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(last) && last[0]?.type === "tool_result" && !last[0].is_error);
  return JSON.parse(last[0].content);
}

for (const mode of ["text", "call"] as const) {
  test("a committed draft returns its own exact body without publishing unrelated project history · " + mode, async t => {
    const f = fixture(t);
    await f.schedule("给档案捎句话。" + privateBody, { work: { ref: f.agent.key, message: privateBody } });
    const first = f.draft()!.id;
    let observed = 0;
    f.enqueue(req => {
      assert.ok(req.system.includes(first) && !req.system.includes(privateBody));
      return plan({ work: { ref: f.agent.key, instruction } });
    }, req => {
      const choice = draftChoice(req);
      assert.deepEqual(choice.drafts.map(d => d.target), [first]);
      assert.ok(!JSON.stringify(choice).includes(privateBody));
      return plan({ work: { ref: f.agent.key, instruction, separate: { snapshot: choice.snapshot, request: instruction } } });
    }, commit(), req => {
      assert.ok(isDraftWriter(req) && JSON.stringify(req.messages).includes(original));
      assert.ok(!JSON.stringify(req).includes(privateBody));
      return draftResponse(generated);
    }, req => {
      const receipt = result(req);
      assert.equal(receipt.status, "applied");
      assert.ok(!JSON.stringify(receipt).includes(original) && !JSON.stringify(receipt).includes(privateBody));
      const rows = receipt.planning.drafts;
      assert.equal(rows.length, 2);
      assert.equal(rows.find((d: {target: string}) => d.target === first).body, undefined);
      const changed = rows.find((d: {target: string}) => d.target !== first);
      assert.equal(changed.target, f.draft()!.id);
      assert.equal(changed.body, generated);
      observed++;
      return finish();
    });
    const answer = mode === "text" ? (await f.send(instruction)).text :
      await f.assistant.speakTurn(instruction, { call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000) });
    assert.equal(observed, 1, answer);
    assert.match(answer, /^给「档案」拟好了，确认后才发。\n给「档案」的原稿.*仍待确认/);
    assert.ok(!answer.includes(privateBody));
    assert.equal(f.assistant.state().items.at(-1)?.sources, undefined);
    f.enqueue(tool("search_execution", { query: "白色封条" }), req => {
      assert.deepEqual(result(req).candidates.map((row:{target:string}) => row.target), [first]);
      return tool("read_execution", { target: first, subject: "白色封条" });
    }, req => {
      assert.equal(result(req).body, privateBody);
      assert.ok(!JSON.stringify(req).includes(generated));
      return tool("finish_turn", { materials: [{ id: result(req).material.id, topic: "白色封条" }] });
    });
    const read = await f.send("第一次白色封条那件是什么进度？");
    assert.ok(read.text.includes(privateBody) && !read.text.includes(generated));
    assert.match(read.text, /等待你确认，尚未发送/);
    assert.deepEqual(f.sends, []);
    assert.equal(f.pending(), 0);
  });
}

test("a deliberately selected earlier reply remains quotable and visibly predates the unsent draft", async t => {
  const f = fixture(t);
  f.enqueue(tool("review_projects", { ref: f.agent.key }), plan({ work: { ref: f.agent.key, instruction, apart: ["读给我听档案最后说了什么。"] } }),
    commit(), draftResponse(generated), tool("finish_turn", { sources: [1] }));
  const answer = await f.send("读给我听档案最后说了什么。" + instruction);
  assert.match(answer.text, /拟好了，确认后才发[\s\S]*已核对两个版本[\s\S]*早于尚未发送/);
  assert.deepEqual(answer.sources?.map(s => s.event), ["r"]);
  assert.equal(f.draft()!.text, generated);
  assert.deepEqual(f.sends, []);
});

for (const changed of [false, true]) {
  test("a requested voice preview uses the exact committed draft version · intervening edit=" + changed, async t => {
    const f = fixture(t);
    let selected = false;
    f.enqueue(plan({ work: { ref: f.agent.key, instruction, apart: ["先念给我听。"] } }), commit(), draftResponse(generated), req => {
      const [draft] = result(req).planning.drafts;
      assert.equal(draft.body, generated);
      assert.equal(typeof draft.readbackMaterial, "string");
      if (changed) f.assistant.editDraft(draft.target, privateBody);
      selected = true;
      return tool("finish_turn", { materials: [draft.readbackMaterial] });
    });
    if (changed) f.enqueue(req => {
      const last = req.messages.at(-1)?.content;
      assert.ok(Array.isArray(last) && last[0]?.type === "tool_result" && last[0].is_error);
      assert.match(last[0].content, /已变化/);
      return finish();
    });
    const voice = await f.assistant.speakTurn(instruction + "先念给我听。", {
      call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000),
    });
    assert.ok(selected);
    assert.equal(voice.includes(generated), !changed, voice);
    if (!changed) assert.ok(voice.includes("待确认草稿是「" + generated + "」"));
    assert.doesNotMatch(voice, /白色封条|已核对两个版本/);
    const item = f.assistant.state().items.at(-1)!;
    assert.equal(item.dialogue, undefined);
    assert.equal(item.draftNote, undefined);
    assert.equal(f.draft()?.text, changed ? privateBody : generated);
    assert.equal(f.draft()?.state, "pending");
    assert.deepEqual(f.sends, []);
    assert.equal(f.pending(), 0);
  });
}

test("a long draft never offers a clipped excerpt as a complete voice preview", async t => {
  const f = fixture(t);
  const body = "只供校对的长稿，".repeat(42);
  let checked = false;
  f.enqueue(plan({ work: { ref: f.agent.key, message: body } }), commit(), req => {
    const [draft] = result(req).planning.drafts;
    assert.equal(draft.body, body);
    assert.equal(draft.readbackMaterial, undefined);
    checked = true;
    return finish();
  });
  const reply = await f.send("把下面这段拟给档案。" + body);
  assert.ok(checked);
  assert.doesNotMatch(reply.text, /只供校对/);
  assert.equal(f.draft()?.text, body);
  assert.deepEqual(f.sends, []);
});
