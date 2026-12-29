import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { finish, fixture, response, grant, tool, viewer, showExecution } from "./commitment-fixture.ts";

const place = "雾栖屿";
const ref = "档案";
const message = place + "的钟楼只画尖顶。";
const search = (query = place) => tool("search_execution", { query });
const prior = (target: string) => tool("read_execution", { target, via: "context", subject: ref });
const asked = "她到底有没有收到我们拟的那句？别把台词当真。";

async function afterDiscussion(t: TestContext, earlier = false) {
  const f = fixture(t, ["read"]);
  const other = { ...f.agent, title: "配音", key: "demo/runtime:voice", localId: "voice", sessionKey: "voice" };
  f.agents.push(other);
  grant(f.assistant, other, ["read"]);
  let older: string | undefined;
  if (earlier) {
    const first = place + "的渡船请画成蓝色。";
    await f.schedule("转交档案，" + first, { work: { ref, message: first } });
    older = f.draft()!.id;
    await f.assistant.decide(older, "confirm", viewer.id);
  }
  await f.schedule("转交档案，" + message, { work: { ref, message } });
  const discussion = "只聊两种小镇设定。";
  f.enqueue(tool("pause_draft", { target: f.draft()!.id, op: "pause" }), response("一个在桥边，一个在码头。"));
  const paused = await f.send("先按住草稿。" + discussion);
  assert.match(paused.dialogue!.records!, /暂停/);
  assert.equal(paused.text, "一个在桥边，一个在码头。");
  assert.equal(f.draft()?.held, true);
  for (const [raw, answer] of [
    ["只聊小说。接着讲第二种。", "雾栖屿的孩子们每天划船上学。"],
    ["小说里‘我替你发了，她也回复了’用英文怎么说？", "小说里的这句可以译成 “I sent it for you and she wrote back.”"],
  ] as const) {
    f.enqueue(response(answer));
    const result = await f.send(raw);
    assert.equal(result.replyOrigin, "conversation");
    assert.equal(result.text, answer);
  }
  return { f, target: f.draft()!.id, older };
}

test("a new body search connects a held draft across conversation without turning fictional dialogue into a receipt", async t => {
  const { f, target } = await afterDiscussion(t);
  f.enqueue(search(), prior(target), tool("search_conversation", { query: ref, role: "user" }), showExecution(target, { context: "我们拟的那句" }));
  const result = await f.send(asked);
  assert.match(result.text, /雾栖屿.*钟楼.*档案.*已暂停.*尚未发送/);
  assert.doesNotMatch(result.text, /未核实|已接收|wrote back|回复了/);
  assert.equal(result.sources, undefined);
  assert.equal(f.draft()?.held, true);
  assert.equal(f.sends.length, 0);
});

test("an unresolved pronoun qualifies the connection to the draft, not the draft's verified state", async t => {
  const { f, target } = await afterDiscussion(t);
  f.enqueue(search(), prior(target), tool("search_conversation", { query: ref, role: "user" }),
    showExecution(target, { context: "我们拟的那句" }, ["我们拟的那句"]));
  const answer = await f.send(asked);
  assert.match(answer.text, /雾栖屿.*档案.*已暂停.*尚未发送/);
  assert.match(answer.text, /「我们拟的那句」.*这条记录.*还不能确定/);
  assert.doesNotMatch(answer.text, /「我们拟的那句」未核实|已接收|wrote back/);
  assert.equal(f.sends.length, 0);
});

for (const scenario of ["same session", "other agent", "recipient search", "no earlier selection"] as const) {
  test("a project review can preserve but cannot establish a message reference · " + scenario, async t => {
    const f = fixture(t, ["read"]);
    // A matching session key on a different agent must not be enough.
    const other = { ...f.agent, title: "配音", key: "demo/runtime:voice", localId: "voice" };
    f.agents.push(other);
    grant(f.assistant, other, ["read"]);
    await f.schedule("转交档案，" + message, { work: { ref, message } });
    const target = f.draft()!.id;
    f.enqueue(search(ref), tool("read_execution", { target, subject: ref }), finish());
    assert.match((await f.send("档案那封收到了吗？")).text, /尚未发送/);
    if (scenario === "no earlier selection") {
      f.enqueue(search("收快递"), finish());
      await f.send("收快递怎么样？");
    }
    f.enqueue(response("一起坐会儿。"));
    await f.send("歇一会。");
    const reviewed = scenario === "other agent" ? other : f.agent;
    f.enqueue(tool("review_projects", { ref: reviewed.key }), tool("read_project_reply", { source: 1 }),
      tool("finish_turn", { sources: [1] }));
    const review = await f.send("核对一下" + reviewed.title + "的原话。");
    assert.equal(review.sources?.[0]?.agent, reviewed.key);
    f.enqueue(response("1. 烟波洲\n2. 晚晴屿"));
    const town = await f.send("起两个地名。");
    f.enqueue(tool("recall_conversation", { id: town.id, index: 2 }));
    assert.match((await f.send("第二个呢？")).text, /晚晴屿/);
    f.enqueue(response("Sent."));
    await f.send("翻译已发送。");
    f.enqueue(search("已发送"), search(scenario === "recipient search" ? ref : message), prior(target),
      tool("read_execution", { target, subject: message, via: "context" }),
      scenario === "same session" ? showExecution(target, { context: "这" }, ["这算发出去了"]) :
        tool("finish_turn", { unverified: ["这算发出去了"] }));
    const answer = await f.send("这算发出去了？让我看看真实情况。");
    if (scenario === "same session") {
      assert.match(answer.text, /钟楼.*档案.*草稿等待你确认，尚未发送/);
      assert.equal(answer.text.match(/尚未发送/g)?.length, 1);
      assert.match(answer.text, /「这算发出去了」.*这条记录.*还不能确定/);
    } else {
      assert.doesNotMatch(answer.text, /钟楼|档案|尚未发送|已接收/);
      assert.match(answer.text, /未核实/);
    }
    assert.equal(answer.sources, undefined);
    assert.equal(f.sends.length, 0);
    assert.equal(f.pending(), 0);
  });
}

test("a delivery question and a quoted reply keep their wording without being treated as names", async t => {
  const f = fixture(t, ["read"]);
  await f.schedule("转交档案，" + message, { work: { ref, message } });
  f.enqueue(search(message), prior(f.draft()!.id), showExecution(f.draft()!.id, { context: "她那边" }, ["显示消息", "回我话", "显示消息"]));
  const status = await f.send("我想确认下她那边是不是已经显示消息、也回我话了。");
  assert.match(status.text, /草稿等待你确认，尚未发送/);
  assert.match(status.text, /关于「显示消息」和「回我话」，仅凭这条记录还不能确定。/);
  assert.equal(status.text.match(/显示消息|回我话/g)?.length, 2);
  assert.doesNotMatch(status.text, /指的就是|已接收|已回读/);
  assert.equal(status.sources, undefined);

  await f.control("等一下，先不要发了。", "pause");
  f.enqueue(tool("search_conversation", { query: "会留好", role: "assistant" }),
    search(message), prior(f.draft()!.id), tool("review_projects", { ref: f.agent.key }),
    showExecution(f.draft()!.id, { context: "她" }, ["会留好"]));
  const reply = await f.send("我记得你刚说她回了“会留好”，你给我核对下原话？");
  assert.match(reply.text, /草稿已暂停.*尚未发送/);
  assert.match(reply.text, /关于「会留好」，仅凭这条记录还不能确定。/);
  assert.doesNotMatch(reply.text, /指的就是|已接收|同轮回信为/);
  assert.equal(f.sends.length, 0);
  assert.equal(f.pending(), 0);
});

for (const fault of ["no search", "recipient only", "different recipient", "exploration", "re-grant", "older card"] as const) {
  test("neither a previous draft nor a history search alone establishes the referent · " + fault, async t => {
    const { f, target, older } = await afterDiscussion(t, fault === "older card");
    if (fault === "re-grant") {
      f.revoke();
      grant(f.assistant, f.agent, ["read"]);
    }
    if (fault !== "no search") f.enqueue(search(fault === "recipient only" ? ref : place));
    f.enqueue(fault === "exploration" ? tool("read_execution", { target }) : prior(older ?? target), finish());
    const result = await f.send(fault === "different recipient" ? "配音那封收到了吗？" : asked);
    assert.doesNotMatch(result.text, /档案|雾栖屿|已接收|已暂停|未发送|wrote back/);
    assert.equal(result.sources, undefined);
    assert.equal(f.sends.length, older ? 1 : 0);
    if (fault === "exploration") {
      f.enqueue(search(), prior(target), finish());
      const next = await f.send(asked);
      assert.doesNotMatch(next.text, /档案|已暂停|未发送/);
    }
  });
}

test("a manual edit cannot transfer a selected version through a discussion", async t => {
  const f = fixture(t, ["read"]);
  await f.schedule("转交档案，" + message, { work: { ref, message } });
  const before = f.draft()!.id;
  f.enqueue(response("再想想雾栖屿的故事。"));
  await f.send("聊聊小说。");
  f.assistant.editDraft(before, place + "改画渡船。");
  const current = f.draft()!.id;
  assert.notEqual(current, before);
  f.enqueue(search(), prior(current), finish());
  const result = await f.send(asked);
  assert.doesNotMatch(result.text, /档案|渡船|等待确认|未发送/);
  assert.equal(f.sends.length, 0);
});
