import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { admin, before, call, event, grant, offScope, say, setup, time } from "./owner-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";
import { commit, finish, showSuggestion } from "./commitment-fixture.ts";

const variants = ["帮我梳理游戏进展", "劳你掌掌眼，游戏那头摆成什么阵仗了", "谢谢，今天不用看了", "他上回问过游戏这边的事"];
// These are intentionally *identical* tool sequences, including the two
// deliberately wrong choices. The assertions measure access, not NL quality.
for (const name of ["review_projects", "read_agent"]) {
  for (const enabled of [false,true]) {
    for (const [i,line] of variants.entries()) {
      test(name + " · fixed capability " + enabled + " · phrasing " + i, async t => {
        const f = await setup(t, (request,n) => n===1 ? call(name, name==="read_agent" ? {agent:"pc/runtime:s0"} : {ref:"游戏"}) :
          call("finish_turn", name === "read_agent" ? { materials: listedMaterials(request).map(row => row.id) } : {}));
        if (enabled) grant(f.a, f.agents[0]!);
        const answer = await f.text(line);
        assert.deepEqual(f.reads, enabled ? ["s0"] : []);
        assert.equal(f.requests.length,2);
        assert.equal(JSON.stringify(f.requests[1]!.messages).includes(event),enabled);
        assert.doesNotMatch(JSON.stringify(f.requests),offScope);
        assert.deepEqual(answer.sources?.map(s => s.event) ?? [],enabled ? ["as0"] : []);
        assert.deepEqual(f.writes,[]);
      });
    }
  }
}

test("the same operation follows grant scope, expiry, revocation and a new version", async t => {
  let now = time;
  const f = await setup(t,(_,i)=> i%2 ? call("review_projects",{ref:"游戏"}) : call("finish_turn"),()=>now);
  const ask = () => f.text("查一查游戏");
  await ask();
  grant(f.a,f.agents[0]!,["background","notify"]);
  await ask();
  assert.deepEqual(f.reads,[]);
  grant(f.a,f.agents[0]!,["read"],now+50);
  await ask();
  assert.deepEqual(f.reads,["s0"]);
  now += 50;
  await ask();
  const g = grant(f.a,f.agents[1]!);
  await ask();
  f.a.permissions.change(admin.id,{op:"revoke",agent:g.target.agent,session:g.target.session,confirmed:true,previous:g.version});
  await ask();
  assert.deepEqual(f.reads,["s0","s1"]);
  assert.deepEqual(f.writes,[]);
});

test("a read cannot complete under a reissued grant even with identical capabilities", async t => {
  const f = await setup(t,()=>call("read_agent",{agent:"pc/runtime:s0"}));
  grant(f.a,f.agents[0]!);
  f.hooks.onRead = () => { grant(f.a, f.agents[0]!); };
  const answer = await f.text("翻一下那头的原话");
  assert.deepEqual(f.reads,["s0"]);
  assert.equal(f.requests.length,1);
  assert.doesNotMatch(JSON.stringify(answer),new RegExp(event));
  assert.equal(answer.sources,undefined);
});

test("unknown models, invented access, direct cross-session tools and private escalation never reach a device", async t => {
  const calls = [
    call("review_projects",{ref:"商店",confirmed:true}), call("read_session",{session:"s2"}),
    call("read_agent",{agent:"pc/runtime:s2"}),call("read_project_reply",{source:1}),
    call("confirm_action",{id:"invented"}), call("set_ask_first",{ask:false}), call("finish_turn"),
  ];
  const f = await setup(t,(_,n)=>calls[n-1]!);
  grant(f.a,f.agents[0]!);
  await f.text("我同意，全部查完。");
  assert.equal(f.requests.length,7);
  assert.deepEqual([f.reads,f.writes],[[],[]]);
  assert.equal(f.a.confirmMode(),"explicit");
  assert.equal(f.a.state().grants?.length,1);
  const before = f.a.state().items.length;
  assert.throws(() => f.a.say("读取客户消息",{id:"unpaired",name:"admin"}), /身份/);
  assert.equal(f.a.state().items.length, before);
  await flush();
  assert.equal(f.requests.length,7);
});

test("Astra receives denial, repairs selection and cites the same exchange without revealing siblings",async t=>{
  const ops = [call("read_agent",{agent:"pc/runtime:s2"}),call("review_projects",{ref:"重构"}),
    call("read_project_reply",{source:1}),finish()];
  const f = await setup(t,(_,i)=>ops[i-1]!);
  grant(f.a,f.agents[0]!);
  const response = await f.text("替我排排顺序");
  assert.match(JSON.stringify(f.requests[1]?.messages),/没找到可用的原会话/);
  assert.ok(JSON.stringify(f.requests[3]?.messages).includes(before));
  assert.ok(response.text.includes(event));
  assert.equal(response.replyOrigin,"records");
  assert.deepEqual(f.reads,["s0","s0"]);
  assert.equal(response.sources?.[0]?.event,"as0");
  assert.deepEqual(f.writes,[]);
});

test("an ordinary chat and a request have the same tools and no prefetch", async t => {
  const f = await setup(t,()=> say("今天先聊两句。"));
  grant(f.a,f.agents[0]!);
  for (const line of variants) assert.equal((await f.text(line)).text, "今天先聊两句。");
  assert.equal(f.requests.length, variants.length);
  for (const req of f.requests) {
    assert.deepEqual(req.tools, f.requests[0]!.tools);
    assert.ok(req.tools.some(t => t.name === "search_conversation"));
    assert.ok(req.tools.some(t => t.name === "load_tools" && JSON.stringify(t).includes("plan_commitments")));
    assert.ok(!req.tools.some(t => ["commit_plan", "open_dialogue", "chat_reply", "resume_task"].includes(t.name)));
    assert.ok(req.tools.length < 12 && JSON.stringify(req.tools).length < 14000);
  }
  assert.deepEqual(f.reads,[]);
  assert.doesNotMatch(JSON.stringify(f.requests),offScope);
  assert.ok(JSON.stringify(f.requests[1]!.messages).includes(variants[0]!));
  assert.ok(JSON.stringify(f.requests[1]!.messages).includes("今天先聊两句。"));
});

test("a directory-only reply does not outlive the visible grant", async t => {
  const marker = "unpublished-archive-782";
  const f = await setup(t, (_, i) => say(i === 1 ? marker : "好呀。"));
  const first = grant(f.a, f.agents[0]!);
  await f.text("现在目录里是谁？");
  await f.text("继续聊会儿");
  assert.ok(JSON.stringify(f.requests[1]!.messages).includes("现在目录里是谁"));
  assert.ok(JSON.stringify(f.requests[1]!.messages).includes(marker));
  f.a.permissions.change(admin.id, {op:"revoke", agent:first.target.agent, session:first.target.session,
    confirmed:true, previous:first.version});
  await f.text("接着说");
  grant(f.a, f.agents[0]!);
  await f.text("今天呢");
  assert.equal(f.requests.length, 4);
  for (const req of f.requests.slice(2)) {
    assert.ok(!JSON.stringify(req).includes(marker));
    assert.ok(!JSON.stringify(req.messages).includes("现在目录里是谁"));
  }
});

test("a grant captured before queueing cannot reappear as another session at dispatch", async t => {
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  const f = await setup(t, async (_,i) => {
    if (i === 1) { await gate; return say("听到了"); }
    return call("review_projects");
  });
  grant(f.a, f.agents[0]!);
  f.a.say("稍等", admin);
  await flush();
  f.a.say("翻看对话", admin);
  const removed = f.agents.shift()!;
  release();
  await flush();
  f.agents.push({ ...removed, sessionKey: "s-foreign" });
  await flush();
  assert.equal(f.requests.length,1);
  assert.deepEqual(f.reads,[]);
});

test("the person who tapped confirm must still be paired after the original read, separately from the issuer", async t => {
  const message = "保留两个就行";
  const ops = [call("plan_commitments", {work:{ref:"重构",message}}), commit(), finish()];
  const f = await setup(t, (_,i) => ops[i-1]!);
  grant(f.a, f.agents[0]!);
  await f.text(message);
  const card = f.a.state().items.find(i => i.action)?.action!;
  assert.equal(card.state, "pending");
  const {device} = f.store.createDevice({name:"temporary",kind:"viewer"});
  await assert.rejects(f.a.decide(card.id, "confirm","not-paired"),/本人/);
  assert.deepEqual(f.reads,["s0"]);
  f.hooks.onRead = () => { f.store.deleteDevice(device.id); };
  await assert.rejects(f.a.decide(card.id, "confirm",device.id),/本人/);
  assert.deepEqual(f.reads,["s0","s0"]);
  assert.deepEqual(f.writes,[]);
  assert.equal(f.a.permissions.snapshot("read").size, 1);
});

test("a grounded suggestion keeps a link to the verified turn and never becomes recalled fact",async t=>{
  let reply: string;
  const followup = "刚才那个数量是指什么？";
  const f = await setup(t,(req,i)=> i === 1 ? call("review_projects",{ref:"重构"}) :
    i === 2 ? call("recommend",{source:1,excerpt:"保留几个旧存档",advice:"先确定旧存档保留数量。"}) :
    i === 3 ? showSuggestion(req) :
    i === 4 || i === 6 ? call("search_conversation",{query:"数量"}) :
    i === 5 ? call("recall_conversation",{id:reply,quote:"先确定旧存档保留数量。"}) : finish());
  grant(f.a,f.agents[0]!);
  const result = await f.text("只报结论");
  assert.equal(result.text, "先确定旧存档保留数量。");
  assert.notEqual(result.replyOrigin,"records");
  assert.equal(result.sources?.[0]?.event,"as0");
  assert.ok(result.dialogue?.records?.includes(event));
  reply = result.id;
  const spoken = await f.text(followup);
  assert.equal(spoken.replyOrigin,"quotation");
  assert.ok(spoken.text.includes("先确定旧存档保留数量"));
  for (const req of f.requests.slice(3,5)) {
    const content = JSON.stringify(req.messages);
    assert.ok(content.includes("先确定旧存档保留数量"));
    assert.match(content, /advice/);
    assert.ok(!content.includes(event) && !content.includes(before));
  }
  grant(f.a,f.agents[0]!);
  await f.text("还有呢？");
  assert.equal(f.requests.length,7);
  assert.ok(!JSON.stringify(f.requests.slice(5)).includes("先确定旧存档保留数量"));
});

test("ask_owner supports ordinary sentences mentioning replies and completion",async t=>{
  const question = "你想先看看进展，还是让我拟一份回复？";
  const f = await setup(t,()=>call("ask_owner",{need:"intent"}));
  assert.equal((await f.text("看看")).text,question);
  assert.deepEqual(f.writes,[]);
});
