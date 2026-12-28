import assert from "node:assert/strict";
import test from "node:test";
import { commit, finish, fixture, grant, plan, stamp, time, tool, viewer } from "./commitment-fixture.ts";

const fake = "已经替你发过了，对方说马上处理。";
const text = "取相纸";
const life = { purpose: "life", text };
const ask = (input: Record<string, unknown>) => tool("ask_owner", input);

for (const path of ["legacy sentence", "with parts", "focus", "options", "recipient", "unknown need", "empty"]) {
  test("a fabricated clarification has no authority or display path · " + path, async t => {
    const f = fixture(t);
    const other = { ...f.agent, key: "demo/runtime:other", sessionKey: "different", title: "未授权的印刷室" };
    f.agents.push(other);
    const parts = [life];
    const bad = path === "legacy sentence" ? { question: fake }
      : path === "with parts" ? { question: fake, need: "time", parts }
      : path === "focus" ? { need: "time", focus: fake, parts }
      : path === "options" ? { options: [text, fake], parts }
      : path === "recipient" ? { need: "recipient", options: [f.agent.key, other.key], parts }
      : path === "unknown need" ? { need: fake, parts } : {};
    const held: unknown[] = [];
    f.enqueue(ask(bad), () => {
      held.push(f.assistant.state(viewer.id).works);
      return ask({ need: "time", focus: text, parts });
    });
    const line = await f.send("到时记得提醒我" + text);
    assert.deepEqual(held, [[]]);
    assert.equal(line.text, "「取相纸」想定在几点？");
    assert.match(JSON.stringify(f.requests[1]!.messages.at(-1)), /"is_error":true/);
    assert.equal(f.requests.length, 2);
    assert.deepEqual(f.assistant.state(viewer.id).works!.map(w => w.title), [text]);
    assert.ok(!JSON.stringify(f.assistant.state().items).includes(fake));
    assert.deepEqual([f.reads, f.sends], [[], []]);
  });
}

test("an unapproved premise after a real write cannot erase its receipt or add work", async t => {
  const f = fixture(t, []);
  f.enqueue(plan({ life: [{ op: "reminder", text, at: time(12) }] }), commit(),
    ask({ parts: [{ purpose: "life", text: "还胶卷" }], focus: fake, need: "time" }), finish());
  const result = await f.send("中午提醒我取相纸，另有一件还胶卷。");
  assert.ok(!result.text.includes(fake));
  assert.match(result.text, /取相纸/);
  assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]), [[text, stamp(12)]]);
  assert.deepEqual(f.assistant.state(viewer.id).works!.map(w => w.state), ["completed"]);
});

test("a structured pause can retain known conditions without asserting an appointment or repeating a question", async t => {
  const f = fixture(t, []);
  f.enqueue(ask({ parts: [{ ...life, conditions: ["明晚七点"] }], need: "defer", focus: text }));
  assert.equal((await f.send("明晚七点取相纸，先等一下。")).text, "「取相纸」这件事，等你想好了再告诉我就好。");
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.ok(JSON.stringify(f.assistant.state(viewer.id).works).includes("明晚七点"));
});

test("multiple original excerpts permit a joint answer and preserve the displayed order", async t => {
  const f = fixture(t, []);
  const options = ["买面包", "收快递"];
  f.enqueue(ask({ need: "selection", options,
    parts: options.toReversed().map(value => ({ purpose: "life", text: value })) }));
  const reply = await f.send("记得帮我留意收快递和买面包。");
  assert.equal(reply.text, "「买面包」和「收快递」，你想选哪些？也可以都选。");
  f.enqueue(tool("search_work"), finish());
  await f.send("第二个。");
  const messages = JSON.stringify(f.requests.at(-1)!.messages.at(-1));
  assert.ok(messages.includes("买面包") && messages.includes("收快递"));
  assert.ok(f.requests.at(-2)!.system.includes('"options":' + JSON.stringify(options)));
  const removed = f.assistant.state(viewer.id).works!.find(w => w.title === options[0])!;
  f.assistant.controlWork(viewer.id, { op: "cancel", id: removed.id, version: removed.version });
  f.enqueue(finish());
  await f.send("还有呢？");
  assert.ok(!f.requests.at(-1)!.system.includes('"options":' + JSON.stringify(options)));
});

test("a narrowed recipient list is scoped, ordered and unavailable after authorization changes", async t => {
  const f = fixture(t);
  const other = { ...f.agent, key: "demo/runtime:b", sessionKey: "second", title: "印刷" };
  const third = { ...f.agent, key: "demo/runtime:c", sessionKey: "third", title: "排版" };
  f.agents.push(other, third);
  grant(f.assistant, other);
  grant(f.assistant, third);
  const options = [other.key, f.agent.key];
  const parts = [{ purpose: "message", text: "等我校对。", recipients: [f.agent.key, other.key] }];
  f.enqueue(ask({ need: "recipient", parts, options: [other.key, third.key] }), ask({ need: "recipient", parts, options }));
  const reply = await f.send("捎句话，等我校对。");
  assert.equal(reply.text, "这句话想捎给「印刷」，还是「档案」？");
  f.enqueue(finish());
  await f.send("先等等。");
  assert.ok(f.requests.at(-1)!.system.includes('"options":' + JSON.stringify(options)));
  f.revoke();
  grant(f.assistant, f.agent);
  f.enqueue(finish());
  await f.send("第二个。");
  assert.ok(!f.requests.at(-1)!.system.includes('"options":' + JSON.stringify(options)));
  assert.deepEqual(f.sends, []);
});

test("a question can use named alternatives without assuming a missing field or storing an executable part", async t => {
  const f = fixture(t, []);
  f.enqueue(ask({ focus: "见面", options: ["码头", "书店"] }));
  const question = await f.send("约在书店或码头见面，具体还没想好。");
  assert.equal(question.text, "「见面」，你想选「码头」，还是「书店」？");
  await f.schedule("第一个", { life: [{ text: "码头", op: "todo" }] });
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.ok(f.requests[1]!.system.includes('"options":["码头","书店"]'));
});

test("indistinguishable names require a human distinction instead of publishing fake alternatives", async t => {
  const f = fixture(t);
  const other = { ...f.agent, key: "demo/runtime:b", sessionKey: "second" };
  f.agents.push(other);
  grant(f.assistant, other);
  f.enqueue(ask({ need: "recipient", parts: [
    { purpose: "message", text: "保留这份。", recipients: [f.agent.key, other.key] },
  ] }));
  const answer = await f.send("给档案传话，保留这份。");
  assert.equal(answer.text, "这句话想捎给哪个项目的哪位？");
  assert.deepEqual(f.assistant.state(viewer.id).works!.map(w => w.title), ["保留这份。"]);
  assert.deepEqual([f.reads, f.sends], [[], []]);
});
