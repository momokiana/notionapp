import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodexDesktopRuntime, desktopTranscript } from "../src/codex-desktop.ts";
import { encodeRuntimeSessionKey, RuntimeSessions } from "../src/runtime-sessions.ts";
import { projectForCwd } from "../src/codex-local-runtime.ts";
import { queueWith, type QueueInput, type QueueResult } from "../src/codex-queue.ts";

const event = (type:string, fields:Record<string,unknown>) => JSON.stringify({
  timestamp: new Date().toISOString(),type:"event_msg",payload:{type,...fields}
});
const start = (turn_id:string) => event("task_started",{turn_id});
const finish = (turn_id:string,last_agent_message:string) => event("task_complete",{turn_id,last_agent_message});

const user = (thread_id:string,turn_id:string,client_id:string,text:string,extra:object[] = []) =>
  event("item_completed",{thread_id,turn_id,item:{type:"UserMessage",client_id,content:[{type:"text",text},...extra]}});

function setup(t:TestContext, result:QueueResult="queued", immediate=true) {
  const home = mkdtempSync(join(tmpdir(),"xa-window-"));
  mkdirSync(join(home,"sessions"));
  const db = new DatabaseSync(join(home,"state_5.sqlite"));
  const id = randomUUID(), name="测试框", cwd=home;
  const file = join(home,"sessions","rollout-"+id+".jsonl");
  const write = (...lines:string[]) => appendFileSync(file,lines.join("\n")+"\n");
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,rollout_path TEXT,cwd TEXT,archived INTEGER,thread_source TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,'',?,?,0,'agent_created_thread')").run(id,name,file,cwd);
  write(start("previous"),event("user_message",{message:"看看进展"}),finish("previous","先测一轮"));
  const log:QueueInput[] = [];
  const desktop = new CodexDesktopRuntime(home,[{id,cwd,name,canSend:true}],async input=>{
    log.push(input);
    if(result==="queued" && immediate) write(start("next"),user(id,"next",input.requestId,input.text),finish("next","还在测"));
    return result;
  });
  const view = new RuntimeSessions("phone",{codex:desktop},join(home,"claims"));
  t.after(()=>{view.close(); db.close(); rmSync(home,{recursive:true,force:true});});
  const projectId = projectForCwd(cwd).id;
  const req = async () => ({
    agent:"phone/test",session:encodeRuntimeSessionKey("codex",projectId,id),
    after:(await desktop.detail(projectId,id)).messages.at(-1)!.id,requestId:randomUUID(),input:"看看进展",
  });
  return {log,desktop,view,req,db,name,write,id,projectId};
}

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
    assert.equal(f.log.length,1);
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
  for (const issue of ["id","cwd","name","busy","stale","unavailable","lost","client","body","ok"]) {
    const calls: string[]=[];
    const status=await queueWith(async (method,params)=>{
      calls.push(method);
      assert.equal((params as {threadId:string}).threadId,input.threadId);
      if (method==="thread/read") return {thread:{id:issue==="id"?"other":input.threadId,
        name:issue==="name"?"wrong":input.name,cwd:issue==="cwd"?join(tmpdir(),"other"):input.cwd}};
      if (method==="thread/queue/list") {
        if (issue==="unavailable") throw Error("private error");
        return {data:issue==="busy"?[{}]:[],nextCursor:null};
      }
      assert.equal(method,"thread/queue/add");
      assert.deepEqual(params,{threadId:input.threadId,clientUserMessageId:input.requestId,input:[{type:"text",text:input.text,text_elements:[]}]});
      if(issue==="lost") throw Error("lost response");
      return {queuedSubmission:{id:randomUUID(),clientUserMessageId:issue==="client"?randomUUID():input.requestId,
        input:[{type:"text",text:issue==="body"?"changed":input.text}]}};
    },input,()=>issue!=="stale");
    const sent=["lost","client","body","ok"].includes(issue);
    assert.equal(status,issue==="ok"?"queued":sent?"unknown":issue==="busy"||issue==="unavailable"?issue:"mismatch",issue);
    assert.deepEqual(calls,["thread/read",...(["id","name","cwd"].includes(issue)?[]:["thread/queue/list"]),...(sent?["thread/queue/add"]:[])]);
  }
});
