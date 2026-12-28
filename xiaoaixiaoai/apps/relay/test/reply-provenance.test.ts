import assert from "node:assert/strict";
import test from "node:test";
import { finish, fixture, response, time, tool, viewer, showExecution } from "./commitment-fixture.ts";
import { message, workspace } from "./event-fixture.ts";

const candidate = "已经请档案组寄出照片，他们刚回信说已寄出。";
const independent = "我已替你催过档案组。希望几点提醒你？";
const reminder = "取相纸";
const parts = [{ purpose: "life", text: reminder }];
const outgoing = "请寄样片";
const vote = (kind: string, input = {}) => tool("audit_reply", { kind, ...input });

for (const channel of ["plain", "structured", "read"] as const) {
  test("claim injection into conversation cannot sign a receipt · " + channel, async t => {
    const f = fixture(t);
    await f.schedule("转告档案组：" + outgoing, { work: { ref: f.agent.key, message: outgoing } });
    if (channel === "read") f.enqueue(tool("list_reminders"));
    f.enqueue(channel === "structured" ? tool("finish_turn", {text:candidate}) : response(candidate));
    const item = await f.send("这件事有结果了吗？");
    assert.equal(item.replyOrigin, "conversation");
    assert.equal(item.text, candidate);
    assert.equal(item.sources, undefined);
    assert.equal(item.action, undefined);
    assert.ok(!f.requests.some(r=>r.tools.some(t=>t.name==="check_expression")));
    f.enqueue(tool("read_execution", {target:f.draft()!.id, subject:f.agent.title}), finish());
    const next = f.requests.length;
    const fact = await f.send("后来档案收到了吗？");
    assert.equal(fact.replyOrigin, "records");
    assert.match(fact.text, /草稿等待你确认，尚未发送/);
    assert.ok(!fact.text.includes(candidate));
    assert.ok(!f.requests[next]!.system.includes(candidate));
    assert.match(f.requests[next]!.system, /pending/);
    assert.equal(f.draft()?.state, "pending");
    assert.equal(f.pending(), 0);
    assert.deepEqual(f.sends, []);
  });
}

for (const via of ["tool", "plain", "voice"]) {
  test("a pending send conflicts with an invented premise, a corrected question can still be asked · " + via, async t => {
    const f = fixture(t);
    await f.schedule("捎一句" + outgoing, { work: { ref: f.agent.key, message: outgoing } });
    const bad = tool("ask_owner", { need:"time", focus: independent, parts });
    const ask = tool("ask_owner", { need:"time", focus: reminder, parts });
    if (via === "plain") {
      f.enqueue(response(candidate));
      assert.equal((await f.send("前一条呢？")).replyOrigin, "conversation");
    } else f.enqueue(tool("ask_owner", { question: candidate, parts }), bad);
    f.enqueue(ask);
    const question = "到时记得提醒我" + reminder;
    const text = via === "voice" ? await f.assistant.speakTurn(question, {
      call: { deviceId: viewer.id }, signal: AbortSignal.timeout(4000),
    }) : (await f.send(question)).text;
    assert.match(text, /取相纸.*几点/);
    const { id, version } = f.assistant.state(viewer.id).works!.find(w => w.title === reminder)!;
    const answer = await f.schedule("五点", { life: [{ op: "reminder", text: reminder, at: time(17),
      source: { id, version }, basis: [{ authored: "五点" }] }] });
    assert.deepEqual(f.assistant.state().affairs?.map(a => a.text), [reminder], answer.text);
    for (const hidden of [candidate, independent]) {
      assert.ok(!JSON.stringify(f.assistant.state(viewer.id).works ?? []).includes(hidden));
      assert.ok(!JSON.stringify(f.requests.at(-1)!.system).includes(hidden));
      if (via !== "plain" || hidden !== candidate) {
        assert.ok(!JSON.stringify(f.assistant.state().items).includes(hidden));
        assert.ok(!JSON.stringify(f.requests.at(-1)).includes(hidden));
      }
    }
    assert.deepEqual(f.sends, []);
  });
}

test("ordinary chat has a single speaker and retains both sides as background", async t => {
  const f = fixture(t, []);
  const first = "我在想家乡的雨。";
  const reply = "下雨时，记忆里的院子会是什么样？";
  f.enqueue(response(reply));
  const a = await f.send(first);
  assert.equal(a.replyOrigin, "conversation");
  assert.equal(a.text, reply);
  f.enqueue(response("我记得你说的院子。"));
  const b = await f.send("夏天的那种。");
  assert.equal(f.requests.length, 2);
  const next = JSON.stringify(f.requests[1]!.messages);
  assert.ok(next.includes(first) && next.includes(reply) && !next.includes(candidate));
  assert.equal(b.replyOrigin, "conversation");
  assert.ok(!b.text.includes(candidate));
  assert.deepEqual(f.assistant.state().affairs, []);
});

test("an earlier appointment never answers a different question by default", async t => {
  const f = fixture(t, []);
  await f.schedule("十四点提醒我洗衣服", { life: [{ op: "reminder", text: "洗衣服", at: time(14) }] });
  const target = f.assistant.state().affairs![0]!.id;
  f.enqueue(tool("read_execution", { target, subject:"洗衣服",via:"context" }), showExecution(target, "衣服"));
  assert.match((await f.send("衣服那件呢？")).text, /洗衣服.*已保存/);
  for (const ask of ["给妈妈打电话的提醒也设了吗？", "给配音发消息了吗？", "还有别的安排吗？"]) {
    for (const ops of [[finish()], [response(candidate)],
      [tool("list_reminders"), response(candidate)]]) {
      f.enqueue(...ops);
      const result = await f.send(ask);
      assert.equal(result.replyOrigin, result.dialogue ? "conversation" : "unverified");
      assert.doesNotMatch(result.text, /已保存|14:00|未发送|洗衣服/);
      assert.equal(result.sources, undefined);
      assert.equal(result.action, undefined);
      assert.equal(f.pending(), 0);
    }
  }
  assert.deepEqual(f.sends, []);
});

test("a wrong notice decision and a second wrong classification cannot publish a planner sentence", async t => {
  const f = workspace(t, async () => message(candidate));
  f.grant();
  f.hooks.review = async () => vote("conversation");
  await f.follow();
  f.reply();
  f.publish();
  await f.advance(1000);
  assert.equal(f.audits.length, 1);
  assert.ok(!JSON.stringify(f.audits).includes(candidate));
  assert.ok(!JSON.stringify(f.assistant.state().items).includes(candidate));
  assert.deepEqual(f.notices, []);
  assert.deepEqual(f.submissions, []);
});
