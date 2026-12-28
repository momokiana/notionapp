import assert from "node:assert/strict";
import test from "node:test";
import { response, commit, finish, fixture, grant, plan, draftResponse, isDraftWriter, tool, viewer } from "./commitment-fixture.ts";
import { proposal } from "../src/assistant/owner-tools.ts";

const quote = "先分离读取与写入，再对照两条路径的实际结果";
const options = "1. 分批导入\n2. " + quote + "\n私人备忘别忘了带伞。";
const instruction = "按你刚才说的第二种给档案拟一稿";
const body = "请先分离读写，再对照两条路径的实际结果。";
const ref = "档案";
type Fixture = ReturnType<typeof fixture>;

async function suggest(f: Fixture) {
  f.enqueue(response(options));
  const answer = await f.send("提两个重构思路，先别发。");
  assert.equal(answer.text, options);
  assert.equal(answer.replyOrigin, "conversation");
  return { id: answer.id, index: 2 };
}

async function draft(f: Fixture, reference: { id: string; index: number } | { id: string; quote: string }) {
  f.enqueue(plan({ work: { ref, instruction, reference } }), commit(), draftResponse(body), finish());
  const answer = await f.send(instruction);
  assert.equal(f.draft()?.text, body, answer.text);
  assert.equal(f.draft()?.state, "pending");
  assert.equal(f.pending(), 0);
  assert.deepEqual(f.sends, []);
}

test("one conversation across ordinary chat, an errand, a later discussion, and isolated drafting", async t => {
  const f = fixture(t);
  const reference = await suggest(f);
  assert.equal(f.requests.length, 1);
  await f.schedule("提醒我取围巾", { life: [{ op: "todo", text: "取围巾" }] });
  assert.deepEqual(f.assistant.state().affairs?.map(a => a.text), ["取围巾"]);
  f.advance(2 * 86_400_000);
  const index = f.requests.length;
  f.enqueue(tool("recall_conversation", { id: reference.id, index: 2 }));
  const recalled = await f.send("等会，先讨论。第二个是什么？");
  assert.equal(recalled.replyOrigin, "quotation");
  assert.equal(recalled.text, "我当时说的是「" + quote + "」。");
  const prompt = String(f.requests[index]!.messages[0]!.content);
  assert.ok(prompt.replace(/\\+n/g, "\n").includes(options) && prompt.includes("提两个重构思路") && prompt.includes(reference.id));
  assert.match(prompt, /"optionCount":2/);
  assert.deepEqual(f.reads, []);
  assert.equal(f.draft(), undefined);
  await draft(f, reference);
  const writer = f.requests.find(isDraftWriter)!;
  assert.deepEqual(JSON.parse(String(writer.messages[0]!.content)), {
    request: "核对草案", reply: "已核对两个版本。", instruction, suggestion: quote, suggestionIndex: 2,
  });
  assert.doesNotMatch(JSON.stringify(writer), /分批导入|带伞|取围巾/);
  assert.match(JSON.stringify(f.requests.at(-1)!.messages), /pending/);
  await f.assistant.decide(f.draft()!.id, "confirm", viewer.id);
  assert.deepEqual(f.sends.map(s => s.input), [body]);
});

test("conversation search recovers the second suggestion without creating a draft or performing a host read", async t => {
  const f = fixture(t);
  const reference = await suggest(f);
  for (let i = 0; i < 8; i++) {
    f.enqueue(response("聊点别的 " + i));
    await f.send("今天读第 " + i + " 章");
  }
  const index = f.requests.length;
  f.enqueue(tool("search_conversation", { role: "assistant", query: "对照" }),
    tool("recall_conversation", { id: reference.id, quote }));
  const found = await f.send("之前聊过的第二种做法是什么？");
  assert.equal(found.replyOrigin, "quotation");
  assert.ok(found.text.includes(quote));
  assert.ok(!JSON.stringify(f.requests[index]!.messages).includes(quote));
  const retrieval = JSON.stringify(f.requests[index + 1]!.messages);
  assert.ok(retrieval.includes(reference.id) && retrieval.replace(/\\+n/g, "\n").includes(options));
  assert.deepEqual(f.reads, []);
  f.enqueue(tool("search_conversation", { query: "重构思路" }), response("行，我们继续。"));
  await f.send("记着这个建议，之后再说。");
  assert.ok(!JSON.stringify(f.requests[index + 2]!.messages).includes(found.text), "a citation must not create a duplicate suggestion");
  assert.ok(JSON.stringify(f.requests[index + 3]!.messages).replace(/\\+n/g, "\n").includes(options));
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.sends, []);
});

test("Astra can locate an old suggestion by the owner's words, reference one span and draft in the same turn", async t => {
  const f = fixture(t);
  const reference = await suggest(f);
  for (let i = 0; i < 7; i++) {
    f.enqueue(response("再聊聊灯塔 " + i));
    await f.send("换个话题 " + i);
  }
  const index = f.requests.length;
  f.enqueue(tool("search_conversation", { query: "重构思路" }));
  await draft(f, {id: reference.id, quote});
  assert.ok(!JSON.stringify(f.requests[index]!.messages).replace(/\\+n/g, "\n").includes(options));
  assert.ok(JSON.stringify(f.requests[index + 1]!.messages).replace(/\\+n/g, "\n").includes(options));
  const writer = f.requests.find(isDraftWriter)!;
  assert.ok(JSON.stringify(writer).includes(quote));
  assert.doesNotMatch(JSON.stringify(writer), /分批导入|带伞|灯塔/);
});

test("history does not qualify as a literal outgoing message or as the owner's drafting instruction", async t => {
  const f = fixture(t);
  const reference = await suggest(f);
  for (const work of [
    { ref, message: quote }, { ref, instruction: quote },
    { ref, instruction, reference: { id: reference.id, quote: "伪造的内容" } },
    { ref, instruction, reference: { ...reference, id: "unknown" } },
  ]) {
    f.enqueue(plan({ work }), commit(), finish());
    await f.send(instruction);
    assert.equal(f.draft(), undefined);
  }
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.sends, []);
  assert.equal(proposal({ work: { ref, message: "按第二种", reference } }), undefined);
  assert.equal(proposal({ work: { ref, reference } }), undefined);
  assert.equal(proposal({ revision: { target: "x", message: "照旧", reference } }), undefined);
  assert.equal(proposal({ work: { ref, instruction, reference: { ...reference, certified: true } } }), undefined);
});

test("the alternate suggestion can revise a pending version, never reuse its old approval or send automatically", async t => {
  const f = fixture(t);
  const reference = await suggest(f);
  await f.schedule("捎一句“请先评估”", { work: { ref, message: "请先评估" } });
  const target = f.draft()!.id;
  const revised = "改用第二个，写进这份草稿";
  f.enqueue(plan({ revision: { target, instruction: revised, reference } }), commit(), draftResponse(body), finish());
  const result = await f.send(revised);
  assert.equal(f.draft()?.text, body, result.text);
  const writer = f.requests.find(isDraftWriter)!;
  assert.deepEqual(JSON.parse(String(writer.messages[0]!.content)), {
    draft: "请先评估", instruction: revised, suggestion: quote, suggestionIndex: 2,
  });
  assert.notEqual(f.draft()?.id, target);
  await assert.rejects(f.assistant.decide(target, "confirm", viewer.id));
  assert.deepEqual(f.sends, []);
});

for (const stage of ["pending", "paused", "confirming"] as const) {
  test("an earlier suggestion's disclosed grant stays fenced through " + stage, async t => {
    const f = fixture(t);
    const other = { ...f.agent, key: "demo/runtime:other", sessionKey: "other", title: "印刷" };
    f.agents.push(other);
    const g = grant(f.assistant, other);
    const revoke = () => f.assistant.permissions.change(viewer.id, {
      op: "revoke", confirmed: true, previous: g.version, agent: other.key, session: other.sessionKey,
    });
    const reference = await suggest(f);
    await draft(f, reference);
    const card = f.draft()!.id;
    if (stage === "paused") {
      await f.control("先别发", "pause");
      assert.equal(f.draft()?.held, true);
    }
    if (stage === "confirming") f.onRead(() => { revoke(); });
    else revoke();
    if (stage !== "paused") await f.assistant.decide(card, "confirm", viewer.id);
    grant(f.assistant, other);
    const index = f.requests.length;
    const speech = "换个话题吧。";
    f.enqueue(response(speech));
    await f.send("聊点新的");
    const request = JSON.stringify(f.requests[index]);
    assert.ok(!request.includes(quote) && !request.includes(body));
    assert.notEqual(f.draft()?.state, "pending");
    assert.ok(!f.draft()?.held);
    assert.deepEqual(f.sends, []);
  });
}

test("a suggestion can start an empty session, but cannot invent a missing answer to an existing turn", async t => {
  const f = fixture(t);
  const reference = await suggest(f);
  f.events.pop();
  f.enqueue(plan({ work: { ref, instruction, reference } }), commit(), finish());
  await f.send(instruction);
  assert.equal(f.draft(), undefined);
  assert.ok(!f.requests.some(isDraftWriter));
  const other = fixture(t);
  const ref2 = await suggest(other);
  other.events.length = 0;
  await draft(other, ref2);
  assert.equal(other.draft()?.after, null);
  const writer = other.requests.find(isDraftWriter)!;
  assert.deepEqual(JSON.parse(String(writer.messages[0]!.content)), { instruction, suggestion: quote, suggestionIndex: 2 });
});

for (const played of ["complete", "partial", "unplayed", "aborted", "late"] as const) {
  test("only the exact committed voice line enters the next text exchange · " + played, async t => {
    const f = fixture(t, []);
    const call = { deviceId: viewer.id };
    const spoken = "一个叫稻香洲，另一个叫镜潮岬。";
    f.enqueue(response(spoken));
    const controller = new AbortController();
    const text = await f.assistant.speakTurn("给我起两个虚构地名", {
      turnId: "one", call, deferRecord: true, signal: controller.signal,
    });
    assert.equal(text, spoken);
    if (played === "aborted") controller.abort();
    if (played === "partial" || played === "late") f.assistant.voiceLine("assistant", "一个叫稻香洲…", "one", call);
    if (played !== "unplayed" && played !== "partial") f.assistant.voiceLine("assistant", spoken, "one", call);
    f.enqueue(response("我想想。"));
    await f.send("第二个叫什么？");
    assert.equal(f.requests.length, 2);
    const input = JSON.stringify(f.requests[1]!.messages);
    assert.equal(input.includes("镜潮岬"), played === "complete");
    assert.equal(input.includes("虚构地名"), played === "complete");
  });
}
