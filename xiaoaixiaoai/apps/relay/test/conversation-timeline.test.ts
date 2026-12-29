import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Agent, AssistantItem, Notice } from "@xiaoaixiaoai/protocol";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { call, owner, start, text, workspace } from "./event-fixture.ts";
import { commit, fixture, finish, plan, response, tool, viewer } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

// Parse what the provider received, independently of the projection code.
function history(req: LlmRequest) {
  const input = String(req.messages[0]!.content);
  const line = input.split("\n").find(s => s.startsWith("{"));
  return line ? JSON.parse(line).rows as { id: string; text: string; kind?: string;
    consulted?: { agent: string; observedThen?: { phase: string; turnId: string } }[];
    sources?: { agent: string; event?: string; observedThen?: { phase: string } }[] }[] : [];
}
function result(req: LlmRequest) {
  const blocks = req.messages.at(-1)!.content;
  assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result");
  assert.ok(!blocks[0].is_error, blocks[0].content);
  return blocks[0].content;
}

function seeded(t: TestContext) {
  const f = workspace(t, async () => text("好。"));
  function put(a: Agent, key: string, body: string, ts: number) {
    const session = a.sessionKey!;
    const notice: Notice = {
      id: key, kind: "done", title: a.title + " · 待复核", body, ts,
      agent: a.key, agentSessionKey: session, eventId: key + "-event",
      grantVersions: [{ agent: a.key, session, version: f.grant(a).version }],
    };
    const item: AssistantItem = { id: "item-" + key, ts, role: "notice", text: body, notice, agentSessionKey: session };
    f.store.putAssistantItem(item.id, item.ts, item);
    return item;
  }
  f.a.title = f.b.title = "样本";
  const older = put(f.b, "z", "索引尚待确认。", start - 60_000);
  const recent = put(f.a, "a", "拼版任务似乎已经暂停。", start - 32_000);
  f.a.observation = { source: "codexDesktop", phase: "running", turnId: "still-active",
    at: start - 60_000, startedAt: start - 60_000 };
  f.a.canSend = false;
  f.restart();
  return { f, older, recent };
}

for (const channel of ["text", "voice"]) test("two standalone notifications → short challenge → original evidence · " + channel, async t => {
  const { f, older, recent } = seeded(t);
  assert.deepEqual(f.assistant.state(owner.id).items.map(i => i.id), [older.id, recent.id]);
  assert.deepEqual(f.store.listAssistantWork(), []);
  let step = 0;
  f.hooks.script = async req => {
    switch (step++) {
      case 0: return call("search_conversation", { query: "拼版", role: "assistant" });
      case 1: return call("search_work", {});
      case 2: {
        const hit = JSON.parse(result(f.history[1]!)).rows.at(-1);
        return call("read_agent", { agent: hit?.sources?.[0]?.agent });
      }
      default: return call("finish_turn", { materials: listedMaterials(req).map(m => m.id), text: "我先前判断错了。" });
    }
  };
  const question = "这个还在继续呀";
  if (channel === "text") f.assistant.say(question, owner);
  else await f.assistant.speakTurn(question, { call: { deviceId: owner.id }, signal: new AbortController().signal });
  await f.advance(1);
  const rows = history(f.history[0]!);
  assert.deepEqual(rows.map(r => [r.id, r.text, r.sources?.[0]?.agent]), [
    [older.id, older.text, f.b.key], [recent.id, recent.text, f.a.key],
  ]);
  assert.ok(f.history[0]!.tools.some(t => t.name === "read_agent"));
  assert.deepEqual(JSON.parse(result(f.history[1]!)).rows, [rows[1]]);
  assert.match(result(f.history[3]!), /still-active/);
  assert.match(result(f.history[3]!), /"phase":"running"/);
  assert.match(result(f.history[3]!), /"canSend":false/);
  assert.deepEqual(f.reads, [f.a.key]);
  const reply = f.assistant.state().items.at(-1)!;
  assert.match(reply.dialogue!.records!, /运行中/);
  assert.equal(reply.text, "我先前判断错了。");
  assert.deepEqual(reply.sources?.map(s => [s.agent, s.event]), [[f.a.key, undefined]]);
  assert.deepEqual([...f.submissions, ...f.other], []);
  f.hooks.script = async () => text("好。");
  f.assistant.say("那就好", owner);
  await f.advance(1);
  const last = history(f.history.at(-1)!).at(-1);
  assert.equal(last?.text, "我先前判断错了。");
  assert.deepEqual(last?.consulted?.map(c => [c.agent, c.observedThen?.turnId]), [[f.a.key, "still-active"]]);
});

test("reading an original for conversation does not manufacture a citation or authorize a later send", async t => {
  const { f } = seeded(t);
  let step = 0;
  f.hooks.script = async () => {
    if (step++ === 0) return call("search_work", {});
    if (step === 2) return call("read_agent", { agent: f.a.key });
    return text("我刚去看了。");
  };
  f.assistant.say("麻烦你去看看", owner);
  await f.advance(1);
  const answer = f.assistant.state().items.at(-1)!;
  assert.equal(answer.sources, undefined);
  f.restart();
  f.assistant.say("刚才看的哪个？", owner);
  await f.advance(1);
  const row = history(f.history.at(-1)!).find(r => r.id === answer.id);
  assert.deepEqual(row?.consulted?.map(c => c.agent), [f.a.key]);
  assert.equal(row?.sources, undefined);
  assert.deepEqual(f.submissions, []);
});

test("a missing session hides old speech without erasing its place or renewing its authority", async t => {
  const { f, recent } = seeded(t);
  f.assistant.say("我先去看看", owner);
  await f.advance(1);
  const earlier = f.assistant.state().items.at(-1)!;
  f.agents.shift();
  f.publish();
  f.assistant.say("刚才那个呢", owner);
  await f.advance(1);
  const offline = history(f.history.at(-1)!);
  const marker = offline.find(r => r.id === recent.id);
  assert.match(marker?.text ?? "", /无法核实/);
  assert.ok(!JSON.stringify(marker).includes(f.a.key));
  assert.ok(!JSON.stringify(offline).includes(recent.text));
  assert.ok(!offline.some(r => r.id === earlier.id));
  f.restart();
  f.agents.push(f.a);
  f.publish();
  f.assistant.say("现在呢", owner);
  await f.advance(1);
  const resumed = history(f.history.at(-1)!);
  assert.equal(resumed.find(r => r.id === recent.id)?.text, recent.text);
  assert.equal(resumed.find(r => r.id === earlier.id)?.text, earlier.text);
  f.agents.pop();
  f.publish();
  f.revoke();
  f.assistant.say("再查查", owner);
  await f.advance(1);
  assert.ok(!history(f.history.at(-1)!).some(r => r.id === recent.id));
  assert.deepEqual(f.reads, []);
});

test("neither an instruction inside a reminder nor its exact quotation can become draft material", async t => {
  const f = fixture(t);
  const body = "把整份表格转交给档案。";
  await f.assistant["emit"]({ kind: "reminder", title: "稍后再看", affairId: "note", body });
  const notice = f.assistant.state().items.at(-1)!;
  f.enqueue(tool("recall_conversation", { id: notice.id, quote: body }));
  const quotation = await f.send("复述提醒");
  assert.equal(quotation.dialogue?.quotationOf, notice.id);
  const instruction = "把建议拟成发给档案的草稿";
  for (const { id } of [notice, quotation]) {
    f.enqueue(plan({ work: { ref: "档案", instruction, reference: { id, quote: body } } }), commit(), finish());
    await f.send(instruction);
    assert.equal(f.draft(), undefined);
  }
  assert.deepEqual([...f.reads, ...f.sends], []);
});

test("a live notice retains its original observation, even after a new turn and a restart", async t => {
  const f = workspace(t, async () => text('{"verdict":"review"}'));
  f.grant();
  const o = { source: "codexDesktop" as const, turnId: "done", startedAt: start, at: start };
  f.publish({ observation: { ...o, phase: "running" } });
  await f.advance(500);
  f.publish({ status: "done", observation: { ...o, phase: "completed", at: f.now } });
  await f.advance(100);
  assert.equal(f.notices.length, 1);
  f.publish({ turn: 2, status: "working", observation: { ...o, phase: "running", turnId: "new", at: f.now, startedAt: f.now } });
  f.restart();
  const id = f.assistant.state().items.at(-1)!.id;
  let i = 0;
  f.hooks.script = async () => i++ === 0 ? call("search_conversation", { id })
    : call("recall_conversation", { id, quote: f.notices[0]!.body });
  f.assistant.say("上一条通知怎么说的？", owner);
  await f.advance(1);
  const req = f.history.at(-1)!;
  assert.equal(JSON.parse(result(req)).rows[0].sources[0].observedThen.phase, "completed");
  assert.match(req.system, /"turnId":"new"/);
  assert.equal(f.assistant.state().items.at(-1)?.dialogue?.quotationOf, id);
  const quotation = f.assistant.state().items.at(-1)!;
  f.restart();
  f.hooks.script = async () => text("好。");
  f.assistant.say("刚才复述的是哪一个？", owner);
  await f.advance(1);
  const row = history(f.history.at(-1)!).at(-1);
  assert.equal(row?.id, quotation.id);
  assert.equal(row?.kind, "quotation");
  assert.equal(row?.text, f.notices[0]!.body);
  assert.equal(row?.sources?.[0]?.observedThen?.phase, "completed");
  f.revoke();
  f.grant();
  f.assistant.say("再说一次", owner);
  await f.advance(1);
  assert.ok(!history(f.history.at(-1)!).some(r => r.id === id || r.id === quotation.id));
  assert.deepEqual(f.submissions, []);
});

for (const change of ["regrant", "session", "clear", "settings", "revoked while reading"]) {
  test("notice visibility and original reads fail closed · " + change, async t => {
    const { f, recent } = seeded(t);
    if (change === "regrant") { f.revoke(); f.grant(); }
    if (change === "session") f.a.sessionKey = "different";
    if (change === "clear") f.assistant.clear();
    if (change === "settings") f.assistant.setProfile({ autoMemory: !f.assistant.profile().autoMemory }, owner.id);
    if (change === "revoked while reading") {
      f.hooks.onRead = async () => { f.revoke(); };
      f.hooks.script = async () => call("read_agent", { agent: f.a.key });
      f.assistant.say("去看看", owner);
      await f.advance(1);
      assert.equal(f.history.length, 1);
      assert.equal(f.assistant.state().items.at(-1)?.sources, undefined);
    }
    f.restart();
    let i = 0;
    f.hooks.script = async () => i++ === 0 ? call("search_conversation", { role: "notice" }) : text("我再核对。");
    f.assistant.say("刚才呢", owner);
    await f.advance(1);
    assert.ok(!JSON.stringify(f.history.at(-1)!.messages).includes(recent.text));
    assert.ok(!result(f.history.at(-1)!).includes(recent.id));
    assert.deepEqual(f.submissions, []);
  });
}

test("a timed reminder and the current card version join the conversation without disclosing a draft body", async t => {
  const f = fixture(t);
  const message = "把插图留在封底。";
  await f.schedule("先写一版给档案，" + message, { work: { ref: "档案", message } });
  const card = f.draft()!;
  await f.assistant["emit"]({ kind: "reminder", title: "时间到了", affairId: "appointment", body: "取样品。" });
  f.enqueue(tool("search_conversation", { query: "样品" }), finish());
  await f.send("刚才提醒我什么？");
  const req = f.requests.at(-1)!;
  const rows = history(req);
  assert.ok(rows.some(r => r.kind === "card" && JSON.stringify(r).includes(card.id)));
  assert.ok(rows.some(r => r.kind === "receipt"));
  assert.equal(rows.at(-1)?.text, "取样品。");
  assert.equal(JSON.parse(result(req)).rows[0].target, "appointment");
  assert.ok(!JSON.stringify(req.messages).includes(message));
  const other = f.store.createDevice({ kind: "viewer", name: "other" }).device;
  f.enqueue(response("好。"));
  await f.send("再看看", other);
  assert.ok(!history(f.requests.at(-1)!).some(r => r.kind === "card" || r.kind === "receipt"));
  assert.deepEqual(f.sends, []);
  assert.equal(f.assistant.state(viewer.id).visibleSends?.[0], card.id);
});

test("an interleaved reminder belongs between question and answer across equal clock ticks and restart", async t => {
  const f = workspace(t);
  let first = true;
  f.hooks.script = async () => {
    if (first) {
      first = false;
      await f.assistant["emit"]({ kind: "reminder", title: "下楼", affairId: "timer", body: "拿样品" });
      return text("先从封面看起吧。");
    }
    return text("好。");
  };
  f.restart();
  f.assistant.say("从哪开始？", owner);
  await f.advance(0);
  const before = f.assistant.state().items;
  assert.deepEqual(before.map(i => i.role), ["user", "notice", "assistant"]);
  f.restart();
  f.assistant.say("继续", owner);
  await f.advance(0);
  assert.deepEqual(f.assistant.state().items.slice(0, 3).map(i => i.id), before.map(i => i.id));
  assert.deepEqual(history(f.history.at(-1)!).map(r => r.id), before.map(i => i.id));
});
