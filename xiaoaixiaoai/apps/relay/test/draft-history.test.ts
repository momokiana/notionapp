import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { Assistant } from "../src/assistant/assistant.ts";
import { ACTION_TTL_MS } from "../src/assistant/assistant-format.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { commit, executionRef, finish, fixture, response, grant, plan, draftResponse, showExecution, start, tool, viewer } from "./commitment-fixture.ts";

type F = ReturnType<typeof fixture>;
const search = (query: string, offset = 0) => tool("search_execution", { query, offset });
const read = (target: string, subject?: string) => tool("read_execution", { target, subject });
const previous = (target: string) => tool("read_execution", { target, subject: "档案", via: "context" });
const old = "请将折页的内页改成竖排，底栏放鹭岬印记。";
const current = "麻烦先给我一份横排样张。";
const question = "我原先竖排那条的确认还能点吗？这次还等我确认的又是哪条？";
const original = "请给档案拟条消息，想请她把折页的内页改成竖排，客气一点。等我看过再说。";
const sample = "麻烦把样书改寄到前台，贴上红签。";

function result(req: LlmRequest) {
  const content = req.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && !content[0].is_error);
  return JSON.parse(content[0].content);
}

async function propose(f: F, instruction = original, body = old) {
  f.enqueue(plan({ work: { ref: "档案", instruction } }), commit(), draftResponse(body), finish());
  await f.send(instruction);
  assert.equal(f.draft()?.text, body);
  return f.draft()!.id;
}

async function expire(f: F, id: string) {
  f.advance(ACTION_TTL_MS + 1);
  assert.equal((await f.assistant.decide(id, "confirm", viewer.id)).action?.state, "expired");
}

async function rewrite(f: F, target: string, instruction = "旧稿直接改成请她先给我一份横排样张。", text = current) {
  if (f.draft()?.state === "expired") f.enqueue(read(target));
  f.enqueue(plan({ revision: { target, instruction } }), commit(), draftResponse(text), finish());
  const reply = await f.send(instruction);
  assert.equal(f.draft()?.text, text, reply.text);
  assert.notEqual(f.draft()?.id, target);
  return f.draft()!.id;
}

test("an expired vertical draft and its replacement answer the two approval questions together", async t => {
  const f = fixture(t);
  const id = await propose(f);
  await expire(f, id);
  const target = await rewrite(f, id);
  const offset = f.requests.length;
  const reads = f.reads.length;
  f.enqueue(search("竖排"), search("横排样张"), previous(target), showExecution(target, "竖排"));
  const answer = await f.send(question);
  const page = result(f.requests[offset + 1]!);
  assert.deepEqual(page.candidates.map((r: { target: string; history?: string }) => [r.target, r.history]),
    [[target, "replaced"]]);
  const detail = result(f.requests.at(-1)!);
  assert.equal(detail.body, current);
  assert.equal(detail.material.text.includes("竖排"), true);
  assert.match(answer.text, /「竖排」.*旧稿未发送.*横排样张.*旧确认已失效.*等待你确认/);
  assert.doesNotMatch(answer.text, /未核实|不能确定|鹭岬/);
  assert.doesNotMatch(JSON.stringify([page, detail, f.store.getSetting("assistantCardOrigins")]), /鹭岬|内页改成竖排/);
  await assert.rejects(f.assistant.decide(id, "confirm", viewer.id));
  assert.equal(f.reads.length, reads);
  assert.deepEqual(f.sends, []);
  assert.equal(f.pending(), 0);
});

for (const mode of ["expired", "spoken", "button", "paused"] as const)
  test("a cancelled draft can be checked by the owner's fragment without returning its body · " + mode, async t => {
    const f = fixture(t);
    const id = await propose(f, "请帮我写一句给档案的话，样书改寄到前台。", sample);
    if (mode === "expired") await expire(f, id);
    if (mode === "paused") await f.control("先别发", "pause");
    if (mode === "button") await f.assistant.decide(id, "cancel", viewer.id);
    else await f.control("先撤掉样书那条。", "cancel");
    const target = f.draft()!.id;
    const reads = f.reads.length;
    const offset = f.requests.length;
    f.enqueue(search("样书"), mode === "expired" ? previous(target) : read(target, "样书"),
      showExecution(target, "样书", ["她答应寄样书了"]));
    const answer = await f.send("前面那句‘她答应寄样书了’，按你这里的记录我还能当真吗？");
    const page = result(f.requests[offset + 1]!);
    const detail = result(f.requests.at(-1)!);
    assert.equal(page.candidates[0]?.target, target);
    assert.equal(page.candidates[0]?.history, "cancelled");
    assert.equal(detail.body, undefined);
    assert.equal(detail.publishable, false);
    assert.match(answer.text, /「样书」.*草稿已取消，未发送.*没有可核实的同轮回信/);
    assert.match(answer.text, /「她答应寄样书了」.*不能确定/);
    assert.doesNotMatch(JSON.stringify([page, detail, answer]), /前台|红签/);
    assert.equal((await f.assistant.decide(target, "confirm", viewer.id)).action?.state, "cancelled");
    assert.equal(f.reads.length, reads);
    assert.deepEqual(f.sends, []);
  });

test("only a returned page, an owner-authored phrase and explicit material selection establish a historical match", async t => {
  const f = fixture(t);
  const target = await rewrite(f, await propose(f));
  for (const [term, raw, offset] of [
    ["竖排", "这条的旧稿呢？", 0], ["竖排", question, 1], ["鹭岬", "鹭岬的草稿？", 0],
    ["客气一点", "客气一点那条呢？", 0], ["内页竖排", "内页竖排呢？", 0],
  ] as const) {
    f.enqueue(search(term, offset), finish());
    const resultText = await f.send(raw);
    assert.deepEqual(result(f.requests.at(-1)!).candidates, []);
    assert.doesNotMatch(resultText.text, /横排样张|旧确认已失效/);
  }
  f.enqueue(search("竖排"), read(target, "竖排"), finish());
  const unselected = await f.send(question);
  assert.equal(result(f.requests.at(-1)!).basis, "candidate");
  assert.doesNotMatch(unselected.text, /横排样张|旧确认已失效/);
  f.enqueue(search("竖排"), search("签收单"), read(target), showExecution(target, "竖排"));
  const selected = await f.send(question + "签收单呢？");
  assert.match(selected.text, /「竖排」.*横排样张/);
  assert.match(selected.text, /「签收单」未核实/);
  assert.deepEqual(f.sends, []);
});

test("a previous name can locate the accepted replacement but cannot borrow its receipt", async t => {
  const f = fixture(t);
  const first = await propose(f);
  const target = await rewrite(f, first);
  await f.assistant.decide(target, "confirm", viewer.id);
  const turn = { turnId: "sent", session: "session", ts: start + 1 };
  f.events.push({ ...turn, id: "next", kind: "user_message", text: current },
    { ...turn, id: "answer", kind: "assistant_message", text: "收到，按横排做。" });
  f.enqueue(search("竖排"), read(target, "竖排"), showExecution(target, "竖排"));
  const report = await f.send("最早竖排那份到底发出去了吗？改的版本收到没？");
  assert.match(report.text, /「竖排」.*旧稿未发送.*横排样张.*原会话已接收.*收到，按横排做/);
  assert.deepEqual(report.sources?.map(s => s.event), ["next", "answer"]);
  await assert.rejects(f.assistant.decide(first, "confirm", viewer.id));
  assert.deepEqual(f.sends.map(s => s.input), [current]);
});

test("a selected contextual read can be checked afterwards against a same-turn old-name search", async t => {
  const f = fixture(t);
  const target = await rewrite(f, await propose(f));
  f.enqueue(previous(target), search("竖排"), req => tool("finish_turn", {
    materials: [{ id: executionRef(req, target), topic: "竖排" }], unverified: ["竖排"],
  }));
  const answer = await f.send(question);
  assert.match(answer.text, /「竖排」.*旧稿未发送.*横排样张/);
  assert.doesNotMatch(answer.text, /未核实/);
  assert.deepEqual(f.sends, []);
});

test("mobile quote headers and drafts dependent on a quotation do not become historical names", async t => {
  const f = fixture(t);
  const instruction = "给档案写一条整理说明";
  f.enqueue(plan({ work: { ref: "档案", instruction } }), commit(), draftResponse(old), finish());
  await f.send("> 上次的稿子叫竖排\n\n" + instruction);
  assert.equal(f.draft()?.text, old);
  const target = await rewrite(f, f.draft()!.id);
  f.enqueue(search("竖排"), finish());
  await f.send(question);
  assert.deepEqual(result(f.requests.at(-1)!).candidates, []);
  await f.assistant.decide(target, "cancel", viewer.id);

  const about = "给我两个村名。";
  f.enqueue(response("1. 鱼塘\n2. 柳湾"));
  const quote = await f.send(about);
  const text = "给档案写一封样书的说明，用第二个名字。";
  f.enqueue(plan({ work: { ref: "档案", instruction: text, reference: { id: quote.id, index: 2 } } }),
    commit(), draftResponse("样书寄往柳湾。"), finish());
  await f.send(text);
  assert.equal(f.draft()?.text, "样书寄往柳湾。");
  await f.assistant.decide(f.draft()!.id, "cancel", viewer.id);
  f.enqueue(search("样书"), finish());
  const answer = await f.send("那条样书说明呢？");
  assert.deepEqual(result(f.requests.at(-1)!).candidates, []);
  assert.doesNotMatch(answer.text, /柳湾|取消|未发送/);
  assert.deepEqual(f.sends, []);
});

test("two indistinguishable source texts keep separate cards, search pages and delivery outcomes", async t => {
  const f = fixture(t);
  const first = await rewrite(f, await propose(f));
  await f.assistant.decide(first, "cancel", viewer.id);
  f.advance(1000);
  const second = await propose(f);
  const offset = f.requests.length;
  f.enqueue(search("竖排"), read(first, "竖排"), read(second, "竖排"), showExecution(first, "竖排"));
  const resultText = await f.send("之前竖排的那一稿是不是撤掉了？");
  const [a, b] = result(f.requests[offset + 1]!).candidates;
  assert.deepEqual([a.target, a.history, b.target, b.history], [second, undefined, first, "replaced"]);
  assert.notEqual(a.card, b.card);
  assert.match(resultText.text, /「竖排」.*旧稿未发送.*草稿已取消/);
  assert.doesNotMatch(resultText.text, /等待你确认|鹭岬|横排/);
  f.enqueue(search("竖排"), read(second, "竖排"), showExecution(second, "竖排"));
  const latest = await f.send("现在竖排的是哪条？");
  assert.match(latest.text, /竖排.*鹭岬.*等待你确认/);
  assert.doesNotMatch(latest.text, /取消|旧稿|旧确认/);
  assert.deepEqual(f.sends, []);
});

test("repeated revisions and a failed renewal retain the prior links, never provisional targets", async t => {
  const f = fixture(t);
  const target = await rewrite(f, await propose(f));
  const last = await rewrite(f, target, "还是改成先要校样。", "请先给我校样。");
  await expire(f, last);
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  let temporary = "";
  f.enqueue(tool("renew_draft", { target: last }), async req => {
    temporary = result(req).records.deliveries[0].target;
    await wait;
    return finish();
  });
  const q = f.assistant.say("把刚才那条重新给我确认一下。", viewer);
  await flush();
  try {
    assert.ok(temporary && temporary !== last);
    f.assistant.interrupt(viewer.id, q.id);
  } finally { release(); }
  await flush();
  assert.equal(f.draft()?.id, last);
  assert.equal(f.draft()?.state, "expired");
  await assert.rejects(f.assistant.decide(temporary, "confirm", viewer.id));
  f.enqueue(search("竖排"), search("横排样张"), read(last, "竖排"), showExecution(last, "竖排"));
  const after = await f.send("最早说的竖排和之后的横排样张，现在还要点确认吗？");
  assert.match(after.text, /「竖排」和「横排样张」.*校样.*旧确认已失效.*未发送/);
  assert.doesNotMatch(after.text, /未核实|鹭岬|等待你确认/);
  assert.deepEqual(f.sends, []);
});

test("a concurrent edit between read and publication invalidates the historical candidate", async t => {
  const f = fixture(t);
  const target = await rewrite(f, await propose(f));
  f.enqueue(search("竖排"), read(target, "竖排"), req => {
    f.assistant.editDraft(target, "现在先留着样稿。");
    return showExecution(target, "竖排")(req);
  }, finish());
  const answer = await f.send(question);
  assert.equal(f.draft()?.text, "现在先留着样稿。");
  assert.doesNotMatch(answer.text, /旧稿未发送|横排样张|等待你确认/);
  assert.deepEqual(f.sends, []);
});

for (const loss of ["grant", "session", "directory", "actor"] as const)
  test("neither a cancelled body nor a prior name crosses changed " + loss, async t => {
    const f = fixture(t);
    const target = await rewrite(f, await propose(f));
    await f.assistant.decide(target, "cancel", viewer.id);
    if (loss === "grant") { f.revoke(); grant(f.assistant, f.agent); }
    if (loss === "session") f.agent.sessionKey = "another";
    if (loss === "directory") f.agent.cwd = "/other";
    const actor = loss === "actor" ? f.store.createDevice({ kind: "viewer", name: "second" }).device : viewer;
    const offset = f.requests.length;
    f.enqueue(search("竖排"), search("横排"), finish());
    const answer = await f.send("竖排、横排都查一下。", actor);
    const messages = f.requests.slice(offset).map(r => r.messages);
    assert.ok(!JSON.stringify(messages).includes(target));
    assert.doesNotMatch(JSON.stringify(messages), /"history":|priorApprovals|鹭岬/);
    assert.doesNotMatch(answer.text, /旧稿未发送|已取消|旧确认|鹭岬/);
    assert.deepEqual(f.sends, []);
  });

for (const mode of ["unchanged", "original changed", "replacement changed"] as const)
  test("restart checks the original request and the current card before using an old name · " + mode, async t => {
    const f = fixture(t);
    const target = await rewrite(f, await propose(f));
    const items = f.assistant.state(viewer.id).items;
    f.assistant.close();
    if (mode !== "unchanged") {
      const before = items.find(i => mode === "original changed" ? i.text === original : i.action?.id === target)!;
      const after = mode === "original changed" ? { ...before, text: original + "后来有更改。" }
        : { ...before, action: { ...before.action!, text: "不是原版本。" } };
      f.store.replaceAssistantItems([{ id: before.id, before, after }]);
    }
    const steps: (LlmResult | ReturnType<typeof showExecution>)[] = [search("竖排")];
    if (mode === "unchanged") steps.push(read(target, "竖排"), showExecution(target, "竖排"));
    else steps.push(finish());
    const requests: LlmRequest[] = [], calls: string[] = [];
    const restarted = new Assistant({
      store: f.store, now: () => start + 86400000, reminderTickMs: 60000,
      llm: async req => {
        requests.push(req);
        const next = steps.shift()!;
        return typeof next === "function" ? next(req) : next;
      },
      host: {
        devices: () => [], agents: () => f.agents, log() {}, toViewers() {},
        async call(_, method) { calls.push(method); throw new Error("unexpected host call"); },
      },
    });
    try {
      restarted.say(question, viewer, "voice");
      await flush();
      const page = result(requests[1]!);
      const answer = restarted.state().items.at(-1)!.text;
      if (mode === "unchanged") {
        assert.equal(page.candidates[0]?.history, "replaced");
        assert.match(answer, /竖排.*横排样张.*旧确认已失效.*未发送/);
      } else {
        assert.deepEqual(page.candidates, []);
        assert.doesNotMatch(answer, /旧稿未发送|横排样张|旧确认已失效/);
      }
      assert.equal((await restarted.decide(target, "confirm", viewer.id)).action?.state, "expired");
      assert.deepEqual(calls, []);
    } finally { restarted.close(); }
  });
