import assert from "node:assert/strict";
import test from "node:test";
import { call, grant, setup } from "./owner-fixture.ts";
import { fixture, plan, commit, finish, time as at, tool, stamp } from "./commitment-fixture.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { amendedIn, atOwnerPosition, choiceFor, replaceIn } from "./work-choice-fixture.ts";
import { additionFor } from "./appointment-choice-fixture.ts";

type Ref = {id:string; version:number};
type Open = {id:string; parts:{text:string;source:Ref;conditions:{item:string;authored:string}[]}[]};
const open = (req: LlmRequest): Open[] =>
  JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
function selected(groups: Open[], text: string) {
  const rows = groups.flatMap(g => g.parts).filter(p => p.text === text);
  assert.equal(rows.length, 1, text);
  return rows[0]!;
}
function updated(req: LlmRequest): Open[] {
  const content = req.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && !content[0].is_error);
  return JSON.parse(content[0].content).pending;
}
const part = (text: string, source?:Ref) => ({purpose:"life", text, source});
const reminder = (text:string,hour:number,source?:Ref) => ({ op:"reminder",text,at:at(hour),source });

const ask = (parts:unknown[],extra={}) => tool("ask_owner",{need:"time",parts,...extra});
const first = "拿纸盒", second = "挂纱窗", changed = "拿棉布";
const pieces = [part(first),part(second)];

for (const reverse of [false,true]) {
  test("batch matches retained appointments before consuming a changed item, reversed="+reverse,async t=>{
    const f=fixture(t,[]);
    f.enqueue(ask(pieces));
    await f.send(first+"，还有"+second);
    f.enqueue(req=>{
      const life=[reminder(changed,16),reminder(second,11)];
      return plan({continuation:open(req)[0]!.id,life:reverse?life.reverse():life});
    },req=>{
      assert.deepEqual(choiceFor(req,changed).options.map(row=>row.text),[first]);
      return tool("update_work",{parts:[{...part(changed,replaceIn(req,first,changed)),conditions:["四点"]}]});
    },req=>{
      const life=[
        { ...reminder(changed,16,amendedIn(req,first,changed)), basis:[{authored:"四点"}] },
        { ...reminder(second,11,selected(updated(req),second).source), basis:[{authored:"十一点"}] },
      ];
      return plan({life:reverse?life.reverse():life});
    },commit(),finish());
    const result=await f.send(first+"换成"+changed+"，四点。另一件十一点。");
    assert.equal(f.requests.length,6);
    assert.deepEqual(f.assistant.state().affairs!.map(x=>[x.text,x.dueAt]).sort(),
      [[changed,stamp(16)],[second,stamp(11)]].sort(),result.text);
    assert.equal(f.assistant.state().items[0]!.clarification?.state,"resolved");
    assert.deepEqual(f.sends,[]);
  });

  test("a new message replaces only its matching recipient, reversed="+reverse,async t=>{
    const [a,b]=["pc/runtime:s0","pc/runtime:s1"] as const;
    const items=[{purpose:"message",text:first,recipients:[a]},{purpose:"message",text:second,recipients:[b]}];
    const ops=[ask(items,{need:"selection"})];
    const f=await setup(t,req=>{
      if (ops.length) return ops.shift()!;
      if (req.messages.length>5) return req.messages.length === 7 ? commit() : call("finish_turn");
      if (req.messages.length===3) {
        return tool("update_work",{parts:[{purpose:"message",text:changed,recipients:[a],source:replaceIn(req,first,changed)}]});
      }
      if (req.messages.length===5) {
        const work=[{ref:a,message:changed,source:amendedIn(req,first,changed)},{ref:b,message:second}];
        return plan({work:reverse?work.reverse():work});
      }
      const work=[{ref:a,message:changed},{ref:b,message:second}];
      return plan({continuation:open(req)[0]!.id,work:reverse?work.reverse():work});
    });
    grant(f.a,f.agents[0]!); grant(f.a,f.agents[1]!);
    await f.text(first+"。还有"+second);
    const result=await f.text("只把前一句换成"+changed);
    assert.deepEqual(f.a.state().items.flatMap(x=>x.action?[[x.action.agent,x.action.text]]:[]).sort(),
      [[a,changed],[b,second]],result.text);
    assert.deepEqual(f.reads.sort(),["s0","s1"]);
    assert.deepEqual(f.writes,[]);
  });
}

for (const initial of ["group and source","source alone"]) {
  test("successive corrections keep sibling version and retire every earlier source · "+initial, async t=>{
    const f=fixture(t,[]);
    f.enqueue(ask(pieces));
    await f.send(first+"，也要"+second);
    let stale!:Ref, sibling!:Ref;
    for(const [i,text] of [changed,"关水阀","带药盒"].entries()) {
      const read = (req:LlmRequest) => {
        const job=open(req)[0]!;
        const target=job.parts[0]!.source;
        if(i===0){stale=target;sibling=job.parts[1]!.source;}
        assert.equal(target.id,stale.id);
        assert.equal(target.version,i+1);
        assert.deepEqual(job.parts[1]!.source,sibling);
        const from = atOwnerPosition(req, [first,changed,"关水阀"][i]!, 1);
        assert.deepEqual(from.source, target);
        return ask([{...part(text), ...from, conditions:[]}],initial === "source alone" ? {} : {continuation:job.id});
      };
      f.enqueue(read);
      await f.send("第一件改为"+text);
    }
    const five = (source: Ref) => ({...reminder("带药盒",17,source), basis:[{authored:"下午五点"}]});
    await f.schedule("下午五点",{life:[five(stale)]});
    assert.equal(f.assistant.state().affairs!.length,0);
    f.enqueue(req=>{
      const current=open(req)[0]!;
      assert.deepEqual(current.parts[0]!.source,{id:stale.id,version:4});
      assert.deepEqual(current.parts[1]!.source,sibling);
      return tool("dismiss_request",{target:current.id,source:sibling});
    },finish());
    await f.send("第二件作罢");
    await f.schedule("下午五点",{life:[five({id:stale.id,version:4})]});
    for (const text of [first,second,changed,"关水阀"]) await f.schedule("还有呢",{life:[reminder(text,19)]});
    assert.deepEqual(f.assistant.state().affairs!.map(x=>x.text),["带药盒"]);
    assert.equal(f.assistant.state().affairs![0]!.dueAt,stamp(17));
    assert.equal(f.pending(),0);
  });
}

test("two independent same-purpose jobs stay separate, a targeted dismissal selects a single source",async t=>{
  const f=fixture(t,[]);
  for (const x of [first,second]) {
    f.enqueue(ask([part(x)]));
    if (x === second) f.enqueue(req => {
      assert.equal(choiceFor(req,second).canAdd,true);
      return ask([{ ...part(second), source:{ ...choiceFor(req,second).create, request:"另外一件，"+second } }]);
    });
    await f.send("另外一件，"+x);
  }
  f.enqueue(req=>{
    const pending = open(req);
    assert.equal(pending.length,2);
    return tool("dismiss_request",{target:pending[0]!.id,source:pending[0]!.parts[0]!.source});
  },finish());
  await f.send("第一件不用了。");
  f.enqueue(req=>plan({life:[reminder(second,15,selected(open(req),second).source)]}),finish());
  await f.send("继续第二件");
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)),/work_schedule_required/);
  assert.deepEqual(f.assistant.state().affairs,[]);
  f.enqueue(req=>plan({life:[{
    ...reminder(second,15,selected(open(req),second).source),basis:[{authored:"下午三点"}],
  }]}),commit(),finish());
  await f.send("第二件就下午三点。");
  await f.schedule("第一件呢",{life:[reminder(first,16)]});
  assert.deepEqual(f.assistant.state().affairs!.map(x=>x.text),[second]);
  assert.equal(f.assistant.state().affairs![0]!.dueAt,stamp(15));
});

test("ambiguous replacements need one explicit correction before a versioned batch can act",async t=>{
  const f=fixture(t,[]);
  f.enqueue(ask(pieces));
  await f.send(first+"和"+second);
  const edits=["取雨伞","送钥匙"];
  const times=["下午一点","下午两点"];
  const proposal = (job:Open, pinned:boolean) => plan({continuation:job.id,
    life:edits.map((text,i)=>({
      ...reminder(text,13+i,pinned?job.parts[i]!.source:undefined),
      ...(pinned && {basis:[{authored:times[i]}]}),
    }))});
  f.enqueue(req=>proposal(open(req)[0]!,false),finish());
  const raw="两件都换成"+edits.join("和");
  assert.match((await f.send(raw)).text,/无法唯一核对/);
  assert.deepEqual(f.assistant.state().affairs,[]);
  f.enqueue(req=>proposal(open(req)[0]!,true),req=>{
    const content=req.messages.at(-1)!.content;
    assert.ok(Array.isArray(content)&&content[0]?.type==="tool_result"&&content[0].is_error);
    assert.equal(JSON.parse(content[0].content).code,"work_amendment_required");
    assert.deepEqual(f.assistant.state().affairs,[]);
    return tool("update_work",{parts:edits.map((text,i)=>({
      ...part(text), ...atOwnerPosition(req, [first,second][i]!, i+1), conditions:[]
    }))});
  },req=>{
    const content=req.messages.at(-1)!.content;
    assert.ok(Array.isArray(content)&&content[0]?.type==="tool_result"&&!content[0].is_error);
    return proposal(JSON.parse(content[0].content).pending[0],true);
  },commit(),finish());
  await f.send(raw+"，按顺序分别定在"+times.join("和")+"。");
  assert.deepEqual(f.assistant.state().affairs!.map(a=>a.text).sort(),[...edits].sort());
  assert.deepEqual(f.assistant.state().affairs!.map(a=>[a.text,a.dueAt]).sort(),
    edits.map((text,i)=>[text,stamp(13+i)]).sort());
  assert.equal(f.pending(),0);
});

test("a version cannot be reused across appointments, or rebound from private to outbound",async t=>{
  const f=fixture(t);
  f.enqueue(ask(pieces));
  await f.send(first+"和"+second);
  for (const wrong of ["foreign","cross","reused"]) {
    f.enqueue(req=>{
      const ref=open(req)[0]!.parts[0]!.source;
      if(wrong==="cross")return plan({work:{ref:f.agent.key,message:changed,source:ref}});
      return plan({life:wrong==="foreign"?[reminder(first,12,{id:"no-such-slot",version:1})]:
        [reminder(first,12,ref),reminder(first,14,ref)]});
    },finish());
    await f.send("改成"+changed);
  }
  assert.equal(f.assistant.state().affairs!.length,0);
  assert.deepEqual(f.reads,[]);
  assert.deepEqual(f.sends,[]);
});

test("life and message corrections have stable purposes even after partial failure",async t=>{
  const f=fixture(t);
  const msg=(text:string)=>({purpose:"message",text,recipients:[f.agent.key]});
  const parts=[part(first),msg(second)];
  f.enqueue(ask(parts));
  await f.send(first+"和"+second);
  f.onRead(()=>{throw Error("offline");});
  f.enqueue(req=>plan({continuation:open(req)[0]!.id,life:[reminder(first,16)],work:{ref:f.agent.key,message:changed}}),
    req=>tool("update_work",{parts:[{...msg(changed),source:replaceIn(req,second,changed)}]}),
    req=>plan({life:[{...reminder(first,16,selected(updated(req),first).source),basis:[{authored:"下午四点"}]}],
      work:{ref:f.agent.key,message:changed,source:amendedIn(req,second,changed)}}),
    commit(),finish());
  await f.send(second+"改成"+changed+"，"+first+"定在下午四点，其余照常");
  assert.equal(f.assistant.state().affairs!.length,1);
  assert.equal(f.assistant.state().affairs![0]!.dueAt,stamp(16));
  f.onRead(()=>{});
  await f.schedule("再试一次",{work:{ref:f.agent.key,message:second}});
  assert.equal(f.reads.length,1);
  assert.equal(f.draft(),undefined);
  await f.schedule("再试一次",{work:{ref:f.agent.key,message:changed}});
  assert.equal(f.draft()?.text,changed);
  assert.equal(f.assistant.state().affairs!.length,1);
  assert.deepEqual(f.sends,[]);
});

test("correcting one slot keeps the time supplied for another, without authorizing background", async t => {
  const f = fixture(t, []);
  f.enqueue(ask([part(first), { ...part(second), conditions: ["三点"] }]));
  await f.send("三点" + second + "，另外到时候" + first);
  // Both pending slots could be edited. Supply the intended version.
  f.enqueue(req => {
    const job = open(req)[0]!;
    return ask([{ ...part(changed, job.parts[0]!.source), conditions: [] }], { continuation: job.id });
  });
  await f.send(first + "改成" + changed);
  const before = f.requests.length;
  f.enqueue(req => {
    const kept = selected(open(req), second);
    const original = kept.conditions.filter(c => c.authored.includes("三点"));
    assert.equal(original.length, 1);
    const { item, authored } = original[0]!;
    return plan({ life: [
      { ...reminder(second, 15, kept.source), resume: "另一件五点", basis: [{ item, authored }] },
      { ...reminder(changed, 17, selected(open(req), changed).source), basis: [{ authored: "五点" }] },
    ] });
  }, commit(), finish());
  await f.send("另一件五点");
  const jobs = open(f.requests[before]!);
  assert.equal(jobs.length, 1);
  assert.match(JSON.stringify(jobs), /三点/);
  assert.ok(!JSON.stringify(jobs).includes(first));
  assert.deepEqual(f.assistant.state().affairs!.map(x => x.text).sort(), [changed, second].sort());
  assert.deepEqual(f.assistant.state().affairs!.map(x => [x.text, x.dueAt]).sort(),
    [[changed, stamp(17)], [second, stamp(15)]].sort());
});

test("paging never retires an older request or drops the first condition", async t => {
  const f = fixture(t, []);
  const names = Array.from({ length: 13 }, (_, i) => "事项【" + i + "】");
  for (const text of names) {
    f.enqueue(ask([{ ...part(text), source: "new" }], { mode:"new" }));
    await f.send(text);
  }
  const marked = f.assistant.state().items.filter(i => i.clarification);
  assert.equal(marked[0]!.clarification?.state, "open");
  assert.equal(marked.filter(i => i.clarification?.state === "open").length, 13);
  for (let i = 0; i < 9; i++) {
    f.enqueue(req => {
      const job = open(req).find(j => j.parts[0]!.text === names[1])!;
      return ask([], { continuation: job.id });
    });
    await f.send("补充【" + i + "】");
  }
  const before = f.requests.length;
  f.enqueue(req => plan({ life: [reminder(names[1]!, 16, selected(open(req), names[1]!).source)] }), finish());
  await f.send("开始吧");
  assert.match(JSON.stringify(f.requests.at(-1)!.messages.at(-1)), /work_schedule_required/);
  assert.deepEqual(f.assistant.state().affairs, []);
  const visible = open(f.requests[before]!);
  assert.equal(visible.length, 12);
  assert.ok(JSON.stringify(visible).includes("补充【0】"));
  for (let i = 1; i < 9; i++) assert.ok(JSON.stringify(visible).includes("补充【" + i + "】"));
  f.enqueue(req => plan({ life: [{
    ...reminder(names[1]!, 16, selected(open(req), names[1]!).source), basis: [{ authored: "下午四点" }],
  }] }), commit(), finish());
  await f.send(names[1] + "下午四点提醒。");
  f.enqueue(tool("search_work", { query: names[0] }), req => {
    assert.ok(JSON.stringify(req.messages.at(-1)).includes(names[0]!));
    const result = req.messages.at(-1)!.content;
    assert.ok(Array.isArray(result) && result[0]?.type === "tool_result");
    const [group] = JSON.parse(result[0].content.split("\n")[0]!) as Open[];
    const source = group!.parts.find(p => p.text === names[0])!.source;
    return plan({ life: [{ ...reminder(names[0]!, 15, source), basis: [{ authored: "下午三点" }],
      addition: additionFor(req, "reminder", "最早那件下午三点") }] });
  }, commit(), finish());
  await f.send("最早那件下午三点。");
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.text).sort(), [names[0], names[1]]);
  assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]).sort(),
    [[names[0], stamp(15)], [names[1], stamp(16)]].sort());
});

for (const order of ["recipient first", "time first"]) {
  test("a follow-up asks for the other field and keeps the first answer · " + order, async t => {
    const recipients = ["pc/runtime:s0", "pc/runtime:s1"];
    const list = [part(first), { purpose: "message", text: second, recipients }];
    const timing = order === "time first";
    const askWhen = { need: "time", focus: first }, askWho = { need: "recipient" };
    const steps: Array<LlmResult | ((req: LlmRequest) => LlmResult)> = [req => ask([
      { ...list[0], addition: additionFor(req, "pending", "并提醒我" + first) }, list[1],
    ], timing ? askWhen : askWho)];
    const f = await setup(t, req => {
      const step = steps.shift();
      if (step) return typeof step === "function" ? step(req) : step;
      const groups = open(req);
      if (!timing) return ask([], { continuation: groups[0]!.id, ...askWhen });
      return ask([
        { ...part(first, selected(groups, first).source), conditions: ["下午四点"], retireConditions: [] },
        { ...list[1], source: selected(groups, second).source },
      ], { continuation: groups[0]!.id, ...askWho });
    });
    grant(f.a, f.agents[0]!);
    grant(f.a, f.agents[1]!);
    const a = await f.text("替我捎句话" + second + "，并提醒我" + first);
    const answer = timing ? "下午四点" : "配音";
    const b = await f.text(answer);
    assert.match(a.text, timing ? /几点/ : /重构.*配音/);
    assert.match(b.text, timing ? /重构.*配音/ : /几点/);
    assert.doesNotMatch(b.text, timing ? /几点/ : /重构.*配音/);
    steps.push(req => {
      const groups = open(req);
      const job = selected(groups, first);
      const known = job.conditions.filter(c => c.authored === "下午四点");
      assert.equal(known.length, timing ? 1 : 0);
      const basis = timing ? [{ item: known[0]!.item, authored: known[0]!.authored }] : [{ authored: "下午四点" }];
      const life = [{ op: "reminder", text: first, at: "2026-02-10T16:00", source: job.source, basis, ...(timing && { resume: "配音" }) }];
      return plan({ life, work: { ref: recipients[1], message: second, source: selected(groups, second).source } });
    }, commit(), finish());
    await f.text(timing ? "配音" : "下午四点");
    assert.ok(JSON.stringify(open(f.requests[2]!)).includes(answer));
    assert.equal(f.a.state().items.find(i => i.action)?.action?.agent, recipients[1]);
    assert.deepEqual(f.a.state().affairs!.filter(a => a.text === first).map(a => a.dueAt),
      [Date.parse("2026-02-10T16:00+08:00")]);
    assert.deepEqual(f.writes, []);
  });
}
