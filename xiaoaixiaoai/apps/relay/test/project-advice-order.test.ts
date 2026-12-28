import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { assistantReplyParts } from "@xiaoaixiaoai/protocol";
import { finish, fixture, grant, response, showSuggestion, tool, viewer } from "./commitment-fixture.ts";

const name = "临摹";
const body = "先别装订，帮我留一份七页的试印样。";
const original = "七页试印样还有一页没晒干，等晾好后平邮还是送到楼下？";
const question = "看一下临摹在原会话里最新说的原话，建议我怎么回。顺便核对我刚才那句话她收到没。";
const tip = "可以回她，先等纸样晾干，再约个方便的时间送到楼下。";
const follow = "把刚才那条建议完整读给我，别办事。";
const advise = () => tool("recommend", { source: 1, excerpt: original, advice: tip });
const search = () => tool("search_execution", { query: name });

async function setup(t: TestContext) {
  const f = fixture(t, []);
  f.agent.title = name;
  grant(f.assistant, f.agent, ["read"]);
  const reply = f.events[1]!;
  assert.equal(reply.kind, "assistant_message");
  reply.text = original;
  await f.schedule("请给临摹捎个话，" + body + "先拟，不发。",
    { work: { ref: f.agent.key, source: "new", message: body } });
  const target = f.draft()!.id;
  f.advance(5000);
  const start = f.requests.length;
  const call = { deviceId: viewer.id };
  return {
    ...f, target,
    review: () => tool("review_projects", { ref: f.agent.key }),
    read: () => tool("read_execution", { target, subject: name }),
    requestsSince: () => f.requests.slice(start),
    async speak(text: string, turnId: string) {
      const spoken = await f.assistant.speakTurn(text, { turnId, call, signal: new AbortController().signal });
      const item = f.assistant.state().items.at(-1)!;
      assert.equal(item.id, "v-assistant-" + turnId);
      assert.equal(item.text, spoken);
      return item;
    },
  };
}

// The same context supports both read orders, batched reads and extra lookups.
for (const order of ["review then check", "check then review", "parallel", "recall first", "expanded"])
  test("source-bound project advice with delivery evidence · " + order, async t => {
    const f = await setup(t);
    if (order === "parallel") {
      const batch = f.read();
      batch.content.push(...f.review().content);
      f.enqueue(batch);
    } else if (order === "check then review" || order === "recall first") {
      if (order === "recall first") f.enqueue(tool("search_conversation"));
      f.enqueue(search(), f.read(), f.review());
    } else {
      f.enqueue(f.review(), search(), f.read());
      if (order === "expanded") f.enqueue(tool("read_project_reply", { source: 1 }));
    }
    f.enqueue(advise(), showSuggestion);
    const item = await f.speak(question, "mix");
    assert.equal(f.pending(), 0, item.text);
    assert.ok(item.text.includes(original) && item.text.includes(body), item.text);
    assert.match(item.text, /等待你确认，尚未发送.*没有可核实的同轮回信/);
    assert.ok(item.text.endsWith(tip) && !assistantReplyParts(item)!.records.includes(tip));
    assert.equal(item.sources?.[0]?.event, "r");
    assert.equal(assistantReplyParts(item)?.passage, "我的建议是，" + tip);
    const requests = f.requestsSince();
    const speaker = requests.at(-2)!;
    assert.ok(speaker.tools.some(t => t.name === "recommend"));
    const messages = JSON.stringify(speaker.messages);
    assert.ok(messages.includes(original) && messages.includes(body));
    assert.ok(messages.includes(question));
    assert.ok(JSON.stringify(requests.at(-1)!.messages).includes(body));
    assert.ok(!JSON.stringify(requests.at(-1)).includes(tip));

    f.advance(5000);
    f.enqueue(tool("search_conversation"), tool("recall_conversation", { id: item.id, quote: tip }));
    const cited = await f.speak(follow, "repeat");
    assert.equal(cited.dialogue?.quotationOf, item.id);
    assert.ok(cited.text.includes(tip) && !cited.text.includes(body) && !cited.text.includes(original), cited.text);
    assert.equal(f.draft()?.state, "pending");
    assert.deepEqual(f.sends, []);
  });

for (const attempt of ["no review", "bad ref", "read failed", "changed", "bad excerpt",
  "bad write", "bad plan", "bad control", "committed"])
  test("a recommendation needs an actual matching original, independently of other operations · " + attempt, async t => {
    const f = await setup(t);
    if (attempt === "bad write") f.enqueue(tool("set_reminder", { bogus: true }));
    if (attempt === "bad plan") f.enqueue(tool("plan_commitments", { bogus: true }));
    if (attempt === "bad control") f.enqueue(tool("pause_draft", { target: "stale", op: "pause" }));
    if (attempt === "committed") f.enqueue(tool("plan_commitments", { life: [{ op: "todo", text: "买纸" }] }),
      tool("commit_plan"));
    if (attempt === "read failed") f.onRead(() => { throw new Error("offline"); });
    f.enqueue(search(), f.read());
    if (attempt === "bad ref") f.enqueue(tool("review_projects", { ref: "ungranted" }));
    else if (attempt !== "no review") f.enqueue(f.review());
    f.enqueue(() => {
      if (attempt === "changed") f.agent.updatedAt++;
      return attempt === "bad excerpt" ? tool("recommend", {source:1, excerpt:body, advice:tip}) : advise();
    });
    const eligible = ["bad write", "bad plan", "bad control", "committed"].includes(attempt);
    f.enqueue(eligible ? showSuggestion : finish());
    const result = await f.send(question + (attempt === "committed" ? "另记买纸。" : ""));
    assert.equal(f.pending(), 0);
    assert.equal(result.dialogue?.purpose, eligible ? "advice" : undefined, result.text);
    assert.equal(result.text.includes(tip), eligible);
    if (eligible) assert.equal(result.sources?.[0]?.event, "r");
    if (attempt === "committed") assert.equal(f.assistant.state().affairs?.at(-1)?.text, "买纸");
    assert.deepEqual(f.sends, []);
  });

for (const misuse of ["chat", "prose", "wrong excerpt", "wrong source", "withdraw", "regrant", "replace"])
  test("commentary cannot be cited as a source or cross the original grant · " + misuse, async t => {
    const f = await setup(t);
    f.enqueue(f.review(), f.read(), () => {
      if (misuse === "chat") return tool("finish_turn", { text: tip, source: 100 });
      if (misuse === "prose") return response(tip);
      if (misuse === "wrong excerpt") return tool("recommend", { source: 1, excerpt: body, advice: tip });
      if (misuse === "wrong source") return tool("recommend", { source: 2, excerpt: original, advice: tip });
      if (misuse === "replace") f.agent.updatedAt++;
      else {
        f.revoke();
        if (misuse === "regrant") grant(f.assistant, f.agent, ["read"]);
      }
      return advise();
    });
    if (!["prose", "withdraw", "regrant"].includes(misuse)) f.enqueue(finish());
    const result = await f.send(question);
    assert.ok(f.requestsSince().some(r => r.tools.some(t => t.name === "recommend")));
    if (misuse === "prose") {
      assert.equal(result.dialogue?.purpose, "company");
      assert.ok(!assistantReplyParts(result)!.records.includes(tip));
      assert.ok(!JSON.stringify(result.sources).includes(tip));
    } else assert.ok(!JSON.stringify(result).includes(tip) && !result.dialogue);
    if (["withdraw", "regrant", "replace"].includes(misuse)) assert.ok(!result.text.includes(original));
    assert.deepEqual(f.sends, []);
  });

for (const phase of ["before recommendation", "before publication", "before recall"])
  test("regranting read access never revives earlier advice authority · " + phase, async t => {
    const f = await setup(t);
    const regrant = () => {
      f.revoke();
      grant(f.assistant, f.agent, ["read"]);
    };
    f.enqueue(f.review(), f.read(), () => {
      if (phase === "before recommendation") regrant();
      return advise();
    });
    if (phase !== "before recommendation") f.enqueue(request => {
      const choice = showSuggestion(request);
      if (phase === "before publication") regrant();
      return choice;
    });
    const publication = await f.send(question);
    assert.equal(f.pending(), 0);
    assert.equal(f.requestsSince().length, phase === "before recommendation" ? 3 : 4);
    if (phase === "before recall") {
      assert.equal(assistantReplyParts(publication)?.passage, "我的建议是，" + tip);
      regrant();
      const start = f.requests.length;
      f.enqueue(tool("search_conversation"), tool("search_conversation", { id: publication.id }), finish());
      const result = await f.send(follow);
      const visible = JSON.stringify([f.requests.slice(start), result]);
      assert.ok(!visible.includes(tip) && !visible.includes(original) && !visible.includes(body));
      assert.equal(result.dialogue, undefined);
    } else {
      assert.equal(publication.dialogue, undefined);
      assert.ok(!publication.text.includes(tip) && !publication.text.includes(original));
    }
    assert.deepEqual(f.sends, []);
  });
