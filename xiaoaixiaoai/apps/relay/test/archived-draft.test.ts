import assert from "node:assert/strict";
import { setImmediate as flush } from "node:timers/promises";
import test from "node:test";
import { ACTION_TTL_MS } from "../src/assistant/assistant-format.ts";
import { commit, finish, fixture, response, grant, plan, draftResponse, isDraftWriter, tool, viewer, showExecution } from "./commitment-fixture.ts";

const body = "请留一份改版前的目录。";
const edit = "给档案原来的那篇再补一句请留两份";
const changed = "改版前的目录请留两份。";
const query = "原来的目录那件还在吗？";
const search = () => tool("search_execution", { query: "目录" });
const read = (target: string) => tool("read_execution", { target, subject: "目录", title: body });
const revise = (target: string) => plan({ revision: { target, instruction: "改版前的目录，" + edit } });
type F = ReturnType<typeof fixture>;

async function archive(f: F, held = false) {
  await f.schedule("给档案捎话，" + body, { work: { ref: "档案", message: body } });
  if (held) await f.control("先放一放", "pause");
  const id = f.draft()!.id;
  f.advance(ACTION_TTL_MS + 10);
  assert.equal((await f.assistant.decide(id,"confirm",viewer.id)).action?.state,"expired");
  return id;
}

for (const mode of ["say","button"] as const)
  test("an expired confirmation is not a cancellation · " + mode, async t => {
    const f = fixture(t);
    const id = await archive(f, mode === "say");
    const state = () => f.assistant.state(viewer.id);
    assert.deepEqual(state().discardableDrafts, [id]);
    assert.equal(f.assistant.state().discardableDrafts, undefined);
    f.enqueue(search(), read(id), showExecution(id, "目录"));
    const result = await f.send(query);
    assert.ok(!f.requests.at(-3)!.system.includes(body));
    assert.match(result.text, /改版前的目录.*已失效.*未发送/);
    const reads = f.reads.length;
    if (mode === "say") {
      const cancellation = await f.control("刚才说的目录不用发了，取消这份草稿", "cancel", id);
      assert.match(cancellation.text,/取消.*没有发送/);
    } else assert.equal((await f.assistant.decide(id,"cancel",viewer.id)).action?.state, "cancelled");
    assert.equal(f.draft()?.state, "cancelled");
    assert.equal(f.draft()?.id, id);
    assert.deepEqual(state().discardableDrafts ?? [], []);
    assert.equal((await f.assistant.decide(id,"confirm",viewer.id)).action?.state, "cancelled");
    f.enqueue(tool("renew_draft", { target:id }),finish(), search(),read(id),finish());
    await f.send("恢复确认");
    const after = await f.send(query);
    assert.ok(!after.text.includes(body));
    assert.equal(f.draft()?.state, "cancelled");
    assert.equal(f.reads.length, reads);
    assert.deepEqual(f.sends, []);
  });

for (const state of ["expired", "pending"] as const)
  test("cancelling the searched " + state + " draft answers only the matching question", async t => {
    const f = fixture(t);
    if (state === "expired") await archive(f);
    else await f.schedule("给档案捎话，" + body, { work: { ref: "档案", message: body } });
    const target = f.draft()!.id;
    f.enqueue(search(), tool("search_execution", { query: "封面" }),
      tool("read_execution", { target, subject: "档案", via: "context" }),
      tool("pause_draft", { target, op: "cancel" }), finish());
    const answer = await f.send("取消之前目录的草稿，发出去了吗？再查一下封面。");
    assert.equal(f.draft()?.state, "cancelled");
    assert.match(answer.text, /取消.*没有发送/);
    assert.match(answer.text, /「封面」未核实/);
    assert.doesNotMatch(answer.text, /「目录」未核实|已失效|待确认/);
    assert.deepEqual(f.sends, []);
  });

test("the owner edits a verified archive without exposing an intermediate approvable copy", async t => {
  const f = fixture(t);
  const id = await archive(f, true);
  const first = f.assistant.state().items.find(i=>i.action)!.id;
  f.enqueue(search(), read(id), revise(id), commit(), request => {
    assert.equal(f.draft()?.state, "expired");
    assert.ok(JSON.stringify(request.messages).includes(body));
    return draftResponse(changed);
  }, finish());
  const answer = await f.send("改版前的目录，" + edit);
  assert.equal(f.pending(),0,answer.text);
  assert.match(answer.text,/更新正文.*重新确认/);
  assert.doesNotMatch(answer.text, /未核实/);
  assert.equal(f.draft()?.text,changed);
  assert.equal(f.draft()?.state,"pending");
  assert.notEqual(f.draft()?.id,id);
  assert.deepEqual(f.assistant.state().items.filter(i=>i.action).map(i=>i.id),[first]);
  await assert.rejects(f.assistant.decide(id,"confirm",viewer.id));
  assert.equal(f.sends.length,0);
  await f.assistant.decide(f.draft()!.id,"confirm",viewer.id);
  assert.deepEqual(f.sends.map(s=>s.input),[changed]);
});

for (const conflict of ["missing read","changed reply","newer draft","cancel during read","regrant","another viewer"] as const)
  test("an earlier body cannot be republished on " + conflict, async t => {
    const f = fixture(t);
    const id = await archive(f);
    const other = conflict==="another viewer" ? f.store.createDevice({name:"other",kind:"viewer"}).device : viewer;
    if (conflict==="changed reply") {
      const prior = f.events[1]!;
      assert.equal(prior.kind, "assistant_message");
      prior.text = "编辑过的原话";
    }
    if (conflict==="newer draft") await f.schedule("给档案带话，说保留纸本", {work:{ref:"档案", message:"保留纸本"}});
    if (conflict==="regrant") { f.revoke(); grant(f.assistant, f.agent); }
    if (conflict==="cancel during read") f.onRead(async () => { await f.assistant.decide(id,"cancel",viewer.id); });
    const start = f.requests.length;
    if (conflict!=="missing read") f.enqueue(search(), tool("read_execution", { target:id }));
    f.enqueue(revise(id),commit(),finish());
    await f.send("改版前的目录，" + edit,other);
    await flush();
    if (conflict==="regrant"||conflict==="another viewer") {
      assert.ok(!f.assistant.state(other.id).discardableDrafts?.includes(id));
      assert.ok(!JSON.stringify(f.requests.slice(start)).includes(body));
      await assert.rejects(f.assistant.decide(id,"cancel",other.id));
    }
    const old = f.assistant.state().items.find(i=>i.action?.id === id);
    assert.equal(old?.action?.state, conflict==="cancel during read"?"cancelled":"expired");
    assert.ok(!f.requests.slice(start).some(isDraftWriter));
    assert.deepEqual(f.sends,[]);
  });

test("an expired quotation-dependent draft is not an archive and cannot supply a new writer",async t=>{
  const f=fixture(t);
  const about="编两个名字";
  f.enqueue(response("1. 鱼塘\n2. 柳湾"));
  const quote=await f.send(about);
  const instruction="照第二个给档案写一句";
  f.enqueue(plan({work:{ref:"档案",instruction,reference:{id:quote.id,index:2}}}),commit(),draftResponse(body),finish());
  await f.send(instruction);
  const id=f.draft()!.id;
  f.advance(ACTION_TTL_MS+10);
  await f.assistant.decide(id,"confirm",viewer.id);
  assert.ok(!f.assistant.state(viewer.id).discardableDrafts?.includes(id));
  f.enqueue(search(),tool("read_execution", { target:id }),finish());
  const start=f.requests.length;
  await f.send(query);
  assert.ok(!JSON.stringify(f.requests.slice(start)).includes(body));
  assert.deepEqual(f.sends,[]);
});
