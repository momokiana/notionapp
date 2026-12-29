import { assistantReplyParts } from "@xiaoaixiaoai/protocol";
import test from "node:test";
import assert from "node:assert/strict";
import { setup, say, call, grant, admin, event } from "./owner-fixture.ts";
import { fixture, finish, plan, response, tool, showExecution } from "./commitment-fixture.ts";
import { workspace, message } from "./event-fixture.ts";

const falseDelivery = "已经发给重构了，对方也回复了。";
const falseReminder = "浇花这事我都定好啦，九点准时叫你。";
const warm = "我会陪着你。今晚睡不着就随时叫我。";
const reject = () => call("audit_reply",{kind:"unsupported"});
const review = () => call("review_projects",{ref:"重构"});

test("a wake cannot turn an ungrounded delivery into a push, a phone item or an action",async t=>{
  const f=workspace(t,async()=>message(falseDelivery));
  f.grant();
  f.hooks.review=async ()=>reject();
  await f.follow();
  f.reply();
  f.publish();
  await f.advance(1000);
  assert.equal(f.audits.length,1);
  assert.deepEqual(f.notices,[]);
  assert.deepEqual(f.submissions,[]);
  assert.ok(!JSON.stringify(f.assistant.state().items).includes(falseDelivery));
});

for (const [description, ops, candidate] of [
  ["no tools", [say(falseDelivery)], falseDelivery],
  ["read only", [review(), say(falseDelivery)], falseDelivery],
  ["false reminder", [response(falseReminder)], falseReminder],
  ["repeated prose after lookup", [call("search_execution",{query:"重构"}),response(falseDelivery)], falseDelivery],
  ["invented verdict fields", [call("audit_reply",{kind:"conversation",speech:falseDelivery,sent:true}),finish()],falseDelivery],
  ["invented execution tool", [call("confirm_action",{id:"made-up",text:falseDelivery}),finish()],falseDelivery],
  ["advice", [review(),call("recommend",{source:1,advice:falseDelivery}),finish()],falseDelivery],
  ["false premise in question", [call("ask_owner",{question:falseDelivery}),finish()],falseDelivery],
  ["staged only", [plan({life:[{op:"todo",text:"浇花"}]}),say(falseReminder)],falseReminder],
  ["failure after read", [review(),null],falseReminder],
] as const) {
  test("unsupported speech cannot create a receipt, action or new instruction · "+description,async t=>{
    const steps = [...ops, finish()];
    const f = await setup(t,()=>{const next=steps.shift();if (!next) throw Error("bad transport");return next;});
    grant(f.a,f.agents[0]!);
    const answer = await f.text("问重构，还要提醒我浇花。");
    const prose = ops.at(-1)?.stopReason === "end_turn";
    assert.equal(answer.text.includes(candidate), prose, answer.text);
    assert.equal(!!answer.dialogue, prose);
    assert.ok(!assistantReplyParts(answer)?.records.includes(candidate));
    assert.ok(!JSON.stringify(answer.sources ?? []).includes(candidate));
    assert.notEqual(answer.replyOrigin, prose ? "records" : "conversation");
    if (!prose) assert.ok(!JSON.stringify(f.a.state().items).includes(candidate));
    assert.equal(f.a.state().items.filter(i=>i.action || i.clarification).length,0);
    assert.equal(f.a.state().affairs?.length,1);
    const n = f.requests.length;
    assert.equal(n,ops.length);
    assert.ok(!JSON.stringify(f.requests).includes(candidate));
    await f.text("那他怎么说的？");
    assert.ok(!f.requests[n]!.system.includes(candidate));
    if (!prose) assert.ok(!JSON.stringify(f.requests[n]).includes(candidate));
    assert.match(f.requests[n]!.system,/no_commit|interrupted/);
    if (f.reads.length) {
      assert.match(f.requests[n]!.system,/项目回信/);
      assert.ok(!JSON.stringify(f.requests[n]).includes(event));
    }
    assert.deepEqual(f.writes,[]);
  });
}

for (const mode of ["text","local","delegate"] as const) {
  test("text and voice preserve prose without allowing an invented confirmation · "+mode,async t=>{
    const steps = [tool("confirm_action", {text:falseDelivery}),finish(),response(warm)];
    const f = await setup(t,()=>steps.shift()!);
    const call = {deviceId:admin.id};
    const signal = AbortSignal.timeout(4000);
    const request = async (text: string) => {
      if (mode === "text") return (await f.text(text)).text;
      if (mode === "local") return f.a.speakTurn(text,{call,signal});
      f.a.voiceLine("user",text,undefined,call);
      const script=await f.a.delegate("untrusted",[{role:"user",content:text}],signal,call);
      assert.ok(!script.keep.includes(falseDelivery));
      return script.say;
    };
    assert.ok(!(await request("帮我捎个口信")).includes(falseDelivery));
    assert.equal(await request("今晚怕睡不着"),warm);
    assert.equal(f.requests.length, 3);
    assert.match(JSON.stringify(f.requests[1]!.messages),/没有此项授权/);
    assert.ok(!JSON.stringify(f.requests).includes(falseDelivery));
    assert.ok(!JSON.stringify(f.requests[2]).includes(warm));
    assert.deepEqual(f.reads,[]);
    assert.deepEqual(f.writes,[]);
  });
}

test("a tool result outranks a later guess, and a query renders the actual record without a prose vote",async t=>{
  const f=fixture(t);
  f.enqueue(tool("set_reminder",{text:"浇花",in_minutes:30}),response(falseDelivery));
  const answer = await f.send("半小时后提醒我浇花");
  assert.match(answer.dialogue!.records!,/提醒已记录/);
  assert.equal(answer.text, falseDelivery);
  assert.ok(!assistantReplyParts(answer)!.records.includes(falseDelivery));
  assert.ok(assistantReplyParts(answer)!.passage.includes(falseDelivery));
  const target=f.assistant.state().affairs![0]!.id;
  f.enqueue(tool("read_execution",{target,via:"context",subject:"浇花"}),response(falseDelivery));
  const evidence=await f.send("确认一下这件事");
  assert.equal(evidence.replyOrigin, "conversation");
  assert.doesNotMatch(evidence.text, /浇花|已保存/);
  f.enqueue(tool("search_execution", { query: "浇" }), tool("read_execution", { target }), showExecution(target, "浇"));
  assert.match((await f.send("浇的事情查一下")).text, /浇花.*已保存/);
  assert.ok(!f.requests[2]!.system.includes(falseDelivery));
  assert.equal(evidence.sources, undefined);
  assert.equal(evidence.text, falseDelivery);
  assert.deepEqual(f.sends,[]);
});

test("unavailable model reports a real pending card and the owner can cancel without a model",async t=>{
  const f=fixture(t);
  await f.schedule("捎一句回头看",{work:{ref:f.agent.key,message:"回头看"}});
  const id=f.draft()!.id;
  f.assistant.setModelRuntime(undefined);
  const result=await f.send("算了，别发");
  assert.match(result.text,/待确认.*取消/);
  assert.equal(f.draft()?.state,"pending");
  await f.assistant.decide(id,"cancel","admin");
  assert.equal(f.draft()?.state,"cancelled");
  assert.deepEqual(f.sends,[]);
});
