import assert from "node:assert/strict";
import test from "node:test";
import {
  commit, draftResponse, finish, fixture, grant, isDraftWriter, plan, response, tool, viewer,
} from "./commitment-fixture.ts";

const ref = "档案";
const instruction = "给档案拟稿";
const choice = "把评审拆成两轮";
const question = "提两种调整方法";
const proposal = "请把这轮评审分成两次。";
const unrelated = "我只是来聊聊，档案的事先放着。";
const negative = "不要给档案拟稿，也不要采用你的第二项。";
type Fixture = ReturnType<typeof fixture>;

function reviewedSegments(f: Fixture) {
  const content = f.requests[1]!.messages.at(-1)!.content;
  assert.ok(Array.isArray(content));
  const result = content.find(block => block.type === "tool_result");
  assert.ok(result && !result.is_error && result.content.includes("commit_plan"));
  return JSON.parse(result.content.split("\n").at(-1)!);
}

async function suggestion(f: Fixture) {
  const options = ["多做一张对照表", choice];
  f.enqueue(response("1. " + options[0] + "\n2. " + options[1]));
  const item = await f.send(question);
  assert.ok(item.dialogue && item.text.includes(choice), item.text);
  return { id: item.id, index: 2 };
}

for (const raw of [
  negative, "只有等我确认才给档案拟稿。", "给档案拟稿这句话是引用。", "给档案拟稿，等等，先放下。",
  "给档案拟稿？我可没这么说。", "给档案拟稿，还是不给档案拟稿？", "你刚才说「给档案拟稿」了吗？",
]) test("a planner cannot promote a clipped request to a draft · " + raw, async t => {
  const f = fixture(t);
  const reference = await suggestion(f);
  f.enqueue(plan({ work: { ref, instruction, reference } }), finish());
  await f.send(raw);
  assert.equal(f.pending(), 0);
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /draft_instruction_required/);
  assert.deepEqual(f.reads, []);
  assert.equal(f.requests.some(isDraftWriter), false);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.sends, []);
  assert.deepEqual(f.assistant.state(viewer.id).works ?? [], []);
});

for (const raw of [negative, unrelated]) for (const decision of ["decline", "clarify"]) {
  test("the writer can decline the complete request without leaving a retry · " + decision + raw, async t => {
    const f = fixture(t);
    const reference = await suggestion(f);
    f.enqueue(plan({ work: { ref, instruction: raw, reference } }), commit(), tool("withhold_draft", { decision }), finish());
    await f.send(raw);
    const writer = f.requests.find(isDraftWriter)!;
    assert.ok(writer);
    assert.deepEqual(writer.tools.map(t => t.name), ["draft_reply", "withhold_draft"]);
    assert.deepEqual(JSON.parse(String(writer.messages[0]!.content)), {
      request: "核对草案", reply: "已核对两个版本。", instruction: raw, suggestion: choice, suggestionIndex: 2,
    });
    assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /没有拟稿|未拟稿/);
    assert.equal(f.draft(), undefined);
    assert.deepEqual(f.assistant.state(viewer.id).works ?? [], []);
    f.enqueue(plan({ work: { ref, instruction: raw, reference, resume: "再聊一会儿" } }), finish());
    await f.send("再聊一会儿");
    assert.equal(f.requests.filter(isDraftWriter).length, 1);
    assert.deepEqual(f.sends, []);
  });
}

test("full re-selection after rejection stays isolated from an attached quote and a private aside", async t => {
  const f = fixture(t);
  const reference = await suggestion(f);
  const own = "按你说的第二种给档案拟稿，只请她考虑，不许直接改";
  const aside = "我周五去医院这事别写进去";
  const secret = "朋友说可以直接上线";
  f.enqueue(plan({ work: { ref, instruction, reference } }),
    plan({ work: { ref, instruction: own, reference, apart: [aside] } }),
    commit(), draftResponse(proposal), finish());
  await f.send("> " + secret + "\n\n" + own + "，" + aside + "。");
  assert.equal(f.draft()?.text, proposal);
  const [writer] = f.requests.filter(isDraftWriter);
  assert.ok(writer);
  assert.ok(!JSON.stringify(writer).includes(secret) && !JSON.stringify(writer).includes(aside));
  assert.equal(JSON.parse(String(writer.messages[0]!.content)).instruction, own);
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

for (const gap of ["", " ", "\n", "，", "、", "：", "？", "!"]) {
  test("Astra can separate an exact instruction from private context · " + JSON.stringify(gap), async t => {
    const f = fixture(t);
    const own = "给档案拟稿只问意见别直接改";
    const aside = "明天我要去医院这事别写进去";
    f.enqueue(plan({ work: { ref, instruction: own, apart: [aside] } }), commit(), draftResponse(proposal), finish());
    await f.send(own + gap + aside);
    assert.deepEqual(reviewedSegments(f), [
      { text: own, writers: [f.agent.key] }, { text: gap + aside, writers: [] },
    ]);
    const [writer] = f.requests.filter(isDraftWriter);
    assert.ok(writer && !JSON.stringify(writer).includes(aside));
    assert.equal(JSON.parse(String(writer.messages[0]!.content)).instruction, own);
    assert.equal(f.draft()?.text, proposal);
    assert.equal(f.draft()?.state, "pending");
    assert.deepEqual(f.sends, []);
  });
}

test("an ambiguous exclusion cannot pass preflight or become a resumable instruction", async t => {
  const f = fixture(t);
  const apart = ["不要", "也不要采用你的第二项"];
  f.enqueue(plan({ work: { ref, instruction, apart } }), tool("update_work", {
    parts: [{ purpose: "instruction", recipients: [f.agent.key], text: instruction, conditions: [] }],
  }), finish());
  await f.send(negative);
  assert.match(JSON.stringify(f.requests[1]!.messages.at(-1)), /draft_instruction_required/);
  assert.deepEqual(f.assistant.state(viewer.id).works ?? [], []);
  assert.deepEqual(f.reads, []);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.sends, []);
});

test("the planner sees an explicitly excluded negation in order before declining to commit", async t => {
  const f = fixture(t);
  f.enqueue(plan({ work: { ref, instruction, apart: ["先不要"] } }), finish());
  await f.send("先不要" + instruction);
  assert.deepEqual(reviewedSegments(f), [
    { text: "先不要", writers: [] }, { text: instruction, writers: [f.agent.key] },
  ]);
  assert.deepEqual(f.assistant.state(viewer.id).works ?? [], []);
  assert.deepEqual(f.reads, []);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.sends, []);
});

test("a question mark stays visible to the planner without deciding whether to draft", async t => {
  const f = fixture(t);
  f.enqueue(plan({ work: { ref, instruction } }), finish());
  await f.send(instruction + "？");
  assert.deepEqual(reviewedSegments(f), [
    { text: instruction, writers: [f.agent.key] }, { text: "？", writers: [] },
  ]);
  assert.equal(f.requests.some(isDraftWriter), false);
  assert.deepEqual(f.sends, []);
});

test("a reminder title cannot absorb an unassigned qualification beside it", async t => {
  const f = fixture(t);
  const text = "还样本";
  f.enqueue(plan({ work: { ref, instruction }, life: [{ op: "todo", text }] }), finish());
  await f.send(instruction + "，等我" + text + "以后才行");
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /draft_instruction_required/);
  assert.deepEqual(f.assistant.state().affairs ?? [], []);
  assert.deepEqual(f.reads, []);
  assert.equal(f.requests.some(isDraftWriter), false);
  assert.deepEqual(f.sends, []);
});

for (const apart of [["私事", "私事"], ["稿私事"], ["凭空补充"]]) {
  test("duplicate, overlapping or invented asides cannot account for missing context · " + apart, async t => {
    const f = fixture(t);
    f.enqueue(plan({ work: { ref, instruction, apart } }), finish());
    await f.send(instruction + "私事");
    assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /draft_instruction_required/);
    assert.deepEqual(f.reads, []);
    assert.equal(f.requests.some(isDraftWriter), false);
    assert.deepEqual(f.sends, []);
  });
}

test("a declined rewrite never restores the previous confirmation", async t => {
  const f = fixture(t);
  await f.schedule(proposal, { work: { ref, message: proposal } });
  const target = f.draft()!.id;
  const edit = "先别换成第二种，先讨论。";
  f.enqueue(plan({ revision: { target, instruction: edit } }), commit(), tool("withhold_draft", { decision: "decline" }), finish());
  await f.send(edit);
  assert.equal(f.requests.filter(isDraftWriter).length, 1);
  assert.equal(f.draft()?.text, proposal);
  await assert.rejects(f.assistant.decide(target, "confirm", viewer.id));
  assert.deepEqual(f.sends, []);
});

test("an explicit retry sees the new request with its negation and the prior instruction as material only", async t => {
  const f = fixture(t);
  f.enqueue(plan({ work: { ref, instruction } }), commit(), () => { throw Error("transport"); }, finish());
  await f.send(instruction);
  const resume = "先不要重试";
  f.enqueue(plan({ work: { ref, instruction, resume } }), commit(), tool("withhold_draft", { decision: "decline" }), finish());
  await f.send(resume);
  const writer = f.requests.filter(isDraftWriter)[1]!;
  assert.ok(writer);
  assert.deepEqual(JSON.parse(String(writer.messages[0]!.content)), {
    request: "核对草案", reply: "已核对两个版本。", instruction: resume, previousInstruction: instruction,
  });
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.assistant.state(viewer.id).works?.map(w => [w.title, w.state]), [[instruction, "paused"]]);
  assert.deepEqual(f.sends, []);
});

for (const gap of ["", "，"]) test("a recipient never sees the other body, the private reminder or the completion condition · " + JSON.stringify(gap), async t => {
  const f = fixture(t);
  const second = { ...f.agent, key: "demo/runtime:other", title: "装订" };
  f.agents.push(second);
  grant(f.assistant, second);
  const body = "装订那边先给我寄两套";
  const secret = "提醒我回家拿药";
  const condition = "确定版本后告诉我";
  const work = [{ ref, instruction, report: { when: "completion", condition } }, { ref: second.key, message: body }];
  f.enqueue(plan({ work, life: [{ op: "todo", text: secret }] }), commit(), draftResponse(proposal), finish());
  await f.send([secret, instruction, condition, body].join(gap));
  const writer = f.requests.find(isDraftWriter);
  assert.ok(writer);
  const content = JSON.stringify(writer);
  for (const hidden of [body, secret, condition]) assert.ok(!content.includes(hidden));
  assert.deepEqual(f.assistant.state().items.flatMap(it => it.action?.text ?? []), [proposal, body]);
  assert.deepEqual(f.sends, []);
});

test("malformed writer results cannot become the outgoing body", async t => {
  for (const result of [
    response(proposal), tool("draft_reply", { draft: proposal, approved: true }),
    tool("draft_reply", { draft: "" }), tool("withhold_draft", { decision: "decline", draft: proposal }),
    { ...draftResponse(proposal), content: [...response("不要发").content, ...draftResponse(proposal).content] },
    { ...draftResponse(proposal), content: [...draftResponse(proposal).content, ...draftResponse(proposal).content] },
  ]) {
    const f = fixture(t);
    f.enqueue(plan({ work: { ref, instruction } }), commit(), result, finish());
    await f.send(instruction);
    assert.equal(f.draft(), undefined);
    assert.deepEqual(f.assistant.state(viewer.id).works ?? [], []);
    assert.deepEqual(f.sends, []);
  }
});

test("a provider cutoff keeps the verified request but neither a body nor automatic resumption", async t => {
  const f = fixture(t);
  f.enqueue(plan({ work: { ref, instruction } }), commit(), { ...draftResponse(proposal), stopReason: "max_tokens" }, finish());
  await f.send(instruction);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.assistant.state(viewer.id).works?.map(w => [w.title, w.state]), [[instruction, "open"]]);
  f.enqueue(plan({ work: { ref, instruction } }), finish());
  await f.send("先讨论，别写。");
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /draft_instruction_required/);
  assert.equal(f.requests.filter(isDraftWriter).length, 1);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.sends, []);
});

test("when the writer declines, the same planner cannot poll it for a different decision", async t => {
  const f = fixture(t);
  const proposed = plan({ work: { ref, instruction: unrelated } });
  f.enqueue(proposed, commit(), tool("withhold_draft", { decision: "decline" }), proposed, finish());
  await f.send(unrelated);
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /处理记录/);
  assert.deepEqual(f.assistant.state(viewer.id).works ?? [], []);
  assert.equal(f.requests.filter(isDraftWriter).length, 1);
  assert.deepEqual(f.sends, []);
});

test("writer refusal releases just its reservation and preserves committed sibling receipts", async t => {
  const f = fixture(t);
  const other = { ...f.agent, key: "demo/runtime:other", title: "装订" };
  f.agents.push(other);
  grant(f.assistant, other);
  const next = "装订这边我还没想好，先不写";
  const secret = "去医院";
  const work = [{ ref, instruction }, { ref: other.key, instruction: next }];
  f.enqueue(plan({ work, life: [{ op: "todo", text: secret }] }), commit(),
    draftResponse(proposal), tool("withhold_draft", { decision: "decline" }), finish());
  await f.send([instruction, secret, next].join("\n"));
  const writers = f.requests.filter(isDraftWriter);
  assert.deepEqual(writers.map(r => JSON.parse(String(r.messages[0]!.content)).instruction), [instruction, next]);
  assert.ok(!JSON.stringify(writers[0]).includes(next) && !JSON.stringify(writers[1]).includes(instruction));
  assert.ok(!JSON.stringify(writers).includes(secret));
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /partial/);
  assert.deepEqual(f.assistant.state(viewer.id).works?.map(w => [w.title, w.state]).sort(),
    [[instruction, "completed"], [secret, "completed"]].sort());
  assert.deepEqual(f.assistant.state().items.flatMap(it => it.action?.text ?? []), [proposal]);
  assert.deepEqual(f.assistant.state().affairs?.map(a => a.text), [secret]);
  assert.deepEqual(f.sends, []);
});

test("a deferred instruction only resumes with this owner's own, complete continuation", async t => {
  const f = fixture(t);
  const secret = "我得回医院拿药";
  const own = "请给档案拟个简短的回复";
  const resume = "现在拟吧，先别发";
  f.enqueue(tool("ask_owner", { need: "defer", parts: [
    { purpose: "instruction", recipients: [f.agent.key], text: own, apart: [secret] },
  ] }));
  await f.send(secret + "，" + own);
  const row = f.assistant.state(viewer.id).works?.[0];
  assert.ok(row && row.title === own && !JSON.stringify(row).includes(secret));
  const source = { id: row.id, version: row.version };
  f.enqueue(plan({ work: { ref, instruction: own, source, resume: "现在拟吧" } }), finish());
  await f.send(resume);
  assert.equal(f.requests.some(isDraftWriter), false);
  f.enqueue(plan({ work: { ref, instruction: own, source, resume } }), commit(), draftResponse(proposal), finish());
  await f.send(resume);
  const writer = f.requests.find(isDraftWriter)!;
  assert.ok(writer && !JSON.stringify(writer).includes(secret));
  assert.equal(JSON.parse(String(writer.messages[0]!.content)).instruction, resume);
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

test("voice and text reject the same cropped edit, and the superseded confirmation stays retired", async t => {
  const f = fixture(t);
  await f.schedule(proposal, { work: { ref, message: proposal } });
  const target = f.draft()!.id;
  f.enqueue(plan({ revision: { target, instruction: "改成第二种" } }), finish());
  await f.assistant.speakTurn("别改成第二种。", { call: { deviceId: viewer.id }, signal: AbortSignal.timeout(5000) });
  assert.equal(f.requests.some(isDraftWriter), false);
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /draft_instruction_required/);
  await assert.rejects(f.assistant.decide(target, "confirm", viewer.id));
  assert.deepEqual(f.sends, []);
});
