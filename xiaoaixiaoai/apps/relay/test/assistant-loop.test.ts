import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import test from "node:test";
import { assistantReplyParts } from "@xiaoaixiaoai/protocol";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { commit, finish, fixture, grant, plan, draftResponse, isDraftWriter, response, time, tool, viewer } from "./commitment-fixture.ts";
import { call, message, owner, workspace } from "./event-fixture.ts";

function last(request: LlmRequest) {
  const part = request.messages.at(-1)!.content;
  assert.ok(Array.isArray(part) && part[0]?.type === "tool_result");
  return part[0];
}

const reminder = { op: "reminder", text: "取展板", at: time(19) };
const work = { ref: "档案", message: "先核对第二版" };

test("finish is not a commit and an old preview cannot be committed on the next turn", async t => {
  const f = fixture(t);
  f.enqueue(plan({life:[reminder], work}), finish());
  assert.match((await f.send(work.message + "，" + reminder.text)).text, /没有执行/);
  f.enqueue(commit(), finish());
  await f.send("刚才的方案先放一下。");
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.reads, []);
});

test("a real partial commit, one denial, a targeted recovery and a receipt read in the same model loop", async t => {
  const f = fixture(t);
  let count = 0;
  f.onRead(() => { if (++count === 1) throw new Error("connection reset"); });
  type Outcome = {
    status: string; completed: string[];
    pending: Array<{id: string; parts: Array<{source: unknown; text: string}>}>;
    records: {deliveries: Array<{target: string}>};
  };
  let partial!: Outcome, complete!: Outcome, inspected!: {state: string; body: string};
  const input = { life: [reminder], work };
  f.enqueue(plan(input), commit(), req => {
    partial = JSON.parse(last(req).content);
    return plan(input);
  }, req => {
    assert.equal(last(req).is_error, true);
    const job = partial.pending[0]!;
    return plan({ continuation: job.id, work: { ...work, source: job.parts[0]!.source } });
  }, commit(), req => {
    complete = JSON.parse(last(req).content);
    return tool("read_execution", { target: complete.records.deliveries[0]!.target });
  }, req => {
    inspected = JSON.parse(last(req).content);
    return finish();
  });
  const result = await f.send("提醒我" + reminder.text + "，还要给档案带句话「" + work.message + "」");
  assert.equal(f.pending(), 0, result.text);
  assert.equal(partial.status, "partial");
  assert.equal(partial.completed.length, 1);
  assert.equal(partial.pending[0]!.parts.length, 1);
  assert.equal(partial.pending[0]!.parts[0]!.text, work.message);
  assert.equal(complete.status, "applied");
  assert.equal(complete.pending.length, 0);
  assert.equal(inspected.state, "pending");
  assert.equal(inspected.body, work.message);
  assert.equal(f.assistant.state().affairs!.length, 1);
  assert.equal(f.assistant.state().items.filter(i => i.action).length, 1);
  assert.equal(f.reads.length, 2);
  assert.deepEqual(f.sends, []);
  assert.match(result.text, /取展板/);
  assert.match(result.text, /尚未发送/);
  assert.doesNotMatch(result.text, /其余安排未完成|没有完成安排|拟好了/);
  assert.equal(result.draftNote, undefined);
});

test("a mixed lookup reports only selected records and explicitly unresolved owner phrases", async t => {
  const f = fixture(t);
  await f.schedule(reminder.text, {life:[reminder]});
  f.enqueue(tool("search_execution", {query:"取展板"}), req => {
    const {candidates} = JSON.parse(last(req).content);
    assert.equal(candidates.length, 1);
    return tool("read_execution", {target:candidates[0].target});
  }, tool("search_execution", {query:"送修"}), req => {
    assert.deepEqual(JSON.parse(last(req).content).candidates, []);
    return tool("finish_turn", {unverified:["给阿姨打电话"]});
  }, req => {
    assert.equal(last(req).is_error, true);
    return tool("finish_turn", {unverified:["送修"]});
  });
  const answer = await f.send("取展板、送修都记了吧？");
  assert.match(answer.text, /取展板.*已保存.*\n「送修」未核实。/);
  assert.doesNotMatch(answer.text, /阿姨/);
  assert.equal(answer.replyOrigin, undefined);
  assert.equal(f.pending(), 0);
});

test("a pause and a discussion can coexist without treating control receipts as advice", async t => {
  const f = fixture(t);
  await f.schedule(work.message, {work});
  const text = "我想到两个名字。\n1. 蓝岸\n2. 筝屿";
  f.enqueue(tool("pause_draft", {target:f.draft()!.id,op:"pause"}), response(text));
  const answer = await f.send("先按住，顺便帮我想两个名字。");
  const parts = assistantReplyParts(answer)!;
  assert.match(parts.records, /发送已暂停/);
  assert.equal(parts.passage, "我想说，" + text);
  assert.ok(answer.text.endsWith(text));
  f.enqueue(req => {
    const history = JSON.stringify(req.messages);
    assert.match(history, /optionCount/);
    assert.match(history, /筝屿/);
    assert.doesNotMatch(history, /发送已暂停|旧确认|先按住/);
    return tool("recall_conversation", {id:answer.id,index:2});
  });
  assert.equal((await f.send("你说的第二个是？")).text,"我当时说的是「筝屿」。");
  assert.deepEqual(f.sends, []);
});

test("an explicit condition does not copy an adjacent instruction into a new task", async t => {
  const f = fixture(t);
  const question = "查好时间告诉我就行。";
  f.enqueue(tool("ask_owner",{need:"time",parts:[{purpose:"life",text:"取花",conditions:["等我问时间"]}]}));
  await f.send("别替我回复。还要取花，等我问时间。");
  f.enqueue(tool("search_work"), req => {
    assert.doesNotMatch(last(req).content,/别替我回复/);
    assert.match(last(req).content,/等我问时间/);
    return finish();
  });
  await f.send("还有什么没定？");
  assert.equal(f.pending(),0);
});

test("a prior review is addressable and a revised draft receives only its own same-version reply", async t => {
  const f = fixture(t);
  const other = {...f.agent,key:"demo/runtime:other",sessionKey:"other",title:"美术"};
  f.agents.push(other);
  grant(f.assistant,other);
  const reply = f.events[1]!;
  assert.ok(reply.kind === "assistant_message");
  reply.text = "一是精修，二是录完整粗样。";
  f.enqueue(tool("review_projects",{ref:f.agent.key}), finish());
  await f.send("看看她说了什么");
  const start = f.requests.length;
  await f.schedule(work.message, {work});
  assert.match(f.requests[start]!.system,/reviewed.*demo\/runtime:s/);
  await f.control("等一等","pause");
  const target = f.draft()!.id;
  const instruction = "切到第二种，继续等我确认";
  f.enqueue(tool("review_projects",{ref:f.agent.key}),tool("read_execution",{target}),
    tool("pause_draft",{target,op:"resume"}),req => {
      const current = JSON.parse(last(req).content).records.deliveries[0].target;
      return plan({revision:{target:current,instruction}});
    },commit(),draftResponse("请录完整粗样。"),finish());
  const answer = await f.send(instruction);
  const writer = f.requests.find(isDraftWriter)!;
  assert.deepEqual(JSON.parse(String(writer.messages[0]!.content)),{draft:work.message,reply:reply.text,instruction});
  assert.doesNotMatch(answer.text,/记录已变化|已暂停|美术|一是精修/);
  assert.equal(f.draft()?.text,"请录完整粗样。");
  assert.equal(f.sends.length,0);
});

test("a review with a replaced reply under the same event id cannot supply an old draft", async t => {
  const f = fixture(t);
  await f.schedule(work.message, {work});
  const reply = f.events[1]!;
  assert.ok(reply.kind === "assistant_message");
  reply.text = "同名的新原话";
  const instruction = "按第二种改";
  f.enqueue(tool("review_projects",{ref:f.agent.key}),plan({revision:{target:f.draft()!.id,instruction}}),commit(),finish());
  const item = await f.send(instruction);
  assert.match(item.text,/原话已变化/);
  assert.ok(!f.requests.some(isDraftWriter));
  assert.equal(f.draft()?.text,work.message);
});

test("a manual edit while the model considers a receipt retires its old time before publication", async t => {
  const f = fixture(t);
  f.enqueue(plan({ life:[reminder] }), commit(), async req => {
    const id = JSON.parse(last(req).content).completed[0];
    await f.assistant.manage({op:"pause",id});
    return finish();
  });
  const answer = await f.send("提醒我" + reminder.text);
  assert.match(answer.text, /记录又有变化/);
  assert.doesNotMatch(answer.text, /已记录|19:00/);
  assert.equal(f.assistant.state().affairs![0]?.state, "paused");
});

test("a late response cannot continue an interrupted plan even when the model ignores abort", async t => {
  const f = fixture(t);
  let unblock!: () => void;
  const delayed = new Promise<void>(resolve => { unblock = resolve; });
  f.enqueue(plan({work}), async () => { await delayed; return commit(); }, response("先讨论。"));
  const first = f.assistant.say(work.message, viewer);
  await flush();
  assert.equal(f.assistant.state(viewer.id).activeQuestion, first.id);
  const answer = await f.send("等等，先讨论。");
  assert.equal(answer.text, "先讨论。");
  assert.throws(() => f.assistant.interrupt(viewer.id, first.id));
  unblock();
  await flush();
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.sends, []);
  assert.equal(f.draft(), undefined);
});

test("an unsupported read-only or spoken claim cannot become a receipt or change delivery", async t => {
  const f = fixture(t);
  await f.schedule(work.message, { work });
  const lie = "我已经把样张的要求发给重构了，对方刚回说马上处理。";
  for (const via of ["chat", "review", "voice"]) {
    if (via === "review") f.enqueue(tool("review_projects", { ref:f.agent.key }));
    f.enqueue(via === "chat" ? tool("finish_turn", { text:lie }) : response(lie));
    const q = "消息发出去了没？";
    const text = via === "voice" ? await f.assistant.speakTurn(q, {
      call:{deviceId:viewer.id}, signal:AbortSignal.timeout(5000),
    }) : (await f.send(q)).text;
    const item = f.assistant.state().items.at(-1)!;
    assert.ok(text.includes(lie));
    assert.equal(item.replyOrigin, "conversation");
    assert.equal(item.action, undefined);
    assert.equal(f.draft()?.state, "pending");
    assert.equal(f.draft()?.delivery?.replyId, undefined);
  }
  f.enqueue(tool("read_execution", { target: f.draft()!.id, subject:f.agent.title }), finish());
  const result = await f.send("再查档案的草稿。");
  assert.match(result.text, /等待你确认，尚未发送/);
  assert.doesNotMatch(result.text, /马上处理/);
  assert.equal(result.replyOrigin, "records");
  assert.equal(f.sends.length, 0);
});

for (const path of ["complete", "takeover", "revoked", "no-model", "pause"] as const) {
  test("delayed completion wakes only on verified new evidence · " + path, async t => {
    const f = workspace(t);
    f.a.status = "idle";
    f.grant();
    const content = "请把样片做完";
    const script = [plan({work:{ref:f.a.key, message:content, report:{when:"completion", condition:"完成后告诉我"}}}), commit(), finish()];
    f.hooks.script = async req => {
      if (script.length) return script.shift()!;
      const prompt = JSON.stringify(req.messages);
      if (prompt.includes("原片处理完成") && !prompt.includes("tool_result")) return call("read_agent", {agent:f.a.key});
      return message("编造的同轮回信", prompt.includes("原片处理完成") ? "ok" : "working");
    };
    f.restart();
    f.assistant.say("帮我给她带话「" + content + "」，完成后告诉我。", owner);
    await flush();
    const card = f.assistant.state().items.find(i => i.action)?.action;
    assert.ok(card?.onCompletion);
    assert.equal((await f.assistant.decide(card.id, "confirm", owner.id)).action?.state, "done");
    await f.assistant.decide(card.id, "confirm", owner.id);
    const page = f.pages.get(f.a.key)!;
    const event = { session:f.a.sessionKey!, ts:f.now, turnId:"ours" };
    page.push({ ...event, kind:"user_message", id:"original", text:content },
      { ...event, kind:"assistant_message", id:"progress", text:"还要再校对" });
    f.publish({updatedAt:f.now+1});
    await f.advance(2000);
    assert.equal(f.notices.length, 0);
    assert.ok(JSON.stringify(f.history).includes("明确表明完成"), JSON.stringify({n:f.history.length,a:f.assistant.state().affairs,reads:f.reads}));
    const follow = f.assistant.state().affairs![0]!;
    assert.equal(follow.onCompletion, true);
    if (path === "pause") await f.assistant.manage({op:"pause", id:follow.id});
    if (path === "revoked") { f.revoke(); f.grant(); }
    if (path === "no-model") f.hooks.script = undefined;
    if (path === "takeover") page.push({...event, kind:"user_message", id:"mine", turnId:"new",text:"我来处理。"});
    f.restart();
    page.push({...event, kind:"assistant_message", id:"final", text:"原片处理完成，已核验。"});
    f.publish({updatedAt:f.now});
    await f.advance(2000);
    f.publish();
    await f.advance(3000);
    assert.equal(f.submissions.length, 1);
    if (path !== "complete") {
      assert.deepEqual(f.notices, []);
      if (path === "no-model") assert.equal(f.assistant.state().affairs![0]!.observed, "final");
      return;
    }
    assert.equal(f.notices.length, 1, JSON.stringify(f.assistant.state().affairs));
    assert.match(f.notices[0]!.body, /原片处理完成/);
    assert.doesNotMatch(f.notices[0]!.body, /编造/);
    assert.equal(f.notices[0]!.eventId,"final");
    const item = f.assistant.state().items.find(i => i.notice);
    assert.deepEqual(item?.sources?.map(s=>s.event), ["original","final"]);
    assert.equal(f.assistant.state().affairs![0]!.state,"done");
    assert.equal(f.audits.length,0);
  });
}
