import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush, setTimeout as delay } from "node:timers/promises";
import { admin, call, grant, say, setup } from "./owner-fixture.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { additionFor } from "./appointment-choice-fixture.ts";

const task = call("plan_commitments",{life:[{op:"todo",text:"收衣服"}]});
const separate = (req: LlmRequest, request: string) => call("plan_commitments", {
  life: [{ op: "todo", text: "收衣服", addition: additionFor(req, "todo", request) }],
});
const request = "查查游戏，晚上八点提醒我收衣服，顺便给重构发一句碰头吗？";
const failure = () => { throw new Error("fixture error must never reach the owner"); };

for (const state of ["missing","other-model","throws","incomplete","after-stage","plain-chat","clarify","bad-replacement","round-limit"]) {
  test("uncommitted work has no effects · " + state,async t=>{
    const f = await setup(t,state==="missing"?undefined:(req,i)=>{
      if (state==="throws") return failure();
      if (state==="plain-chat") return say("今天先聊聊。");
      if (state==="incomplete") return {...task,stopReason:"length"};
      if (i===1 || state==="round-limit") return separate(req, "晚上八点提醒我收衣服");
      if (state==="after-stage") return failure();
      if (state==="clarify") return call("ask_owner",{need:"date"});
      return i===2 ? call("plan_commitments",{life:[{op:"todo",text:"不在原文中"}]}) : call("finish_turn");
    });
    grant(f.a,f.agents[0]!);
    if (state==="other-model") f.a.setModelRuntime(async()=>task,"other-model");
    const result = await f.text(request);
    assert.deepEqual([f.reads,f.writes],[[],[]]);
    assert.equal(f.a.state().affairs?.length,1);
    assert.equal(f.a.state().items.filter(i=>i.action).length,0);
    assert.doesNotMatch(result.text,/fixture error/);
    if (["missing","throws","other-model","after-stage","incomplete"].includes(state)) assert.match(result.text,/Astra/);
    let replayed = 0;
    f.a.setModelRuntime(async()=>{replayed++;return task;},"gpt-6.3-astra");
    await flush();
    assert.equal(replayed,0);
  });
}
test("a failure after a completed tool reports the saved fact once and drops the rest", async t=>{
  const f = await setup(t,(req,i)=>i===1 ? call("remember_fact",{content:"喜欢红茶",category:"preference"}) :
    i===2 ? separate(req, "另外记一笔收衣服的待办") : failure());
  const result = await f.text("喜欢红茶，帮我记着。另外记一笔收衣服的待办。");
  assert.match(result.text,/喜欢红茶/);
  assert.match(result.text,/Astra/);
  assert.match(result.text,/丢弃/);
  assert.equal(f.a.memory.list({q:"喜欢红茶"}).memories.filter(m=>m.content==="喜欢红茶").length,1);
  assert.equal(f.a.state().affairs?.length,1);
});

test("memory and ledger-style destructive proposals cannot bypass independent control",async t=>{
  const f=await setup(t,(_,i)=>i===1 ? call("forget_memory",{query:"书架暗格"}) : say("请到设置里核对。"));
  await f.text("删除记忆");
  assert.ok(f.a.memory.exact({query:"书架暗格"}));
  assert.ok(!f.requests[0]!.tools.some(t=>t.name==="forget_memory"));
  f.a.setProfile({autoMemory:false},"admin");
  await f.text("我记得那件事吗");
  assert.ok(!f.requests.at(-1)!.tools.some(t=>t.name==="search_memories"));
});

test("model changes and grants during a queued request cannot authorize that request",async t=>{
  let resume!:()=>void;
  const wait = new Promise<void>(resolve=>resume=resolve);
  const f = await setup(t,async()=>{await wait;return task;});
  f.a.say(request,admin);
  await flush();
  f.a.say(request,admin);
  const later = t.mock.fn(async()=>call("review_projects",{}));
  f.a.setModelRuntime(later,"gpt-6.3-astra");
  grant(f.a,f.agents[0]!);
  resume();
  await flush();
  assert.equal(later.mock.callCount(),0);
  assert.deepEqual(f.reads,[]);
  assert.equal(f.a.state().affairs?.length,1);
});

test("local call and transcript with no model return an explicit refusal without device work",async t=>{
  const f=await setup(t);
  grant(f.a,f.agents[0]!);
  const call = {deviceId:admin.id};
  const signal = new AbortController().signal;
  const reply = await f.a.speakTurn(request,{call,signal});
  assert.match(reply,/Astra/);
  f.a.voiceLine("user",request,"voice-2",call);
  assert.match((await f.a.delegate("代理的另一段描述",[{role:"user",content:request}],signal,call)).say,/Astra/);
  assert.deepEqual([f.reads,f.writes],[[],[]]);
  assert.equal(f.a.state().affairs?.length,1);
});

test("time budget closes a staged plan even if the model ignores cancellation",async t=>{
  let resolve!: () => void;
  const late = new Promise<void>(done => { resolve = done; });
  const f = await setup(t,async (req,i)=>{
    if (i === 1) return separate(req, "晚上八点提醒我收衣服");
    await late;
    return call("finish_turn");
  },undefined,40);
  f.a.say(request,admin);
  await delay(100);
  const result = f.a.state().items.at(-1)!;
  assert.match(result.text,/Astra/);
  assert.match(result.text,/丢弃/);
  assert.equal(f.requests.length,2);
  resolve();
  await flush();
  assert.equal(f.a.state().affairs?.length,1);
  assert.deepEqual(f.writes,[]);
});

test("failure after reading a conversation reports the read without copying its contents",async t=>{
  const f = await setup(t,(_,i)=>i === 1 ? call("read_agent",{agent:"pc/runtime:s0"}) : failure());
  grant(f.a,f.agents[0]!);
  const result = await f.text("先查，稍后再定");
  assert.deepEqual(f.reads,["s0"]);
  assert.match(result.text,/已查阅会话/);
  assert.match(result.text,/Astra/);
  assert.doesNotMatch(result.text,/旧存档|fixture error/);
  assert.deepEqual(f.writes,[]);
});

test("invalid search scope never widens to the whole memory store or writes an arbitrary slot",async t=>{
  const calls = [call("search_memories",{query:[]}),call("search_memories",{category:"invalid"}),
    call("search_memories",{}),call("remember_fact",{category:"note",slot_key:"foreign_secret",content:"树莓"}),call("finish_turn")];
  const f=await setup(t,(_,i)=>calls[i-1]!);
  await f.text("树莓");
  assert.ok(!JSON.stringify(f.requests).includes("书架暗格"));
  assert.equal(f.a.memory.exact({slotKey:"foreign_secret"}),undefined);
});

test("a paused memory capability cannot be restored under an outstanding query",async t=>{
  const f=await setup(t,(_,i)=>{
    if (i===1) {
      f.a.setProfile({autoMemory:false},"admin");
      f.a.setProfile({autoMemory:true},"admin");
      return call("search_memories",{query:"暗格"});
    }
    return say("好");
  });
  const answer=await f.text("查一下");
  assert.doesNotMatch(JSON.stringify(f.requests),/书架暗格/);
  assert.match(answer.text,/已停止/);
});
