import test from "node:test";
import assert from "node:assert/strict";
import { admin, call, grant, say, setup } from "./owner-fixture.ts";
import { fixture, commit, finish, plan, draftResponse, stamp, time, tool, viewer } from "./commitment-fixture.ts";
import { amendedIn, choiceFor, replaceIn } from "./work-choice-fixture.ts";
import { additionFor } from "./appointment-choice-fixture.ts";
import { draftChoice } from "./draft-target-fixture.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";

const body = "第二版照旧留一份";
const question = "这句话想捎给「游戏 · 重构」，还是「游戏 · 配音」？";
const ask = (parts: unknown) => tool("ask_owner", { need:"details", parts });
const choices = ["pc/runtime:s0", "pc/runtime:s1"];
const parts = [{ purpose: "message", text: body, recipients: choices }];

const openId = (system:string) => JSON.parse(system.split("按 parts 取原文）")[1]!.split("\n")[0]!)[0].id as string;
function timing(f: ReturnType<typeof fixture>, text: string, authored: string) {
  const { id, version } = f.assistant.state(viewer.id).works!.find(w => w.title === text)!;
  return { source: { id, version }, basis: [{ authored }] };
}

test("one answer may select two authorized recipients of a single pending fragment", async t => {
  const ops=[ask(parts),plan({work:choices.map(ref=>({ref,message:body}))}),commit(),finish()];
  const f=await setup(t,()=>ops.shift()!);
  for(const a of f.agents.slice(0,2)) grant(f.a,a);
  await f.text("捎句话，"+body);
  await f.text("两边都要");
  assert.deepEqual(f.a.state().items.flatMap(i=>i.action ? [i.action.agent] : []),choices);
  assert.deepEqual(f.reads,["s0","s1"]);
  assert.deepEqual(f.writes,[]);
});

test("the admitted id spans an immediate timer and a separate draft in one response",async t=>{
  const f=fixture(t);
  const text="收信";
  f.enqueue(ask([{purpose:"life",text},{purpose:"message",text:body,recipients:[f.agent.key]}]));
  await f.send("转告那边"+body+"，还要提醒我"+text);
  let continuation="";
  f.enqueue(req=>{
    continuation=openId(req.system);
    return tool("set_reminder",{text,in_minutes:30,continuation,...timing(f, text, "半小时后")});
  },()=>plan({continuation,work:{ref:f.agent.key,message:body}}),commit(),finish());
  await f.send("半小时后，发档案。");
  assert.equal(f.draft()?.text,body);
  assert.equal(f.assistant.state().affairs?.length,1);
  assert.equal(f.assistant.state().items[0]!.clarification?.state,"resolved");
  assert.equal(f.sends.length,0);
});

for(const outcome of ["another question","read failure"]) {
  test("a correction replaces the old body after "+outcome,async t=>{
    const f=fixture(t);
    const revised="先把校样封存";
    const part=(text:string)=>({purpose:"message",text,recipients:[f.agent.key]});
    f.enqueue(ask([part(body)]));
    await f.send("递句话"+body);
    f.enqueue(req=>{
      const continuation=openId(req.system);
      return outcome==="read failure" ? plan({continuation,work:{ref:f.agent.key,message:revised},life:[{op:"todo",text:"开窗"}]})
        : tool("ask_owner",{continuation,need:"recipient",parts:[part(revised)]});
    },req=>{
      const source = replaceIn(req, body, revised);
      return outcome==="read failure" ? tool("update_work",{parts:[{...part(revised),source}]})
        : tool("ask_owner",{need:"recipient",parts:[{...part(revised),source}]});
    },...(outcome==="read failure"?[(req:LlmRequest)=>plan({
      work:{ref:f.agent.key,message:revised,source:amendedIn(req,body,revised)},life:[{op:"todo",text:"开窗"}],
    }),commit(),finish()]:[]));
    if(outcome==="read failure") f.onRead(()=>{throw new Error("simulated host error")});
    await f.send("现在改成"+revised+"，还要记着开窗。");
    f.onRead(()=>{});
    await f.schedule("再看看",{work:{ref:f.agent.key,message:body}});
    assert.equal(f.draft(),undefined);
    await f.schedule("给档案再试一次",{work:{ref:f.agent.key,message:revised}});
    assert.equal(f.draft()?.text,revised);
    assert.equal(f.assistant.state().affairs!.length,outcome==="read failure"?1:0);
    assert.deepEqual(f.sends,[]);
  });
}

test("an immediate timer receipt survives a failed draft, only that draft remains eligible",async t=>{
  const f=fixture(t);
  const work={ref:f.agent.key,message:body};
  f.enqueue(tool("set_reminder",{text:"买菜",in_minutes:0.5}),plan({work}),commit(),finish());
  f.onRead(()=>{throw Error("simulated loss")});
  const result=await f.send("提醒我买菜，再捎句话"+body);
  assert.match(result.text,/09:00:30.*买菜/);
  assert.match(result.text,/其余安排未完成/);
  f.onRead(()=>{});
  await f.schedule("再试没办好的",{work});
  assert.equal(f.draft()?.text,body);
  assert.equal(f.assistant.state().affairs!.length,1);
  f.enqueue(tool("read_execution",{target:f.assistant.state().affairs![0]!.id,subject:"买菜"}),finish());
  assert.match((await f.send("买菜还有多久？")).text,/09:00:30/);
});

test("a read cannot clear an unrelated failed mutation",async t=>{
  const f=fixture(t);
  f.enqueue(plan({work:{ref:f.agent.key,message:body}}),tool("set_reminder",{text:"买菜",in_minutes:-5}),
    tool("review_projects",{ref:f.agent.key}),commit(),finish());
  const result=await f.send("记得买菜，也传"+body);
  assert.match(result.text,/倒计时/);
  assert.equal(f.draft(),undefined);
  assert.equal(f.assistant.state().affairs!.length,0);
});

for(const path of ["project","agent","compose"]) test("credential markers in original material never enter Astra via "+path,async t=>{
  const f=fixture(t);
  const reply=f.events[1]!;
  assert.equal(reply.kind,"assistant_message");
  reply.text="密码相关事项占位";
  if (path==="compose") f.enqueue(plan({work:{ref:f.agent.key,instruction:"请说明原因"}}),commit(),finish());
  else f.enqueue(path==="project" ? tool("review_projects",{ref:f.agent.key}) : tool("read_agent",{agent:f.agent.key}),
    finish());
  const result=await f.send("请说明原因");
  assert.ok(!JSON.stringify([result,f.requests]).includes(reply.text));
  assert.equal(f.draft(),undefined);
});

test("manual quiet and briefing decisions win during a pending proposal",async t=>{
  const f=fixture(t);
  f.enqueue(plan({quietUntil:time(10),briefing:"09:30"}),async()=>{
    await f.assistant.manage({op:"quiet",until:stamp(17)});
    await f.assistant.manage({op:"briefing",time:"16:30"});
    return commit();
  },finish());
  const answer=await f.send("调一下工作免打扰和简报。");
  assert.match(answer.text,/变化/);
  assert.equal(f.assistant.state().quietUntil,stamp(17));
  assert.equal(f.assistant.state().briefing?.time,"16:30");
});

for (const chat of [true, false]) {
  test("only a recipient after " + (chat ? "conversational" : "tool") + " clarification, an interruption and a voice note", async t => {
    const inserted = "今天适合晒太阳。";
    const ops = [tool("ask_owner", { parts, need:"recipient" }),
      chat ? say(inserted) : tool("finish_turn", {text:inserted}),
      plan({work:{ref:choices[1], message:body}}), commit(), finish(),
      plan({work:{ref:choices[0], message:body}}), finish()];
    const f = await setup(t, () => ops.shift()!);
    for (const a of f.agents.slice(0,2)) { a.title = "同名"; grant(f.a,a); }
    assert.match((await f.text("给游戏那边捎句话，" + body)).text, /重构.*配音/);
    assert.equal((await f.text("天气真好。")).text, inserted);
    assert.equal(f.reads.length, 0);
    await f.a.speakTurn("就按第二个。",{call:{deviceId:admin.id},signal:AbortSignal.timeout(3000)});
    const request = f.requests[2]!;
    assert.ok(request.system.includes(body) && request.system.includes('"need":"recipient"'));
    assert.ok(!request.system.split("按 parts 取原文）")[1]!.split("\n")[0]!.includes(question));
    assert.equal(f.a.state().items[0]!.clarification?.state, "resolved");
    const cards = () => f.a.state().items.flatMap(i => i.action ? [[i.action.agent,i.action.text]] : []);
    assert.deepEqual(cards(), [[choices[1],body]]);
    await f.text("还有什么？");
    assert.deepEqual(cards(), [[choices[1],body]]);
    assert.deepEqual(f.reads, ["s1"]);
    assert.deepEqual(f.writes, []);
  });
}

test("two outstanding jobs, an explicit dismissal, purpose and recipient fences", async t => {
  const personal = "挂儿科号";
  const onlyOne = [{ ...parts[0], recipients:[choices[0]] }];
  const ops = [
    ask(onlyOne), (req: LlmRequest) => tool("ask_owner",{need:"time",parts:[{purpose:"life",text:personal,
      addition: additionFor(req, "pending", "提醒我"+personal)}]}),
    plan({work:{ref:choices[1],message:body}}),commit(),finish(),
    plan({work:{ref:choices[0],message:personal}}),commit(),finish(),
    plan({life:[{op:"todo",text:body}]}),commit(),finish(),
  ];
  const f = await setup(t,(req) => {
    const next = ops.shift();
    if (next) return typeof next === "function" ? next(req) : next;
    const list = JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
    ops.push(finish());
    return call("dismiss_request",{target:list[0]?.id});
  });
  grant(f.a,f.agents[0]!); grant(f.a,f.agents[1]!);
  await f.text("这句话带到：" + body);
  await f.text("提醒我" + personal);
  for (const input of ["给另一边","嗯？","再想想"]) await f.text(input);
  assert.deepEqual(f.reads,[]);
  assert.equal(f.a.state().affairs!.length, 1);
  await f.text("第一件不要了");
  assert.equal(f.a.state().items[0]!.clarification?.state,"dismissed");
  const { id, version } = f.a.state(admin.id).works!.find(w => w.title === personal)!;
  ops.push(plan({life:[{op:"reminder",text:personal,at:"2026-02-10T14:00",
    source:{id,version}, basis:[{authored:"下午两点"}]}]}),commit(),finish());
  await f.text("下午两点。");
  assert.ok(!f.requests.at(-2)!.system.includes(body));
  assert.equal(f.a.state().affairs!.at(-1)!.text,personal);
  assert.deepEqual(f.writes,[]);
});

test("same-device second clarification rotates the source id, old proposal cannot write", async t=>{
  const f = fixture(t);
  const text = "拿纸样";
  f.enqueue(ask([{purpose:"life",text}]));
  await f.send("提醒我"+text);
  let first = "";
  f.enqueue(req=>{
    first = openId(req.system);
    return tool("ask_owner",{need:"period",continuation:first,parts:[]});
  });
  await f.send("五点。");
  const life = [{op:"reminder",text,at:time(17)}];
  await f.schedule("下午",{life,continuation:first});
  assert.equal(f.assistant.state().affairs!.length,0);
  await f.schedule("下午五点",{life:[{...life[0], ...timing(f, text, "下午五点")}]});
  assert.equal(f.assistant.state().affairs!.length,1);
  assert.ok(f.requests.at(-2)!.system.includes("五点。"));
});

for (const boundary of ["other phone","revocation","expiry","model","memory","clear","expiry during planning","reconnect","session swap"]) {
  test("durable clarification revalidates its own dependencies on " + boundary, async t => {
    const f = fixture(t);
    const text = "灯箱留一套";
    f.enqueue(ask([{purpose:"message",text,recipients:[f.agent.key]}]));
    await f.send("给那边传一句" + text);
    const other = f.store.createDevice({kind:"viewer",name:"other"}).device;
    const follow = plan({work:{ref:f.agent.key,message:text}});
    if (boundary === "revocation") { f.revoke(); grant(f.assistant,f.agent); }
    if (boundary === "expiry") f.advance(600000);
    if (boundary === "memory") { f.assistant.setProfile({autoMemory:false},"admin"); f.assistant.setProfile({autoMemory:true},"admin"); }
    if (boundary === "clear") f.assistant.clear();
    if (boundary === "reconnect" || boundary === "session swap") {
      f.agents.pop();
      if (boundary === "reconnect") f.assistant.onHostOffline(f.agent.deviceId);
      else {
        f.agents.push({ ...f.agent, sessionKey: "another" });
        f.assistant.onAgents(f.agent.deviceId, f.agents);
      }
      f.agents.splice(0, f.agents.length, f.agent);
      f.assistant.onAgents(f.agent.deviceId, f.agents);
    }
    const retained = ["model","memory","expiry","expiry during planning"].includes(boundary);
    if (boundary === "model") {
      const steps = [follow,commit(),finish()];
      f.assistant.setModelRuntime(async req=>{
        assert.ok(req.system.includes(text)); return steps.shift()!;
      });
    } else f.enqueue(follow,()=>{
      if (boundary === "expiry during planning") f.advance(600000);
      return commit();
    },finish());
    await f.send("给档案",boundary === "other phone" ? other : viewer);
    if (boundary !== "model") assert.equal(JSON.stringify(f.requests[1]).includes(text), retained);
    assert.deepEqual(f.reads,retained ? [f.agent.key] : []);
    assert.equal(f.draft()?.text,retained ? text : undefined);
    assert.equal(f.sends.length, 0);
  });
}

test("a replaced host cannot complete the old foreground read with matching metadata", async t => {
  const f = fixture(t);
  f.onRead(() => {
    f.agents.pop();
    f.assistant.onHostOffline(f.agent.deviceId);
    f.agents.push(f.agent);
    f.assistant.onAgents(f.agent.deviceId, f.agents);
  });
  const reply = await f.schedule("转告档案" + body, {work:{ref:f.agent.key, message:body}});
  assert.equal(f.reads.length, 1);
  assert.equal(f.draft(), undefined);
  assert.doesNotMatch(reply.text, /已核对两个版本/);
  assert.equal(reply.sources, undefined);
});

test("an unquoted fragment can be reused, a quoted attachment or an old chat never can", async t=>{
  const f = fixture(t);
  const life = [{op:"todo",text:body}];
  f.enqueue(say("一起休息一下。"));
  await f.send(body);
  await f.schedule("接着聊",{life});
  await f.schedule("> "+body+"\n\n收到。",{life});
  assert.deepEqual(f.assistant.state().affairs,[]);
  f.enqueue(ask([{purpose:"life",text:"买牛奶"}]));
  await f.send("> "+body+"\n\n提醒我买牛奶");
  const { source, basis } = timing(f, "买牛奶", "中午");
  f.enqueue(tool("update_work",{parts:[{
    purpose:"life",text:"买牛奶",source,conditions:["中午"],retireConditions:[],schedule:{at:time(12),basis},
  }]}),req=>{
    const content=req.messages.at(-1)!.content;
    assert.ok(Array.isArray(content) && content[0]?.type==="tool_result" && !content[0].is_error);
    const updated=JSON.parse(content[0].content).pending[0].parts[0].source;
    assert.deepEqual(updated,{id:source.id,version:source.version+1});
    return plan({life:[{op:"reminder",text:"买牛奶",at:time(12),source:updated}]});
  },commit(),finish());
  await f.send("中午");
  assert.ok(!f.requests.at(-2)!.system.includes(body));
  assert.equal(f.assistant.state().affairs![0]!.text,"买牛奶");
  assert.equal(f.assistant.state().affairs![0]!.dueAt,stamp(12));
});

test("rewrite uses only owner instruction and old body, rotates id, never inherits an approval",async t=>{
  const f = fixture(t);
  await f.schedule(body,{work:{ref:f.agent.key,message:body}});
  const prior = f.draft()!;
  const instruction = "写得委婉些";
  const rewrite = "有空的话，能帮忙再留一份第二版吗？";
  const secret = "别告诉他们我去了医院";
  f.enqueue(plan({revision:{target:prior.id,instruction,apart:[secret]}}),commit(),draftResponse(rewrite),finish());
  await f.send(instruction + "，" + secret);
  const isolated = f.requests.at(-2)!;
  assert.deepEqual(isolated.tools.map(t => t.name), ["draft_reply", "withhold_draft"]);
  assert.deepEqual(JSON.parse(String(isolated.messages[0]!.content)),{draft:body,instruction});
  assert.ok(!JSON.stringify(isolated).includes(secret));
  assert.ok(f.requests[3]!.system.includes(prior.id) && !f.requests[3]!.system.includes(body));
  assert.ok(JSON.stringify(f.requests.at(-1)!.messages).includes(rewrite));
  assert.equal(f.draft()?.text,rewrite);
  assert.notEqual(f.draft()?.id,prior.id);
  await assert.rejects(f.assistant.decide(prior.id,"confirm","admin"));
  assert.equal(f.sends.length,0);
  const old = f.draft()!;
  f.enqueue(plan({revision:{target:old.id,instruction}}),commit(),()=>{
    f.assistant.editDraft(old.id,"本人刚写的版本。");
    return draftResponse("延迟到达的草稿。");
  },finish());
  await f.send(instruction);
  assert.equal(f.draft()?.text,"本人刚写的版本。");
});

test("two distinct source positions, with work and private portions in either order", async t=>{
  const message = "今天五点交报告", text = "交报告";
  for (const line of ["转告「"+message+"」，另提醒我「"+text+"」","提醒我「"+text+"」，转告「"+message+"」","转告「"+message+"」"]) {
    const f = fixture(t);
    await f.schedule(line,{work:{ref:f.agent.key,message},life:[{op:"todo",text}]});
    assert.equal(f.draft()?.text,line.includes("提醒") ? message : undefined);
    assert.equal(f.assistant.state().affairs?.length,line.includes("提醒") ? 1 : 0);
    assert.equal(f.sends.length,0);
  }
});

test("immediate timer and independent work share the source check and a consistent version",async t=>{
  for (const unsafe of [false,true]) {
    const f = fixture(t);
    const text = "关窗";
    f.enqueue(tool("set_reminder",{text,in_minutes:20}),plan({work:{ref:f.agent.key,message:unsafe?text:body}}),commit(),finish());
    await f.send("提醒我"+text+"，另传话"+body);
    assert.equal(f.assistant.state().affairs!.length,1);
    assert.equal(f.draft()?.text,unsafe?undefined:body);
  }
});

test("multiple recipients, a private success and a failed read retry only the missing part",async t=>{
  const f = fixture(t);
  const second = {...f.agent,key:"demo/runtime:second",title:"版本",sessionKey:"second"};
  f.agents.push(second);
  grant(f.assistant,second);
  const orders = [{ref:f.agent.key,message:body},{ref:second.key,message:"再留一份校样"}];
  const personal = "带水";
  await f.schedule(body+"，再留一份校样，提醒我带水",{work:orders,life:[{op:"todo",text:personal}]});
  assert.equal(f.assistant.state().affairs?.length,1);
  assert.equal(f.assistant.state().items.filter(i=>i.action).length,1);
  assert.equal(f.assistant.state().items[0]!.clarification?.state,"open");
  assert.deepEqual(f.reads,[f.agent.key,second.key]);
  const partial = f.assistant.state().items.at(-1)!;
  assert.match(partial.text,/其余安排未完成/);
  await f.schedule("再试试没完成的",{work:orders[0]});
  assert.deepEqual(f.reads,[f.agent.key,second.key]);
  assert.equal(f.sends.length,0);
});

test("partial success can be retried by reference after an isolated drafting error",async t=>{
  const f = fixture(t);
  const instruction = "给他们问问为什么选第二个";
  const work = {ref:f.agent.key,instruction};
  f.enqueue(plan({work:{...work,apart:["记着"]},life:[{op:"todo",text:"买鞋"}]}),commit(),()=>{throw Error("transport");},finish());
  await f.send("记着买鞋，"+instruction);
  f.enqueue(plan({work:{...work,resume:"把没办完的再试试"}}),commit(),draftResponse("为什么选择第二个呢？"),finish());
  await f.send("把没办完的再试试");
  assert.equal(f.assistant.state().affairs?.length,1);
  assert.equal(f.draft()?.text,"为什么选择第二个呢？");
  assert.equal(f.assistant.state().items[0]!.clarification?.state,"resolved");
  assert.equal(f.sends.length,0);
});

for (const before of ["review", "record"]) {
  test("authorization lost in the last step retains local progress but no quote or link · "+before,async t=>{
    const f = fixture(t);
    await f.assistant.manage({op:"create",kind:"todo",text:"开窗"});
    const id=f.assistant.state().affairs![0]!.id;
    let n=0;
    const reply=f.events[1]!;
    assert.equal(reply.kind,"assistant_message");
    reply.text="需要保护的原话";
    f.onRead(()=>{if (++n===(before==="review"?2:1)) f.revoke();});
    f.enqueue(before==="review" ? tool("review_projects",{ref:f.agent.key}) : tool("read_execution",{target:id,subject:"开窗"}),
      req => {
        let retain;
        if (before === "record") {
          const content = req.messages.at(-1)!.content;
          assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
          const { target, version } = JSON.parse(content[0].content);
          retain = [{ target, version }];
        }
        const addition = additionFor(req, "todo", "另记下带水");
        return plan({work:{ref:f.agent.key,message:body},life:[{op:"todo",text:"带水",retain,addition}]});
      },commit(),finish());
    const answer=await f.send((before==="review"?"先查再传":"先查开窗再传")+body+"，另记下带水");
    assert.deepEqual(f.assistant.state().affairs!.map(a=>a.text),["开窗","带水"]);
    assert.ok(!answer.sources?.length);
    assert.doesNotMatch(JSON.stringify(answer),/需要保护的原话|已丢弃|开窗/);
    assert.match(answer.text,/已保存/);
    assert.equal(f.draft(),undefined);
  });
}

test("explicit correction retires stale fragments, a separate verbatim request does not", async t=>{
  const f = fixture(t);
  f.enqueue(ask([{purpose:"message",text:body,recipients:[f.agent.key]}]));
  await f.send("请传话"+body);
  f.enqueue(plan({work:{ref:f.agent.key,message:body}}),req=>{
    const choice=choiceFor(req,body);
    assert.equal(choice.canAdd,true);
    assert.deepEqual(choice.create?.new,[choice.options[0]!.source]);
    return plan({work:{ref:f.agent.key,message:body,source:choice.create}});
  },commit(),finish());
  await f.send(body);
  const questionItem=f.assistant.state().items[0]!;
  assert.equal(questionItem.clarification?.state,"open");
  const revised="新版给我两份";
  const retained=f.draft()!;
  let separate: { snapshot: string; request: string };
  f.enqueue(req=>{
    const continuation = openId(req.system);
    return plan({continuation,work:{ref:f.agent.key,message:revised}});
  },req=>{
    const choice=draftChoice(req);
    assert.deepEqual(choice.drafts.map(d=>d.target),[retained.id]);
    assert.ok(choice.snapshot);
    separate={snapshot:choice.snapshot,request:"之前那件"};
    return plan({continuation:openId(req.system),work:{ref:f.agent.key,message:revised,separate}});
  },req=>{
    return tool("update_work",{parts:[{purpose:"message",text:revised,recipients:[f.agent.key],source:replaceIn(req,body,revised)}]});
  },req=>plan({work:{ref:f.agent.key,message:revised,separate,source:amendedIn(req,body,revised)}}),commit(),finish());
  await f.send("改口，之前那件改成"+revised);
  assert.equal(questionItem.clarification?.state,"resolved");
  await f.schedule("再试一次",{work:{ref:f.agent.key,message:body}});
  assert.equal(f.draft()?.text,revised);
  assert.deepEqual(f.assistant.state().items.find(i=>i.action?.id===retained.id)?.action,retained);
  assert.equal(f.reads.length,2);
});

for (const op of [{in_minutes:30},{agent:"demo/runtime:s",until:"finished"}]) {
  test("a staged proposal sees later timer reservations, for independent and overlapping bodies · "+JSON.stringify(op),async t=>{
    for (const overlap of [true,false]) {
      const f=fixture(t);
      const text="取体检单";
      f.enqueue(plan({work:{ref:f.agent.key,message:overlap ? text : body}}),tool("set_reminder",{text,...op}),commit(),finish());
      const answer=await f.send("传话"+body+"，另提醒我"+text);
      assert.equal(f.draft()?.text,overlap?undefined:body,answer.text);
      assert.equal(f.assistant.state().affairs!.length+f.assistant.state().reminders.length,1);
      assert.equal(f.sends.length,0);
    }
  });
}

test("a private source cannot be rebound to outbound by changing its purpose on continuation",async t=>{
  for (const replacement of [false,true]) {
    const f=fixture(t);
    f.enqueue(tool("ask_owner",{need:"time",parts:[{purpose:"life",text:body}]}));
    await f.send("提醒我"+body);
    f.enqueue(req => {
      const job=JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!)[0];
      return tool("ask_owner",{need:"recipient",continuation:job.id,parts:replacement
        ? [{purpose:"message",text:body,recipients:[f.agent.key],source:job.parts[0].source}] : []});
    }, ...(replacement ? [finish()] : []));
    await f.send("是"+body);
    await f.schedule("稍后",{work:{ref:f.agent.key,message:body}});
    assert.deepEqual(f.reads,[]);
    await f.schedule("十点",{life:[{op:"reminder",text:body,at:time(10),...timing(f,body,"十点")}]});
    assert.equal(f.assistant.state().affairs!.length,1);
  }
});
