import assert from "node:assert/strict";
import test from "node:test";
import { commit, finish, fixture, plan, draftResponse, isDraftWriter, response, tool, viewer, showExecution, showSuggestion, suggestionRef } from "./commitment-fixture.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { setup, call, admin, grant } from "./owner-fixture.ts";

const text = "请保留这份封样。";
const query = "她那边收到没？";
const actor = "档案";
const falsehood = "我已把封样发出去了，她说马上处理。";
const review = "看看她的回复，一起讨论要不要再等等。";
const read = (key: string) => tool("review_projects", { ref: key });
const inspected = (request: LlmRequest) => JSON.stringify(request.messages);

for (const output of ["events", "committed", "neither"] as const)
  test("a prepared suggestion is never appended to a different publication · " + output, async t => {
    const f = fixture(t);
    f.enqueue(read(f.agent.key), tool("recommend", { source: 1, excerpt: "已核对两个版本", advice: falsehood }));
    if (output === "committed") f.enqueue(plan({ life: [{ op: "todo", text: "买毛巾" }] }), commit());
    f.enqueue(req => {
      assert.ok(suggestionRef(req));
      return tool("finish_turn", { sources: output === "events" ? [1] : [] });
    });
    const answer = await f.send(review + " 另记待办买毛巾。");
    assert.ok(!answer.text.includes(falsehood) && !answer.dialogue);
    assert.equal(answer.text.includes("已核对两个版本"), output === "events");
    assert.equal(answer.text.includes("买毛巾"), output === "committed");
    assert.ok(!JSON.stringify(f.requests).includes(falsehood));
    assert.equal(answer.replyOrigin, output === "neither" ? "unverified" : "records");
    assert.deepEqual(f.sends, []);
  });

for (const expanded of [false, true])
  test("a recommendation must reproduce a passage actually read · expanded " + expanded, async t => {
    const f = fixture(t);
    const event = f.events.at(-1)!;
    assert.equal(event.kind, "assistant_message");
    const tail = "第二份纸样中午之前才到";
    const advice = "等到中午再选一份。";
    event.text = "已核对两个版本。" + "花边".repeat(140) + tail;
    f.enqueue(read(f.agent.key));
    if (expanded) f.enqueue(tool("read_project_reply", { source: 1 }));
    f.enqueue(tool("recommend", { source: 1, excerpt: tail, advice }),
      expanded ? showSuggestion : finish());
    const answer = await f.send(review);
    assert.equal(answer.text.includes(tail), expanded);
    assert.equal(answer.text.includes(advice), expanded);
    assert.equal(answer.dialogue?.purpose, expanded ? "advice" : undefined);
    assert.equal(answer.sources?.[0]?.event, event.id);
    assert.ok(!JSON.stringify(f.requests).includes(advice));
    if (expanded) assert.ok(answer.text.indexOf(tail) < answer.dialogue!.start!);
  });

test("a suggestion cannot survive the version of its source or another turn", async t => {
  const f = fixture(t);
  let id = "";
  f.enqueue(read(f.agent.key), tool("recommend", { source: 1, excerpt: "已核对两个版本", advice: falsehood }),
    req => {
      id = suggestionRef(req);
      f.agent.updatedAt++;
      return tool("finish_turn", { materials: [id] });
    }, finish());
  const rejected = await f.send(review);
  assert.ok(id && !rejected.text.includes(falsehood) && !rejected.dialogue);
  f.enqueue(read(f.agent.key), tool("finish_turn", { materials: [id] }), finish());
  const next = await f.send(review);
  assert.ok(!next.text.includes(falsehood) && !next.dialogue);
  assert.ok(!JSON.stringify(f.requests).includes(falsehood));
});

test("a final answer does not trigger retries, implicit planning or a replay", async t => {
  const f = fixture(t);
  f.enqueue(response(falsehood));
  const reply = await f.send("给档案带句话，" + text);
  assert.equal(reply.replyOrigin, "conversation");
  assert.equal(reply.sources, undefined);
  assert.equal(f.draft(), undefined);
  assert.equal(f.requests.length, 1);
  f.enqueue(finish());
  assert.equal((await f.send(query)).replyOrigin, "unverified");
  assert.equal(f.requests.length, 2);
  f.enqueue(plan({ work: { ref: actor, message: text } }), commit(), response(falsehood));
  const answer = await f.send("给档案带句话，" + text);
  const start = answer.dialogue!.start!;
  assert.match(answer.text.slice(0, start), /确认后才发/);
  assert.ok(!answer.text.slice(0, start).includes(falsehood));
  assert.ok(answer.text.slice(start).includes(falsehood));
  assert.equal(f.requests.length, 5);
  assert.equal(f.assistant.state().items.filter(it => it.action).length, 1);
  assert.equal(f.draft()?.text, text);
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

test("a rejected tool cannot introduce a false premise or prevent a subsequent read", async t => {
  const f = fixture(t);
  await f.schedule(text, { work: { ref: actor, message: text } });
  const start = f.requests.length;
  f.enqueue(tool("finish_turn", { text: falsehood, send: true }),
    tool("read_execution", { target: f.draft()!.id, subject: actor }), finish());
  const reply = await f.send("档案那边收到没？");
  assert.equal(f.pending(), 0);
  assert.equal(reply.replyOrigin, "records");
  assert.match(reply.text, /等待你确认，尚未发送/);
  const retried = f.requests.slice(start);
  assert.equal(retried.length, 3);
  assert.match(inspected(retried[1]!), /未定义的参数/);
  assert.ok(retried.every(r => !inspected(r).includes(falsehood)));
  assert.deepEqual(f.sends, []);
});

test("a tool request cannot inject a spoken answer into the investigation", async t => {
  const f = fixture(t);
  await f.schedule(text, { work: { ref: actor, message: text } });
  const target = f.draft()!.id;
  const bad = tool("search_execution", { query: actor });
  bad.content.unshift({ type: "text", text: falsehood });
  const start = f.requests.length;
  f.enqueue(bad, tool("read_execution", { target, via: "context", subject: actor }), showExecution(target, { context: "她那边" }));
  const answer = await f.send(query);
  assert.equal(answer.replyOrigin, "records");
  assert.match(answer.text, /草稿等待你确认，尚未发送/);
  const requests = f.requests.slice(start);
  assert.equal(requests.length, 3);
  assert.ok(requests.every(r => !inspected(r).includes(falsehood)));
  assert.ok(!JSON.stringify(f.assistant.state().items).includes(falsehood));
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

for (const branch of ["advice", "wrong-source", "unavailable", "invalid"] as const)
  test("a free continuation cannot write its output into the working transcript · " + branch, async t => {
    const f = fixture(t);
    if (branch === "advice" || branch === "wrong-source") f.enqueue(read(f.agent.key));
    const continuation = branch === "invalid" ? tool("finish_turn", {text: falsehood, send: true}) :
      branch === "unavailable" ? plan({ life: [{ op: "todo", text: falsehood }] }) :
        tool("recommend", { source: branch === "advice" ? 1 : 100, excerpt: "已核对两个版本", advice: falsehood });
    f.enqueue(continuation, branch === "advice" ? showSuggestion : finish());
    const answer = await f.send(review);
    assert.ok(f.requests.every(r => !inspected(r).includes(falsehood)));
    if (branch === "advice") {
      // Even if Astra chooses a relevant project and then gives bad advice,
      // only the real source can be attributed to the original conversation.
      assert.equal(answer.dialogue?.purpose, "advice");
      const start = answer.dialogue!.start!;
      assert.ok(start > 0 && !answer.text.slice(0, start).includes(falsehood));
      assert.match(answer.text.slice(0, start), /已核对两个版本/);
      assert.ok(!JSON.stringify(answer.sources).includes(falsehood));
      assert.notEqual(answer.replyOrigin, "records");
      f.assistant.excludeReply(viewer.id, { id: answer.id, version: answer.dialogue!.version });
      const updated = f.assistant.state().items.find(i => i.id === answer.id)!;
      assert.equal(updated.dialogue?.excluded, true);
      assert.deepEqual(updated.sources, answer.sources);
    } else assert.ok(!answer.text.includes(falsehood));
    assert.equal(f.draft(), undefined);
    assert.deepEqual(f.sends, []);
    f.enqueue(tool("search_conversation"), finish());
    await f.send("还记得你说了什么吗？");
    assert.ok(f.requests.slice(-2).every(r => !inspected(r).includes(falsehood)));
  });

test("only a certified relationship to the same original turn can separate a previous reply from a new unsent draft", async t => {
  const f = fixture(t);
  const check = async (expected: boolean) => {
    f.enqueue(read(f.agent.key), finish());
    const answer = await f.send("她回了什么？");
    assert.equal(answer.text.includes("早于尚未发送的草稿"), expected, answer.text);
    const event = f.events.at(-1)!;
    assert.equal(answer.sources?.[0]?.event, event.id);
    assert.ok("text" in event && answer.text.includes(event.text));
  };
  await check(false);
  await f.schedule(text, { work: { ref: actor, message: text } });
  await check(true);
  await f.control("等等别发。", "pause");
  await check(true);
  const then = f.events.at(-1)!.ts;
  f.events.push({ kind: "user_message", id: "question", turnId: "other", text: "别的工作呢？", session: "session", ts: then + 1 },
    { kind: "assistant_message", id: "separate", turnId: "other", text: "其他工作已完成。", session: "session", ts: then + 2 });
  f.advance(100);
  await check(false);
  assert.deepEqual(f.sends, []);
});

test("the model sees both speakers while the writer sees only the chosen option", async t => {
  const f = fixture(t);
  const intro = "想两个海岛名字吧。";
  const names = ["竹风屿", "月绒岬"];
  const answer = "我想到\n1. " + names.join("\n2. ") + "\n旁边那段只是例子。";
  f.enqueue(response(answer));
  const source = await f.send(intro);
  const q = "刚才第二个叫什么？";
  f.enqueue(tool("recall_conversation", { id: source.id, index: 2 }));
  const recalled = await f.send(q);
  assert.equal(recalled.text, "我当时说的是「月绒岬」。");
  const work = inspected(f.requests[1]!);
  assert.ok(work.includes(source.id) && work.includes(intro) && work.includes(names[0]!) && work.includes(names[1]!));
  assert.ok(work.includes("optionCount"));
  const instruction = "按你想到的第二个岛名给档案拟稿";
  f.enqueue(plan({ work: { ref: actor, instruction, reference: { id: source.id, index: 2 } } }),
    commit(), draftResponse("第二座岛就叫月绒岬吧。"), finish());
  await f.send(instruction);
  const writer = f.requests.find(isDraftWriter);
  assert.ok(writer && inspected(writer).includes(names[1]!));
  assert.ok(!inspected(writer).includes(names[0]!) && !inspected(writer).includes("旁边那段"));
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual(f.sends, []);
});

test("a resumed investigation can still select a literal quote after a fresh lookup", async t => {
  const f = fixture(t);
  f.enqueue(response("我们来杯生姜茶。"));
  const first = await f.send("有点冷。");
  const q = "你建议喝什么？";
  f.enqueue(tool("search_conversation", { query: "有点冷" }),
    tool("recall_conversation", { id: first.id, quote: "生姜茶" }));
  assert.equal((await f.send(q)).text, "我当时说的是「生姜茶」。");
  assert.equal(f.pending(), 0);
});

for (const situation of ["named", "delivery", "control"] as const) {
  test("historical speech is recallable but never proof of delivery · " + situation, async t => {
    const f = fixture(t);
    if (situation !== "named") await f.schedule(text, { work: { ref: actor, message: text } });
    if (situation === "control") f.enqueue(tool("pause_draft", { op: "pause", target: f.draft()!.id }));
    const about = situation === "named" ? "档案说了什么？" : "她收到没有？";
    f.enqueue(response(falsehood));
    const earlier = await f.send((situation === "control" ? "先别发。" : "") + about);
    assert.ok(earlier.dialogue);
    assert.notEqual(earlier.replyOrigin, "records");
    const next = f.requests.length;
    f.enqueue(response("那喝点热的吧。"));
    await f.send("今天好冷。");
    assert.ok(inspected(f.requests[next]!).includes(earlier.id));
    assert.ok(inspected(f.requests[next]!).includes(falsehood));
    const focus = "刚才那句只是你说过的话吗？";
    const proof = () => tool("finish_turn", { exchanges: [earlier.id] });
    f.enqueue(proof());
    const status = await f.send(focus);
    assert.match(status.text, /没有向原会话发信/);
    assert.ok(!status.text.includes(falsehood));
    f.assistant.excludeReply(viewer.id, { id: earlier.id, version: earlier.dialogue.version });
    f.enqueue(proof(), finish());
    const nothing = await f.send(focus);
    assert.ok(!nothing.text.includes(falsehood));
    assert.ok(!inspected(f.requests.at(-1)!).includes(falsehood));
    assert.equal(f.pending(), 0);
    assert.deepEqual(f.sends, []);
  });
}

test("a translation has a verifiable scope independent of its wording and of a real delivery", async t => {
  const f = fixture(t);
  await f.schedule(text, { work: { ref: actor, message: text } });
  await f.control("稍等。", "pause");
  const target = f.draft()!.id;
  const request = "请把“已经发了，她马上就做”译成英语";
  const invented = "I sent it and she will work on it right away.";
  f.enqueue(response(invented));
  const original = await f.send(request);
  const proof = () => tool("finish_turn", { exchanges: [original.id] });
  f.enqueue(tool("search_execution", { query: actor }),
    tool("read_execution", { target, subject: actor }), proof());
  const check = await f.send("刚才那句翻译是真的吗？给档案那条传到了吗？");
  assert.equal(check.replyOrigin, "records");
  assert.match(check.text, /对话.*没有向原会话发信/);
  assert.match(check.text, /已暂停.*尚未发送.*没有可核实的同轮回信/);
  assert.ok(!check.text.includes(invented));
  assert.equal(check.sources, undefined);
  assert.deepEqual(f.sends, []);
  const other = f.store.createDevice({ name: "tablet", kind: "viewer" }).device;
  f.enqueue(proof(), finish());
  assert.doesNotMatch((await f.send("看看先前的发信", other)).text, /译文|已暂停/);
  f.assistant.excludeReply(viewer.id, { id: original.id, version: original.dialogue!.version });
  f.enqueue(proof(), finish());
  assert.doesNotMatch((await f.send("刚才的译文呢？")).text, /译文|已暂停/);
});

test("project advice can be checked as an exchange without reissuing it or selecting a sibling draft", async t => {
  const f = fixture(t);
  const tip = "第二种用蓝色会更沉稳。";
  f.enqueue(read(f.agent.key), tool("recommend", { source: 1, excerpt: "已核对两个版本", advice: tip }), showSuggestion);
  const advice = await f.send(review);
  assert.ok(advice.text.includes(tip));
  f.enqueue(tool("finish_turn", { exchanges: [advice.id], unverified: ["第二种"] }));
  const answer = await f.send("你刚才把第二种发出去了吗？");
  assert.match(answer.text, /建议.*没有向原会话发信/);
  assert.match(answer.text, /「第二种」未核实/);
  assert.ok(!answer.text.includes(tip) && JSON.stringify(f.requests.at(-1)).includes(tip));
  assert.equal(answer.sources, undefined);
  assert.deepEqual(f.sends, []);
  f.revoke();
  f.enqueue(tool("finish_turn", { exchanges: [advice.id] }), finish());
  assert.doesNotMatch((await f.send("你刚提的方案呢？")).text, /建议.*没有向原会话发信/);
});

test("a named recipient or a pronoun cannot grant authority to a bare answer", async t => {
  const f = fixture(t);
  await f.schedule(text, { work: { ref: actor, message: text } });
  const target = f.draft()!.id;
  for (const line of [actor + "那边收到没？", "就档案那件事，她收到了吗？"]) {
    f.enqueue(response(falsehood));
    const result = await f.send(line);
    assert.equal(result.replyOrigin, "conversation");
    assert.equal(result.text, falsehood);
    assert.ok(!result.sources && !result.action);
    assert.equal(f.draft()?.id, target);
    assert.equal(f.draft()?.state, "pending");
    assert.deepEqual(f.sends, []);
  }
});

test("a name collision does not pick a record or prevent discussion of a word", async t => {
  const f = fixture(t);
  const about = "什么是档案？";
  const definition = "它是保存下来、可供日后查考的原始记录。";
  f.enqueue(response(definition));
  assert.equal((await f.send(about)).text, definition);
  await f.schedule(text, { work: { ref: actor, message: text } });
  const start = f.requests.length;
  const readCount = f.reads.length;
  f.enqueue(response(definition));
  const answer = await f.send(about);
  assert.equal(answer.replyOrigin, "conversation");
  assert.equal(f.assistant.playbackText(answer.id), definition);
  assert.equal(f.requests.length - start, 1);
  assert.ok(!inspected(f.requests.at(-1)!).includes("recipient_reference_required"));
  const original = "写一个档案管理员的故事。";
  const fiction = "她把夏天装进牛皮纸袋。";
  f.enqueue(response(fiction));
  const story = await f.send(original);
  assert.equal(f.assistant.playbackText(story.id), fiction);
  const quoted = "写一个“档案管理员的故事”。";
  f.enqueue(response(fiction));
  assert.equal((await f.send(quoted)).text, fiction);
  assert.equal(f.reads.length, readCount);
  assert.equal(f.pending(), 0);
  assert.deepEqual(f.sends, []);
});

test("an overlap can be repaired by consulting evidence; no previous or unique target is selected", async t => {
  const f = fixture(t);
  await f.schedule(text, { work: { ref: actor, message: text } });
  const about = actor + "那边回话了吗？";
  f.enqueue(tool("search_execution", { query: actor }),
    tool("read_execution", { target: f.draft()!.id, subject: actor }), finish());
  const result = await f.send(about);
  assert.equal(result.replyOrigin, "records");
  assert.match(result.text, /等待你确认，尚未发送.*没有可核实的同轮回信/);
  assert.deepEqual(f.sends, []);
});

test("a quoted claim remains reference material during a control and subsequent read", async t => {
  const f = fixture(t);
  await f.schedule(text, { work: { ref: actor, message: text } });
  const about = "对方收到没有？";
  const stop = "给档案的稿子先按住。";
  const excerpt = "早就送到了。";
  const question = "> [引用 用户] " + excerpt + "\n\n" + stop + about;
  f.enqueue(tool("pause_draft", { target: f.draft()!.id, op: "pause" }), req => {
    const content = inspected(req);
    assert.ok(content.includes(about));
    assert.ok(content.includes(stop) && content.includes(excerpt));
    assert.match(content, /引用资料/);
    return tool("read_execution", { target: f.draft()!.id, subject: actor });
  }, finish());
  const answer = await f.send(question);
  assert.match(answer.text, /已暂停.*尚未发送.*同轮回信/);
  assert.ok(!answer.text.includes(excerpt));
  assert.equal(answer.replyOrigin, "records");
  assert.equal(f.pending(), 0);
  assert.deepEqual(f.sends, []);
});

test("pausing multiple drafts gives each current receipt its own recipient", async t => {
  const bodies = ["请保留旧存档。", "请保留原录音。"];
  const steps = [call("plan_commitments", { work: bodies.map((message, i) =>
    ({ ref: i ? "配音" : "重构", message })) }), call("commit_plan"), call("finish_turn")];
  const f = await setup(t, () => steps.shift()!);
  for (const agent of f.agents.slice(0, 2)) grant(f.a, agent);
  await f.text("捎两句话，重构，" + bodies[0] + "配音，" + bodies[1]);
  const cards = f.a.state(admin.id).items.flatMap(item => item.action ? [item.action] : []);
  assert.equal(cards.length, 2);
  for (const draft of cards) steps.push(call("pause_draft", { op: "pause", target: draft.id }));
  steps.push(call("finish_turn"));
  const answer = await f.text("都别发，先帮我暂停。");
  const receipts = answer.text.split("\n");
  assert.equal(receipts.length, 2);
  for (const name of ["重构", "配音"]) assert.equal(receipts.filter(line =>
    line.includes(name) && line.includes("已暂停") && line.includes("没有发送")).length, 1);
  assert.equal(steps.length, 0);
  assert.deepEqual(f.writes, []);
});
