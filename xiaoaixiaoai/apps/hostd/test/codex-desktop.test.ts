import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, copyFileSync, mkdirSync, mkdtempSync, rmSync, statSync, truncateSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodexDesktopRuntime, desktopTranscript } from "../src/codex-desktop.ts";
import { encodeRuntimeSessionKey, RuntimeSessions } from "../src/runtime-sessions.ts";
import { projectForCwd } from "../src/codex-local-runtime.ts";
import { queueWith, type QueueInput, type QueueResult } from "../src/codex-queue.ts";

let tick = Date.UTC(2026, 1, 1);
const event = (type:string, fields:Record<string,unknown>, timestamp = ++tick) => JSON.stringify({
  timestamp: new Date(timestamp).toISOString(),type:"event_msg",payload:{type,...fields}
});
const start = (turn_id:string) => event("task_started",{turn_id});
const finish = (turn_id:string,last_agent_message:string) => event("task_complete",{turn_id,last_agent_message});

const user = (thread_id:string,turn_id:string,client_id:string,text:string,extra:object[] = []) =>
  event("item_completed",{thread_id,turn_id,item:{type:"UserMessage",id:randomUUID(),client_id,content:[{type:"text",text},...extra]}});

function setup(t:TestContext, result:QueueResult="queued", immediate=true, options: {
  empty?: boolean;
  busy?: () => boolean;
  beforeAdd?: () => void;
  consume?: (input: QueueInput) => void;
} = {}) {
  const home = mkdtempSync(join(tmpdir(),"xa-window-"));
  mkdirSync(join(home,"sessions"));
  const db = new DatabaseSync(join(home,"state_5.sqlite"));
  const id = randomUUID(), name="测试框", cwd=home;
  const file = join(home,"sessions","rollout-"+id+".jsonl");
  const write = (...lines:string[]) => appendFileSync(file,lines.join("\n")+"\n");
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,rollout_path TEXT,cwd TEXT,archived INTEGER,thread_source TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,'',?,?,0,'agent_created_thread')").run(id,name,file,cwd);
  if (!options.empty) write(start("previous"),event("user_message",{message:"看看进展"}),finish("previous","先测一轮"));
  const log:QueueInput[] = [];
  // Only simulate the stdio peer. The real transport must validate the
  // target, check the native queue and call fresh before each attempted add.
  const desktop = new CodexDesktopRuntime(home,[{id,cwd,name,canSend:true}],(input, fresh)=>queueWith(async (method, params)=>{
    if (result === "unavailable") throw Error("offline");
    if (method === "thread/read") return { thread: { id: result === "mismatch" ? "other" : id, cwd, name } };
    if (method === "thread/queue/list") {
      options.beforeAdd?.();
      return { data: result === "busy" || options.busy?.() ? [{}] : [], nextCursor: null };
    }
    if (method !== "thread/queue/add") throw Error("unexpected method");
    const p = params as { threadId: string; clientUserMessageId: string; input: [{text:string}] };
    const sent = { ...input, threadId: p.threadId, requestId: p.clientUserMessageId, text: p.input[0].text };
    log.push(sent);
    if (options.consume) options.consume(sent);
    else if(result==="queued" && immediate) write(start("next"),user(id,"next",sent.requestId,sent.text),finish("next","还在测"));
    if (result === "unknown") throw Error("lost acknowledgement");
    return { queuedSubmission: { id: randomUUID(), ...p } };
  }, input, fresh));
  const view = new RuntimeSessions("phone",{codex:desktop},join(home,"claims"));
  t.after(()=>{view.close(); db.close(); rmSync(home,{recursive:true,force:true});});
  const projectId = projectForCwd(cwd).id;
  const req = async () => ({
    agent:"phone/test",session:encodeRuntimeSessionKey("codex",projectId,id),
    after:(await desktop.detail(projectId,id)).messages.at(-1)!.id,requestId:randomUUID(),input:"看看进展",
  });
  return {log,desktop,view,req,db,name,write,id,projectId,file,home};
}

test("distinct same-turn additions retain their order and only the new completed answer is writable", async t => {
  const f = setup(t);
  const first = await f.req();
  f.write(start("active"));
  const startedAt = tick;
  for (const text of ["汇总材料", "先看第一份", "先看第一份"]) {
    f.write(user(f.id, "active", randomUUID(), text));
    const { session } = await f.desktop.detail(f.projectId, f.id);
    assert.equal(session.state, "running");
    assert.equal(session.canSend, false);
  }
  assert.equal((await f.view.original(first, "relay", false)).status, "rejected");
  const before = (await f.desktop.detail(f.projectId, f.id)).messages.slice(-3);
  assert.deepEqual(before.map(m => m.text), ["汇总材料", "先看第一份", "先看第一份"]);
  assert.equal(new Set(before.map(m => m.id)).size, 3);
  f.write(finish("active", "缺少一份材料"));
  const { session, messages } = await f.desktop.detail(f.projectId, f.id);
  assert.deepEqual(session.observation, {
    source: "codexDesktop", phase: "completed", turnId: "active", startedAt, at: tick,
  });
  assert.equal(session.state, "idle");
  assert.equal(session.canSend, true);
  assert.deepEqual(messages.slice(-4, -1), before);
  assert.equal((await f.view.original({ ...first, requestId: randomUUID() }, "relay", false)).status, "rejected");
  const next = await f.req();
  assert.equal((await f.view.original(next, "relay", false)).status, "accepted");
  assert.equal(f.log.length, 1);
});

test("a 907875-byte window with two native inputs and one final reply accepts one exact follow-up", async t => {
  const f = setup(t, "queued", true, { empty: true });
  f.write(start("work"), user(f.id, "work", randomUUID(), "请检查清单"), user(f.id, "work", randomUUID(), "先检查目录"));
  const end = finish("work", "目录已复核");
  const filler = (pad: string) => JSON.stringify({type:"response_item",payload:{text:pad}});
  f.write(filler("x".repeat(907_875 - statSync(f.file).size - Buffer.byteLength(filler("") + end + "\n\n"))), end);
  assert.equal(statSync(f.file).size, 907_875);
  const page = await f.desktop.detail(f.projectId, f.id);
  assert.deepEqual(page.messages.map(m => m.text), ["请检查清单", "先检查目录", "目录已复核"]);
  assert.equal(page.session.canSend, true);
  const request = { ...await f.req(), input: "再核对正文" };
  const expected = { status: "accepted", requestId: request.requestId, turnId: "next" };
  assert.deepEqual(await f.view.original(request, "relay", false), expected);
  assert.deepEqual(await f.view.original(request, "relay", false), expected);
  assert.deepEqual(await f.view.original(request, "relay", true), expected);
  assert.deepEqual(f.log.map(q => [q.threadId, q.text]), [[f.id, request.input]]);
});

test("ambiguous identities, missing IDs and partial inputs never acquire write rights from completion", async t => {
  for (const fault of ["reused-client", "missing-id", "partial"]) {
    const f = setup(t);
    const client = randomUUID();
    f.write(start("work"), user(f.id, "work", client, "第一条"),
      fault === "missing-id" ? event("user_message", { message: "不明来源" })
        : user(f.id, "work", fault === "reused-client" ? client : randomUUID(), "第二条",
          fault === "partial" ? [{ type: "image" }] : []),
      finish("work", "回复"));
    assert.equal((await f.desktop.detail(f.projectId, f.id)).session.canSend, false, fault);
    assert.equal((await f.view.original(await f.req(), "relay", false)).status, "rejected");
    assert.equal(f.log.length, 0);
  }
});

test("only the current ordered lifecycle can end a turn, independently of reply text", () => {
  const old = start("old");
  const current = start("now");
  const startedAt = tick;
  const trace = [old, current, old, finish("old", "旧回复"), event("turn_aborted", {turn_id:"old"})];
  const read = (...lines:string[]) => desktopTranscript("scope", [...trace, ...lines]);
  assert.deepEqual(read().observation, {
    source: "codexDesktop", phase: "running", turnId: "now", at: startedAt, startedAt,
  });
  const stopped = event("turn_aborted", {turn_id:"now"});
  assert.equal(read(stopped).observation.phase, "interrupted");
  assert.equal(read(stopped).ready, false);
  const complete = event("task_complete", {turn_id:"now"});
  assert.equal(read(complete, complete).observation.phase, "completed");
  assert.equal(read(complete).ready, false);
  for (const suffix of [
    [event("task_complete", {turn_id:"now"}, startedAt - 1)],
    [event("turn_aborted", {})],
    [stopped, complete],
    [event("thread_rolled_back", {}), finish("now", "过期")],
  ]) {
    const page = read(...suffix);
    assert.equal(page.observation.phase, "unknown");
    assert.equal(page.ready, false);
    assert.deepEqual(page.messages, []);
    const fresh = read(...suffix, start("later"), user("scope", "later", randomUUID(), "重新核对"), finish("later", "收到"));
    assert.equal(fresh.observation.turnId, "later");
    assert.equal(fresh.observation.phase, "completed");
    assert.deepEqual(fresh.messages.map(m => m.text), ["重新核对", "收到"]);
  }
  assert.equal(desktopTranscript("scope", [complete]).observation.phase, "unknown");
});

test("a unique native receipt survives other inputs in its turn without attributing the final answer", async t => {
  const f = setup(t, "queued", true, { consume: input => {
    f.write(start("shared"), user(f.id, "shared", input.requestId, input.text),
      user(f.id, "shared", randomUUID(), "还有一条"), finish("shared", "合并回复"));
  } });
  const req = await f.req();
  const expected = { status: "accepted", requestId: req.requestId, turnId: "shared" };
  assert.deepEqual(await f.view.original(req, "relay", false), expected);
  assert.deepEqual(await f.view.original(req, "relay", true), expected);
  assert.equal(f.log.length, 1);
  assert.equal(f.desktop.recoverTurn(f.projectId, f.id, req.requestId, req.input, (await f.req()).after), undefined);
  f.write(start("other"), user(f.id, "other", req.requestId, req.input), finish("other", "重复"));
  assert.equal(f.desktop.recoverTurn(f.projectId, f.id, req.requestId, req.input, req.after), undefined);
});

test("a continuous indexed turn preserves the original input and only unlocks after its full answer", async t => {
  const f = setup(t);
  const read = () => f.desktop.detail(f.projectId, f.id);
  f.write(start("large"), user(f.id, "large", randomUUID(), "查一下"));
  assert.equal((await read()).session.state, "running");
  const blob = JSON.stringify({type:"response_item",payload:{text:"x".repeat(1100 * 1024)}});
  f.write(blob);
  await read();
  f.write(blob);
  const clipped = await read();
  assert.equal(clipped.session.state, "running");
  assert.equal(clipped.session.canSend, false);
  assert.deepEqual(clipped.messages.map(m => m.text), ["看看进展", "先测一轮", "查一下"]);
  f.write(finish("large", "已核对"));
  const result = await read();
  assert.equal(result.session.observation?.phase, "completed");
  assert.equal(result.session.canSend, true);
  assert.deepEqual(result.messages.map(m => m.text), ["看看进展", "先测一轮", "查一下", "已核对"]);
  f.write(blob, blob, finish("unseen", "无关联的末尾"));
  assert.equal((await read()).session.observation?.phase, "unknown");
});

test("a partially appended row or file rewind cannot expose an old idle window", async t => {
  const f = setup(t);
  const req = await f.req();
  const size = statSync(f.file).size;
  const line = start("current");
  appendFileSync(f.file, line.slice(0, 10));
  const partial = await f.desktop.detail(f.projectId, f.id);
  assert.equal(partial.session.state, "unknown");
  assert.equal(partial.session.canSend, false);
  f.write(line.slice(10));
  assert.equal((await f.desktop.detail(f.projectId, f.id)).session.state, "running");
  truncateSync(f.file, size);
  const rewind = await f.desktop.detail(f.projectId, f.id);
  assert.equal(rewind.session.state, "unknown");
  assert.equal(rewind.session.canSend, false);
  assert.equal((await f.view.original(req, "relay", false)).status, "rejected");
  assert.equal(f.log.length, 0);
});

test("Windows desktop uses the exact named delegated thread, verifies the new turn and fences replay",async t=>{
  const f=setup(t);
  const p=await f.req();
  const got=await f.view.original(p,"relay",false);
  assert.equal(got.status,"accepted");
  assert.equal(got.turnId,"next");
  assert.deepEqual(await f.view.original(p,"relay",true),got);
  assert.deepEqual(await f.view.original(p,"relay",false),got);
  assert.equal((await f.view.original({...p,requestId:randomUUID()},"relay",false)).status,"rejected");
  assert.equal(f.log.length,1);
  assert.equal(f.log[0]!.threadId,f.id);
  assert.equal(f.log[0]!.requestId,p.requestId);
  await assert.rejects(f.view.send({runtime:"codex",sessionId:f.id,projectId:f.projectId,requestId:randomUUID(),input:"test"}));
  assert.equal(f.log.length,1);
});

test("a duplicate title, change of directory, new desktop message or running turn prevents invoking any control",async t=>{
  const f=setup(t);
  const p=await f.req();
  f.db.prepare("INSERT INTO threads (id,name) VALUES('second',?)").run(f.name);
  assert.deepEqual(await f.desktop.list(),[]);
  f.db.exec("DELETE FROM threads WHERE id='second'");
  f.write(start("manual"),event("user_message",{message:"我自己接手"}));
  assert.equal((await f.view.original(p,"relay",false)).status,"rejected");
  f.db.exec("UPDATE threads SET cwd='different'");
  assert.deepEqual(await f.desktop.list(),[]);
  assert.equal(f.log.length,0);
});

test("unknown queue results cannot be inferred from a later identical manual message",async t=>{
  const f=setup(t,"unknown");
  const p=await f.req();
  assert.equal((await f.view.original(p,"relay",false)).status,"unknown");
  f.write(start("manual"),event("user_message",{message:p.input}),finish("manual","test"));
  assert.equal((await f.view.original(p,"relay",true)).status,"unknown");
  assert.equal((await f.view.original(p,"relay",false)).status,"unknown");
  assert.equal(f.log.length,1);
});

test("unknown queue result fences its anchor and request, but not a new request after a verified later reply", async t => {
  let busy = false;
  const f = setup(t, "unknown", false, { busy: () => busy, consume: input => {
    if (f.log.length === 2) f.write(start("fresh"), user(f.id, "fresh", input.requestId, input.text));
  } });
  const old = await f.req();
  assert.equal((await f.view.original(old, "relay", false)).status, "unknown");
  assert.equal((await f.desktop.detail(f.projectId, f.id)).session.canSend, false);
  assert.equal((await f.view.original(await f.req(), "relay", false)).status, "rejected");
  f.write(start("manual"), user(f.id, "manual", randomUUID(), old.input), finish("manual", "单独回复"));
  assert.equal((await f.desktop.detail(f.projectId, f.id)).session.canSend, true);
  const next = { ...await f.req(), input: "另一项委托" };
  await assert.rejects(f.view.original({ ...next, requestId: old.requestId }, "relay", false), { code: "bad_request" });
  busy = true;
  assert.equal((await f.view.original({ ...next, requestId: randomUUID() }, "relay", false)).status, "rejected");
  assert.equal(f.log.length, 1);
  busy = false;
  assert.equal((await f.view.original(next, "relay", false)).status, "accepted");
  assert.equal((await f.view.original(old, "relay", true)).status, "unknown");
  assert.equal((await f.view.original(old, "relay", false)).status, "unknown");
  assert.equal((await f.view.original(next, "relay", false)).status, "accepted");
  f.view.close();
  const restarted = new CodexDesktopRuntime(f.home, [{id:f.id,cwd:f.home,name:f.name,canSend:true}],
    async input => { f.log.push(input); return "unknown"; });
  const view = new RuntimeSessions("phone", {codex: restarted}, join(f.home, "claims"));
  t.after(() => view.close());
  assert.equal((await view.original(old, "relay", false)).status, "unknown");
  assert.equal((await view.original(old, "relay", true)).status, "unknown");
  assert.equal((await view.original(next, "relay", false)).status, "accepted");
  assert.equal((await view.original(next, "relay", true)).status, "accepted");
  assert.deepEqual(f.log.map(q => q.requestId), [old.requestId, next.requestId]);
});

test("input racing the native queue preflight prevents delivery even if the prior turn was writable", async t => {
  const f = setup(t, "queued", true, { beforeAdd: () => {
    f.write(start("manual"), user(f.id, "manual", randomUUID(), "我接手了"));
  } });
  assert.equal((await f.view.original(await f.req(), "relay", false)).status, "rejected");
  assert.equal(f.log.length, 0);
});

test("a replacement file with identical public messages cannot take over a prepared send", async t => {
  const f = setup(t, "queued", true, { beforeAdd: () => {
    const other = join(f.home, "sessions", "rollout-2026-02-02T09-00-00-" + f.id + ".jsonl");
    copyFileSync(f.file, other);
    f.db.prepare("UPDATE threads SET rollout_path=? WHERE id=?").run(other, f.id);
  } });
  assert.equal((await f.view.original(await f.req(), "relay", false)).status, "rejected");
  assert.equal(f.log.length, 0);
});

test("a native receipt is verifiable even outside the last 100 public messages", async t => {
  const f = setup(t, "unknown", false, { consume: input => {
    f.write(start("delivered"), user(f.id, "delivered", input.requestId, input.text), finish("delivered", "收到"));
    for (let n = 0; n < 55; n++) {
      const id = "later" + n;
      f.write(start(id), user(f.id, id, randomUUID(), "后续输入"), finish(id, "后续回复"));
    }
  } });
  const request = await f.req();
  assert.deepEqual(await f.view.original(request, "relay", false),
    { status: "accepted", requestId: request.requestId, turnId: "delivered" });
  assert.equal((await f.desktop.detail(f.projectId, f.id, 100)).messages.some(m => m.clientId === request.requestId), false);
  assert.equal(f.log.length, 1);
});

test("tool output, system text and unrelated turn completions are never read as user inputs or replies",()=>{
  const page=desktopTranscript("scope",[start("one"),
    event("item_completed",{item:{type:"FunctionCallOutput",output:"private"}}),
    event("item_completed",{item:{type:"Reasoning",content:"private"}}),
    finish("another","other")]);
  assert.equal(page.ready,false);
  assert.deepEqual(page.messages,[]);
  assert.throws(()=>desktopTranscript("scope",[event("item_completed",{thread_id:"wrong"})]));
});

test("busy queue, concurrent input and missing native interface all reject instead of falling back",async t=>{
  for (const result of ["busy","mismatch","unavailable"] as const) {
    const f=setup(t,result);
    const req=await f.req();
    assert.equal((await f.view.original(req,"relay",false)).status,"rejected");
    assert.equal((await f.view.original({...req,input:"/new",requestId:randomUUID()},"relay",false)).status,"rejected");
    assert.equal(f.log.length,0);
  }
});

test("delegations from the desktop are visible without revealing internal message wrappers",()=>{
  const p=desktopTranscript("scope",[start("one"),
    event("item_completed",{thread_id:"scope",turn_id:"one",item:{type:"FunctionCallOutput",
      kind:"delegation",namespace:"codex_app",name:"send_message_to_thread",
      output:"<codex_delegation>\n<source_thread_id>other</source_thread_id>\n<input>第一行\n第二行</input>\n</codex_delegation>"}}),
    finish("one","收到")]);
  assert.deepEqual(p.messages.map(m=>[m.turnId,m.text]),[["one","第一行\n第二行"],["one","收到"]]);
});

test("queue receipt is provisional until the exact native client ID and full text are present",async t=>{
  const f = setup(t,"queued",false);
  const p = {...await f.req(),input:"先看看 C:\\项目\n  不要动 🚀\n"};
  assert.deepEqual(await f.view.original(p,"relay",false),{status:"queued",requestId:p.requestId});
  assert.equal((await f.desktop.detail(f.projectId,f.id)).session.canSend,false);
  assert.equal((await f.view.original(p,"relay",false)).status,"unknown");
  assert.equal((await f.view.original(p,"relay",true)).status,"unknown");
  f.write(start("manual"),user(f.id,"manual",randomUUID(),p.input),finish("manual","人工"));
  assert.equal((await f.view.original(p,"relay",true)).status,"unknown");
  f.write(start("native"),user(f.id,"native",p.requestId,p.input));
  assert.deepEqual(await f.view.original(p,"relay",true),{status:"accepted",requestId:p.requestId,turnId:"native"});
  const running = await f.desktop.detail(f.projectId,f.id);
  assert.equal(running.session.canSend,false);
  assert.equal(running.messages.at(-1)?.text,p.input);
  f.write(finish("native","原生回复"));
  assert.equal((await f.desktop.detail(f.projectId,f.id)).session.canSend,true);
  assert.equal(f.log.length,1);
});

test("missing, partial, conflicting and duplicate evidence cannot confirm a queue request",async t=>{
  for (const problem of ["id","attachment","text","duplicate","turn"]) {
    const f=setup(t,"unknown");
    const p=await f.req();
    await f.view.original(p,"relay",false);
    const msg=user(f.id,problem==="turn"?"wrong":"next",problem==="id"?randomUUID():p.requestId,
      problem==="text"?p.input+" ":p.input,problem==="attachment"?[{type:"image",url:"private"}]:[]);
    f.write(start("next"),msg,...(problem==="duplicate"?[msg]:[]),finish("next","回复"));
    assert.equal((await f.view.original(p,"relay",true)).status,"unknown",problem);
    assert.equal(f.log.length,1);
  }
});

test("the native transport only adds to the exact empty queue after the last freshness check",async ()=>{
  const input = {home:tmpdir(),threadId:randomUUID(),name:"名字",cwd:tmpdir(),requestId:randomUUID(),text:"原文\n $() 🚀"};
  for (const issue of ["id","cwd","name","active","waiting","wrong-list","busy","stale","unavailable","lost","client","body","wrong-ack","ok"]) {
    const calls: string[]=[];
    const status=await queueWith(async (method,params)=>{
      calls.push(method);
      assert.equal((params as {threadId:string}).threadId,input.threadId);
      if (method==="thread/read") return {thread:{id:issue==="id"?"other":input.threadId,
        status: issue==="active" ? {type:"active"} : issue==="waiting" ? {type:"idle",activeFlags:["waitingOnUserInput"]} : {type:"notLoaded"},
        name:issue==="name"?"wrong":input.name,cwd:issue==="cwd"?join(tmpdir(),"other"):input.cwd}};
      if (method==="thread/queue/list") {
        if (issue==="unavailable") throw Error("private error");
        return {threadId:issue==="wrong-list"?"other":input.threadId,data:issue==="busy"?[{}]:[],nextCursor:null};
      }
      assert.equal(method,"thread/queue/add");
      assert.deepEqual(params,{threadId:input.threadId,clientUserMessageId:input.requestId,input:[{type:"text",text:input.text,text_elements:[]}]});
      if(issue==="lost") throw Error("lost response");
      return {queuedSubmission:{id:randomUUID(),threadId:issue==="wrong-ack"?"other":input.threadId,
        clientUserMessageId:issue==="client"?randomUUID():input.requestId,
        input:[{type:"text",text:issue==="body"?"changed":input.text}]}};
    },input,()=>issue!=="stale");
    const sent=["lost","client","body","wrong-ack","ok"].includes(issue);
    assert.equal(status,issue==="ok"?"queued":sent?"unknown":issue==="busy"||issue==="unavailable"?issue:"mismatch",issue);
    assert.deepEqual(calls,["thread/read",...(["id","name","cwd","active","waiting"].includes(issue)?[]:["thread/queue/list"]),...(sent?["thread/queue/add"]:[])]);
  }
});
