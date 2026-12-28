import assert from "node:assert/strict";
import test from "node:test";
import { commit, finish, fixture, plan, time, tool, viewer } from "./commitment-fixture.ts";
import { choiceFor, replaceIn } from "./work-choice-fixture.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";
import type { WorkSession } from "../src/assistant/work-context.ts";

const scarf = "取围巾", other = "领快递", next = "买口罩";
const at = "2026-01-05T19:23";
const clock = "晚上七点二十三分";
const one = { purpose: "life", text: scarf, conditions: [clock], source: "new",
  schedule: { at, basis: [{ authored: clock }] } };
const two = { purpose: "life", text: other, conditions: [], source: "new" };
const works = (req: LlmRequest): WorkSession["visible"] =>
  JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
const hasCommit = (req: LlmRequest) => req.tools.some(t => t.name === "commit_plan");

for (const reverse of [true, false]) {
  test("a time question retains the spoken order but asks for just the unbound slot · reverse=" + reverse, async t => {
    const f = fixture(t, []);
    const options = reverse ? [other, scarf] : [scarf, other];
    f.enqueue(tool("ask_owner", { need: "times", parts: [two, one], options }));
    const question = await f.send("提醒我取围巾，晚上七点二十三分。还得领快递。");
    assert.match(question.text, /19:23/);
    assert.match(question.text, /领快递」时间待定/);
    assert.doesNotMatch(question.text, /分别|取围巾」时间待定|已设|已安排/);
    assert.ok(question.text.indexOf(options[0]!) < question.text.indexOf(options[1]!));
    assert.deepEqual(f.assistant.state().affairs, []);
    f.enqueue(req => {
      const group = works(req).find(row => row.order)!;
      assert.deepEqual(group.order?.options, options);
      return plan({ life: [{ op: "reminder", text: scarf, at, source: group.parts.find(p => p.text === scarf)!.source, resume: "围巾那件按原来的时间先设好。" }] });
    }, commit(), finish());
    const reply = await f.send("围巾那件按原来的时间先设好。");
    assert.match(reply.text, /19:23/);
    assert.equal(f.assistant.state().affairs?.length, 1);
    assert.deepEqual(f.requests.slice(1).map(hasCommit), [false, true, false]);
  });
}

for (const need of ["time", "date", "period"]) {
  test("a complete time citation is saved once without asking for " + need, async t => {
    const f = fixture(t, []);
    f.enqueue(tool("ask_owner", { need, focus: scarf, parts: [one] }));
    const reply = await f.send("晚上七点二十三分取围巾，先别办。");
    assert.match(reply.text, /19:23.*尚未安排/);
    assert.doesNotMatch(reply.text, /[？?]/);
    assert.equal(f.assistant.state(viewer.id).works!.length, 1);
    assert.deepEqual(f.assistant.state().affairs, []);
  });
}

test("a commit without a staged proposal cannot erase the unverified clock", async t => {
  const f = fixture(t, []);
  f.enqueue(tool("ask_owner", { need: "defer", parts: [two] }));
  await f.send("先记一下领快递，时间晚点说。");
  f.enqueue(req => plan({ life: [{ op: "reminder", at: time(15), text: other,
    source: works(req)[0]!.parts[0]!.source }] }), commit(), finish());
  const reply = await f.send("只是核对，不要办。");
  assert.match(reply.text, /时刻.*尚未核对/);
  assert.ok(f.requests.every(r => !hasCommit(r)));
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.equal(f.assistant.state(viewer.id).works![0]!.state, "open");
});

for (const count of [1, 2]) {
  test("an isolated subject can be amended by its own first mention after a mistaken new · " + count, async t => {
    const f = fixture(t, []);
    f.enqueue(tool("ask_owner", { need: "defer", parts: [two] }));
    await f.send("领快递，时间等我说。");
    if (count === 2) {
      f.advance(1000);
      f.enqueue(req => tool("ask_owner", { need: "defer", parts: [{ ...one, source: {
        new: [works(req)[0]!.parts[0]!.source], request: "另外取围巾，晚上七点二十三分" } }] }));
      await f.send("另外取围巾，晚上七点二十三分。");
    }
    const before = f.assistant.state(viewer.id).works!;
    const first = before.find(j => j.title === other)!;
    const replace = (source: unknown) => tool("update_work", { parts: [{ purpose: "life", text: next,
      source, conditions: [] }] });
    f.enqueue(replace("new"), req => {
      const choice = choiceFor(req, next);
      assert.equal(choice.requestRequired, true);
      assert.equal(choice.options.length, count);
      assert.deepEqual(f.assistant.state(viewer.id).works, before);
      return replace(choice.create);
    }, req => {
      const choice = choiceFor(req, next);
      assert.equal(choice.requestRequired, true);
      assert.deepEqual(f.assistant.state(viewer.id).works, before);
      return replace(replaceIn(req, other, next));
    }, finish());
    const change = await f.send("把我最先提的那件改成买口罩。");
    assert.match(change.text, /领快递.*改为.*买口罩/);
    const after = f.assistant.state(viewer.id).works!;
    assert.equal(after.length, count);
    assert.equal(after.find(j => j.id === first.id)?.title, next);
    assert.deepEqual(after.filter(j => j.id !== first.id), before.filter(j => j.id !== first.id));
    assert.deepEqual(f.assistant.state().affairs, []);
    assert.equal(f.pending(), 0);
  });
}
