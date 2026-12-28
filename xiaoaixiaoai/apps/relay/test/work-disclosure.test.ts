import assert from "node:assert/strict";
import test from "node:test";
import { fixture, commit, finish, plan, draftResponse, response, stamp, time, viewer } from "./commitment-fixture.ts";

const message = "仍用两份索引吗？\n不改分区，只核对差异。";
const secret = "把标本交给姨妈";
const text = "给档案那位捎句话「" + message + "」我自己还得" + secret + "，七点叫我。";
const work = { ref: "档案", message, report: { when: "noResult", at: time(16) } };
const life = [{ op: "reminder", text: secret, at: time(19) }];

test("mixed request preserves the entire work excerpt and keeps private material out of the simulated receiver", async t => {
  const f = fixture(t);
  await f.schedule(text, { work, life });
  const card = f.draft()!;
  assert.equal(card.text, message);
  assert.equal(card.dueAt, stamp(16));
  assert.equal(card.onlyIfPending, true);
  assert.equal(f.assistant.state().affairs![0]?.text, secret);
  assert.equal(f.sends.length, 0);
  await Promise.all([f.assistant.decide(card.id, "confirm", "admin"), f.assistant.decide(card.id, "confirm", "admin")]);
  assert.deepEqual(f.sends, [{ input: message, agent: f.agent.key, session: f.agent.sessionKey, after: "r",
    requestId: card.delivery!.requestId }]);
  assert.ok(!JSON.stringify([card, f.sends]).includes(secret));
});

test("a prepared work message cannot borrow a private errand, invent text or include a confirmation", async t => {
  for (const unsafe of [
    { ...work, message: secret }, { ...work, message: text }, { ...work, message: "越过本人的另一个说法" },
    { ...work, approved: true }, { ...work, grantVersion: 9 }, { ...work, message: undefined, instruction: secret },
  ]) {
    const f = fixture(t);
    await f.schedule(text, { work: unsafe, life });
    assert.equal(f.draft(), undefined);
    assert.equal(f.assistant.state().affairs?.length, 0);
    assert.deepEqual(f.reads, []);
  }
});

test("Astra can replace invalid, wrongly scoped work and inspect the denial before committing", async t => {
  const f = fixture(t);
  f.enqueue(plan({ work: { ...work, message: secret }, life }), plan({ work, life }), commit(), finish());
  await f.send(text);
  assert.match(JSON.stringify(f.requests[1]!.messages), /重叠/);
  assert.equal(f.draft()?.text, message);
  assert.deepEqual(f.reads, [f.agent.key]);
  assert.equal(f.sends.length, 0);
});

test("a reply-generation turn sees only the approved original and selected instruction", async t => {
  const f = fixture(t);
  const instruction = "请她解释选第一份的原因";
  const result = "能解释一下为何选第一份吗？";
  f.enqueue(plan({ work: { ref: "档案", instruction, apart: ["对了"] }, life }), commit(), draftResponse(result), finish());
  await f.send(instruction + "。对了，" + secret);
  const request = f.requests.at(-2)!;
  assert.deepEqual(request.tools.map(t => t.name), ["draft_reply", "withhold_draft"]);
  assert.deepEqual(JSON.parse(String(request.messages[0]!.content)), {
    request: "核对草案", reply: "已核对两个版本。", instruction,
  });
  assert.equal(f.draft()?.text, result);
  assert.equal(f.sends.length, 0);
  f.enqueue(response("你好"));
  await f.send("在吗？", viewer);
  assert.ok(!JSON.stringify(f.requests.at(-1)).includes(secret));
});

test("mid-plan drafting outage reports the saved private part and never retries it", async t => {
  const f = fixture(t);
  const instruction = "简短答复";
  f.enqueue(plan({ work: { ref: "档案", instruction, apart: ["另外"] }, life }), commit(), () => { throw new Error("model unavailable"); }, finish());
  const result = await f.send(instruction + "。另外，" + secret);
  assert.match(result.text, /提醒已记录/);
  assert.match(result.text, /其余安排未完成/);
  assert.equal(f.draft(), undefined);
  f.enqueue(response("嗯。"));
  await f.send("接着聊吧");
  assert.equal(f.assistant.state().affairs?.length, 1);
  assert.equal(f.reads.length, 1);
  assert.equal(f.sends.length, 0);
});
