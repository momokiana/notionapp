import assert from "node:assert/strict";
import { setImmediate } from "node:timers/promises";
import test from "node:test";
import { response, commit, finish, fixture, plan, draftResponse, time, tool, viewer } from "./commitment-fixture.ts";

const first = "镜桥镇", second = "松沙亭";
const suggested = "我会选\n1. " + first + "\n2. " + second;
const original = "起两个镇名";
const instruction = "按你说的第二个名字给档案拟一份说明";

async function prepare(f: ReturnType<typeof fixture>) {
  f.enqueue(response(suggested));
  const item = await f.send(original);
  assert.ok(item.dialogue?.version);
  assert.equal(item.dialogue.purpose, "company");
  return { id: item.id, version: item.dialogue.version };
}

for (const when of ["pending", "paused", "confirming", "confirmed"] as const) {
  test("a retracted source fences only unsubmitted drafts · " + when, async t => {
    const f = fixture(t);
    const correction = await prepare(f);
    const reference = { id: correction.id, index: 2 };
    const outgoing = "备选镇名是" + second + "。";
    f.enqueue(plan({ work: { ref: f.agent.key, instruction, reference } }), commit(), draftResponse(outgoing), finish());
    await f.send(instruction);
    const target = f.draft()!.id;
    assert.equal(f.draft()?.text, outgoing);
    if (when === "paused") await f.control("暂停。", "pause");
    const fix = () => f.assistant.excludeReply(viewer.id, correction);
    if (when === "confirming") {
      f.onRead(fix);
      await f.assistant.decide(target, "confirm", viewer.id);
    } else {
      if (when === "confirmed") await f.assistant.decide(target, "confirm", viewer.id);
      fix();
    }
    assert.equal(f.assistant.state().items.find(i => i.id === correction.id)?.dialogue?.excluded, true);
    assert.equal(f.assistant.playbackText(correction.id), undefined);
    assert.throws(fix, /变化/);
    assert.equal(f.draft()?.state, when === "confirmed" ? "done" : "expired");
    assert.ok(!f.draft()?.held);
    if (when === "pending") await f.assistant.decide(target, "confirm", viewer.id);
    assert.deepEqual(f.sends.map(s => s.input), when === "confirmed" ? [outgoing] : []);
    const index = f.requests.length;
    f.enqueue(tool("search_conversation", { query: second }), tool("recall_conversation", reference), finish());
    const result = await f.send("刚才你说的第二个呢？");
    assert.ok(!result.text.includes(second));
    assert.ok(!JSON.stringify(f.requests[index]!.messages).replace(/\\+n/g, "\n").includes(suggested));
    assert.ok(!JSON.stringify(f.requests[index + 1]!.messages).replace(/\\+n/g, "\n").includes(suggested));
  });
}

test("version and actor are required; another suggestion and the user's own question remain available", async t => {
  const f = fixture(t);
  const correction = await prepare(f);
  const unrelated = "我还想给花园起个名字。";
  f.enqueue(response("可以叫月笼院。"));
  const garden = await f.send(unrelated);
  assert.throws(() => f.assistant.excludeReply(viewer.id, { ...correction, version: garden.dialogue!.version }));
  assert.throws(() => f.assistant.excludeReply("unknown", correction));
  assert.equal(f.assistant.playbackText(correction.id), suggested);
  f.assistant.excludeReply(viewer.id, correction);
  assert.equal(f.assistant.playbackText(garden.id), garden.text);
  const index = f.requests.length;
  f.enqueue(tool("search_conversation", { query: original }), tool("search_conversation", { query: "花园" }),
    tool("recall_conversation", { id: garden.id, quote: "月笼院" }));
  const answer = await f.send("花园的名字？");
  const messages = JSON.stringify(f.requests[index]!.messages);
  assert.ok(messages.includes(original) && messages.includes(unrelated) && !messages.includes(second));
  assert.ok(!JSON.stringify(f.requests[index + 1]!.messages.at(-1)).includes("月笼院"));
  assert.equal(answer.text, "我当时说的是「月笼院」。");
});

test("correction interrupts a model that saw the answer even if the transport ignores cancellation", async t => {
  const f = fixture(t);
  const correction = await prepare(f);
  let resolve!: (step: ReturnType<typeof tool>) => void;
  const pending = new Promise<ReturnType<typeof tool>>(ok => { resolve = ok; });
  f.enqueue(tool("search_conversation"), req => {
    assert.ok(JSON.stringify(req.messages).replace(/\\+n/g, "\n").includes(suggested));
    return pending;
  });
  f.assistant.say("按刚才那个设个一分钟后的提醒", viewer);
  await setImmediate();
  assert.ok(f.assistant.state(viewer.id).activeQuestion);
  f.assistant.excludeReply(viewer.id, correction);
  resolve(tool("set_reminder", { text: "刚才那个", in_minutes: 1 }));
  await setImmediate();
  assert.equal(f.assistant.state(viewer.id).activeQuestion, undefined);
  assert.deepEqual(f.assistant.state().reminders, []);
  assert.deepEqual(f.sends, []);
  assert.equal(f.pending(), 0);
});

test("a late voice transcript cannot restore an excluded utterance or reopen its citation", async t => {
  const f = fixture(t, []);
  const call = { deviceId: viewer.id };
  f.enqueue(response(suggested));
  await f.assistant.speakTurn(original, { turnId: "one", call, signal: AbortSignal.timeout(5000) });
  const item = f.assistant.state().items.at(-1)!;
  assert.equal(item.text, suggested);
  f.assistant.excludeReply(viewer.id, { id: item.id, version: item.dialogue!.version });
  for (const say of [suggested, "不一样的文本", suggested])
    f.assistant.voiceLine("assistant", say, "one", call);
  assert.equal(f.assistant.state().items.at(-1)?.dialogue?.excluded, true);
  assert.equal(f.assistant.playbackText(item.id), undefined);
  f.enqueue(tool("recall_conversation", { id: item.id, index: 2 }), finish());
  const answer = await f.send("另一个呢？");
  assert.ok(!answer.text.includes(second) && !JSON.stringify(f.requests[1]).includes(second));
});

for (const why of ["quoted question", "pruned after revocation", "context reset"] as const) {
  test("a published passage remains correctable without a searchable pair · " + why, async t => {
    const f = fixture(t);
    const tablet = f.store.createDevice({ name: "tablet", kind: "viewer" }).device;
    f.enqueue(response(suggested));
    const item = await f.send(why === "quoted question" ? "> 爱弥斯：旧话\n\n" + original : original);
    assert.equal(item.dialogue?.deviceId, viewer.id);
    const correction = { id: item.id, version: item.dialogue!.version };
    if (why === "pruned after revocation") f.revoke();
    if (why === "context reset") f.assistant.setModelRuntime(undefined);
    assert.deepEqual(f.store.getSetting("assistantConversationIndex") ?? [], []);
    assert.throws(() => f.assistant.excludeReply(tablet.id, correction), /设备/);
    assert.equal(f.assistant.playbackText(item.id), suggested);
    f.assistant.excludeReply(viewer.id, correction);
    assert.equal(f.assistant.playbackText(item.id), undefined);
    assert.equal(f.assistant.state(viewer.id).items.find(r => r.id === item.id)?.dialogue?.excluded, true);
    assert.throws(() => f.assistant.excludeReply(viewer.id, correction), /变化/);
  });
}

for (const via of ["text", "voice"] as const) {
  test("a verified option and a reminder are both delivered; correction follows the original passage · " + via, async t => {
    const f = fixture(t, []);
    const source = await prepare(f);
    const cite = () => tool("recall_conversation", { id: source.id, index: 2 });
    f.enqueue(cite());
    const alone = await f.send("你刚说的第二个呢？");
    assert.equal(alone.dialogue?.quotationOf, source.id);
    assert.equal(alone.replyOrigin, "quotation");
    const line = "下午五点提醒我拿薄荷叶，顺便再说一下第二个镇名。";
    f.enqueue(plan({ life: [{ op: "reminder", text: "拿薄荷叶", at: time(17) }] }), commit(), cite());
    const spoken = via === "voice" ?
      await f.assistant.speakTurn(line, { turnId: "two", call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000) }) :
      (await f.send(line)).text;
    const item = f.assistant.state().items.at(-1)!;
    assert.equal(item.text, spoken);
    assert.equal(item.dialogue?.quotationOf, source.id);
    const receipt = item.text.slice(0, item.dialogue!.start! - 1);
    assert.match(receipt, /17:00.*拿薄荷叶/);
    assert.equal(item.text.slice(item.dialogue!.start), alone.text);
    assert.ok(alone.text.includes(second) && !receipt.includes(second));
    assert.equal(f.assistant.state().affairs?.length, 1);
    f.assistant.excludeReply(viewer.id, via === "voice" ? { ...source, id: item.id } : source);
    for (const { id } of [source, alone, item]) {
      const row = f.assistant.state().items.find(i => i.id === id)!;
      assert.ok(row.dialogue?.excluded);
      assert.equal(f.assistant.playbackText(id, row.text), undefined);
    }
    assert.equal(f.assistant.playbackText(item.id), receipt);
    assert.equal(f.assistant.playbackText(item.id, receipt), receipt);
    assert.equal(f.assistant.state().affairs?.length, 1);
    f.enqueue(tool("search_conversation"), finish());
    await f.send("刚提到哪个名字？");
    assert.ok(!JSON.stringify(f.requests.at(-1)!.messages).includes(second));
  });
}

test("an interrupted quotation cannot be restored by the playback acknowledgement after correction", async t => {
  const f = fixture(t, []);
  const source = await prepare(f);
  const call = { deviceId: viewer.id };
  let stops = 0;
  f.enqueue(tool("recall_conversation", { id: source.id, index: 2 }));
  const line = await f.assistant.speakTurn("第二个镇名呢？", {
    turnId: "recalled", call, signal: AbortSignal.timeout(5000), deferRecord: true, onWithdraw: () => stops++,
  });
  assert.ok(line.includes(second));
  f.assistant.excludeReply(viewer.id, source);
  assert.equal(stops, 1);
  f.assistant.voiceLine("assistant", line, "recalled", call);
  f.assistant.voiceLine("user", "换件事吧。", "another", call);
  f.assistant.voiceLine("assistant", line.slice(0, -1) + "…", "recalled", call);
  assert.ok(!f.assistant.state().items.some(item => item.id === "v-assistant-recalled"));
  assert.ok(!f.assistant.state().items.some(item => item.text === line));
});

test("a mood tag and whitespace inside an exact quote or a receipt cannot shift the speech boundary", async t => {
  const f = fixture(t, []);
  const option = "秋风  [mood:serious] 小站";
  const title = "打印  [mood:tease] 样张";
  f.enqueue(response("[mood:soft] 1. 星桥\n2. " + option));
  const source = await f.send(original);
  assert.equal(source.text, "1. 星桥\n2. " + option);
  f.enqueue(plan({ life: [{ op: "reminder", text: title, at: time(19) }] }), commit(),
    tool("recall_conversation", { id: source.id, index: 2 }));
  const answer = await f.send("今晚七点提醒我" + title + "。再说一遍第二个名字。");
  const point = answer.dialogue!.start!;
  assert.ok(answer.text.slice(0, point).includes(title));
  assert.equal(answer.text.slice(point), "我当时说的是「" + option + "」。");
  f.assistant.excludeReply(viewer.id, { id: answer.id, version: answer.dialogue!.version });
  assert.equal(f.assistant.playbackText(answer.id), answer.text.slice(0, point).trim());
});
