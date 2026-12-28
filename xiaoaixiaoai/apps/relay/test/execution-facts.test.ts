import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Agent, OriginalRequest, RpcResult } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";
import { fixture, commit, finish, grant, plan, draftResponse, start, tool, viewer, showExecution } from "./commitment-fixture.ts";

const body = "先把第三项留在原处。";
const work = { ref: "档案", message: body };
const reply = "第三项保留，第四项等你定。";
const question = { session: "session", turnId: "sent", id: "accepted-input", kind: "user_message", text: body, ts: start } as const;
const response = { session: "session", turnId: "sent", id: "same-turn", kind: "assistant_message", text: reply, ts: start } as const;
type Fixture = ReturnType<typeof fixture>;

async function inspect(f: Fixture, target = f.draft()!.id, subject = work.ref, actor = viewer) {
  f.enqueue(tool("read_execution", { target, subject }), finish());
  return f.send("现在查一下「" + subject + "」的进度。", actor);
}

function exploration(f: Fixture) {
  const content = f.requests.at(-1)!.messages.at(-1)!.content;
  assert.ok(Array.isArray(content));
  const block = content.at(-1);
  assert.ok(block?.type === "tool_result" && !block.is_error);
  const detail = JSON.parse(block.content);
  assert.equal(detail.publishable, false);
  return detail;
}

async function accept(f: Fixture) {
  await f.schedule("转交档案，" + body, { work });
  const target = f.draft()!.id;
  await f.assistant.decide(target, "confirm", viewer.id);
  await f.assistant.decide(target, "confirm", viewer.id);
  assert.equal(f.sends.length, 1);
  assert.equal(f.sends[0]?.input, body);
  return target;
}

test("one foreground grant verifies a particular send and puts both message links on the phone", async t => {
  const f = fixture(t, ["read"]);
  const target = await accept(f);
  const initial = await inspect(f);
  assert.ok(initial.text.includes(body));
  assert.match(initial.text, /原会话已接收/);
  assert.match(initial.text, /窗口显示未核实/);
  assert.match(initial.text, /还没核实/);
  assert.equal(initial.sources, undefined);
  assert.doesNotMatch(JSON.stringify(f.requests.at(-1)), new RegExp(f.sends[0]!.requestId));
  f.events.push(question, { ...response, partial: true });
  const partial = await inspect(f);
  assert.match(partial.text, /原文已回读/);
  assert.doesNotMatch(partial.text, new RegExp(reply));
  assert.deepEqual(partial.sources?.map(s => s.event), [question.id]);
  assert.equal(f.draft()?.delivery?.replyId, undefined);
  f.events.pop();
  f.events.push(response, { ...question, id: "other-question", turnId: "other" },
    { ...response, id: "other-reply", turnId: "other", text: "别的任务的回信" });
  const complete = await inspect(f);
  assert.match(complete.text, new RegExp(reply));
  assert.doesNotMatch(complete.text, /别的任务/);
  assert.match(complete.text, /窗口显示未核实/);
  assert.deepEqual(complete.sources?.map(s => [s.agent, s.session, s.event]), [
    [f.agent.key, f.agent.sessionKey, question.id], [f.agent.key, f.agent.sessionKey, response.id],
  ]);
  assert.equal(f.draft()?.delivery?.replyId, response.id);
  assert.equal(f.draft()?.delivery?.originalId, question.id);
  await inspect(f);
  const next = f.requests.at(-2)!.system;
  for (const id of [target, question.id, response.id]) assert.ok(next.includes(id));
  for (const content of [body, reply, "别的任务的回信", f.sends[0]!.requestId]) assert.ok(!next.includes(content));
  assert.equal(f.sends.length, 1);
});

test("the verified reply opens a manual handoff draft, never a second send", async t => {
  const f = fixture(t, ["read"]);
  const target = await accept(f);
  f.events.push(question, response);
  const read = await inspect(f);
  const itemId = f.assistant.state().items.find(it => it.action?.id === target)!.id;
  const replyId = read.sources!.at(-1)!.event!;
  const request = { itemId, replyId, instruction: "第四项明天再看。" };
  const before = f.requests.length;
  for (const invalid of [
    [question, { ...question, id: "echo" }, response],
    [{ ...question, id: "replacement" }, response],
    [question, response, response],
  ]) {
    f.events.splice(2, Infinity, ...invalid);
    await assert.rejects(f.assistant.prepareReply(request, viewer), /核对|变化/);
    assert.equal(f.requests.length, before);
  }
  f.events.splice(2, Infinity, question, response);
  const followup = "第四项先搁下，明天再讨论。";
  f.enqueue(draftResponse(followup));
  const next = await f.assistant.prepareReply(request, viewer);
  assert.equal(next.action?.text, followup);
  assert.equal(next.action?.replyToEventId, response.id);
  assert.equal(next.agentSessionKey, question.session);
  assert.equal(next.action?.state, "pending");
  assert.notEqual(next.action?.id, target);
  assert.equal(f.sends.length, 1);
});

test("changed, missing and duplicate inputs never authenticate words from another message", async t => {
  const f = fixture(t, ["read"]);
  await accept(f);
  for (const list of [
    [response],
    [{ ...question, text: body + "补充" }, response],
    [question, { ...question, id: "copy" }, response],
    [question, { ...response, turnId: "other" }],
    [question, { ...response, id: question.id }],
    [question, { ...response, truncated: true }],
  ]) {
    f.events.splice(2, Infinity, ...list);
    const result = await inspect(f);
    assert.doesNotMatch(result.text, new RegExp(reply));
    assert.doesNotMatch(JSON.stringify(f.requests.at(-1)!.messages), new RegExp(reply));
    assert.equal(f.draft()?.delivery?.replyId, undefined);
  }
  assert.equal(f.sends.length, 1);
});

test("a saved proof survives transport loss but never authenticates edited history", async t => {
  const f = fixture(t, ["read"]);
  await accept(f);
  f.events.push(question, response);
  await inspect(f);
  f.events.splice(2, Infinity, { ...question, id: "replaced" }, { ...response, text: "冒名回信" });
  const mismatch = await inspect(f);
  assert.doesNotMatch(mismatch.text, /冒名回信/);
  assert.equal(mismatch.sources, undefined);
  f.onRead(() => { throw new Error("内部故障细节"); });
  const offline = await inspect(f);
  assert.match(offline.text, /读取失败/);
  assert.doesNotMatch(offline.text, /内部故障细节|冒名回信/);
  assert.equal(offline.sources, undefined);
  assert.equal(f.draft()?.delivery?.replyId, response.id);
  assert.equal(f.sends.length, 1);
});

test("a different viewer or an identical re-grant cannot adopt the owner's send", async t => {
  const f = fixture(t, ["read"]);
  const target = await accept(f);
  const other = f.store.createDevice({ kind: "viewer", name: "other" }).device;
  const before = f.reads.length;
  f.events.push(question, response);
  const denied = await inspect(f, target, work.ref, other);
  assert.doesNotMatch(denied.text, /已接收|第三项/);
  assert.ok(!f.requests.at(-2)!.system.includes(target));
  f.revoke();
  grant(f.assistant, f.agent, ["read"]);
  const after = await inspect(f, target);
  assert.doesNotMatch(after.text, /已接收|第三项/);
  assert.ok(!f.requests.at(-2)!.system.includes(target));
  assert.equal(f.reads.length, before);
  assert.equal(f.sends.length, 1);
});

test("revocation inside read_execution excludes the late reply from the card, model and phone", async t => {
  const f = fixture(t, ["read"]);
  await accept(f);
  f.events.push(question, response);
  f.onRead(f.revoke);
  const before = f.requests.length;
  const rejected = await inspect(f);
  assert.equal(f.requests.length, before + 1);
  assert.equal(f.draft()?.delivery?.replyId, undefined);
  assert.equal(rejected.sources, undefined);
  assert.doesNotMatch(rejected.text, new RegExp(reply));
  assert.equal(f.sends.length, 1);
});

test("a draft, a hold, its replacement and a cancellation report distinct states without reading or sending", async t => {
  const f = fixture(t);
  await f.schedule("转交档案，" + body, { work });
  const first = f.draft()!.id;
  assert.match((await inspect(f)).text, /等待你确认，尚未发送/);
  await f.control("过一会儿再看。", "pause");
  assert.equal(f.draft()!.held, true);
  assert.match((await inspect(f)).text, /暂停.*未发送/);
  assert.doesNotMatch((await inspect(f, first)).text, /等待你确认|已接收/);
  await f.control("恢复。", "resume");
  assert.equal(f.draft()!.held, undefined);
  assert.match((await inspect(f)).text, /等待你确认/);
  assert.notEqual(first, f.draft()?.id);
  await f.control("取消。", "cancel");
  const cancelled = await inspect(f);
  assert.match(cancelled.text, /取消.*未发送/);
  assert.ok(!cancelled.text.includes(body));
  assert.equal(f.reads.length, 2);
  assert.equal(f.sends.length, 0);
});

for (const change of ["expiry", "revocation", "cancel", "superseded", "restart"] as const) {
  test("a paused presentation flag has no independent authority after " + change, async t => {
    const f = fixture(t);
    await f.schedule("转交档案，" + body, { work });
    await f.control("放一放", "pause");
    const id = f.draft()!.id;
    assert.equal(f.draft()!.held, true);
    let assistant = f.assistant;
    switch (change) {
      case "expiry":
        f.advance(600000);
        await inspect(f);
        break;
      case "revocation":
        f.revoke();
        break;
      case "cancel":
        await assistant.decide(id, "cancel", viewer.id);
        break;
      case "superseded":
        await f.schedule("转交档案，另一份。", { work: { ref: "档案", message: "另一份。" } });
        break;
      case "restart":
        assistant.close();
        assistant = new Assistant({ store: f.store, host: {
          agents: () => f.agents, devices: () => [], toViewers() {}, log() {},
          async call() { throw new Error("restart must not read or send"); },
        } });
        break;
    }
    try {
      const old = assistant.state().items.find(i => i.action?.id === id)?.action;
      const state = ["expiry", "restart", "revocation"].includes(change) ? "expired" : "cancelled";
      assert.equal(old?.state, state);
      assert.equal(old?.held, undefined);
      assert.equal((await assistant.decide(id, "confirm", viewer.id)).action?.state, state);
      assert.equal(f.sends.length, 0);
    } finally {
      if (assistant !== f.assistant) assistant.close();
    }
  });
}

test("life records disclose metadata first, detail on demand, and never claim a delivered notification", async t => {
  const f = fixture(t, []);
  const text = "换净水器滤芯";
  await f.assistant.manage({ op: "create", kind: "reminder", text, dueAt: start + 3600000 });
  const target = f.assistant.state().affairs![0]!.id;
  const result = await inspect(f, target, text);
  assert.ok(f.requests.at(-2)!.system.includes(target));
  assert.ok(!f.requests.at(-2)!.system.includes(text));
  assert.ok(result.text.includes(text));
  assert.match(result.text, /已保存/);
  assert.doesNotMatch(result.text, /已通知|已送达/);
  await f.assistant.manage({ op: "pause", id: target });
  assert.match((await inspect(f, target, text)).text, /已暂停/);
  await f.assistant.manage({ op: "cancel", id: target });
  assert.match((await inspect(f, target, text)).text, /已取消/);
  assert.deepEqual(f.reads, []);
  assert.deepEqual(f.sends, []);
});

test("a manual reminder with no conversational antecedent stays exploratory across repeated pronouns", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "reminder", text: "洗衣服", dueAt: start + 3600000 });
  const target = f.assistant.state().affairs![0]!.id;
  for (const input of [{ target }, { target, via: "context", subject: "洗衣服" }]) {
    f.enqueue(tool("read_execution", input), finish());
    const result = await f.send("现在查一下这件事。");
    assert.equal(exploration(f).body, "洗衣服");
    assert.match(result.text, /未核实|没有核实/);
    assert.doesNotMatch(result.text, /洗衣服|已保存|已通知|已送达/);
    assert.equal(result.sources, undefined);
  }
  assert.deepEqual(f.reads, []);
});

test("a word shared by two different reminders cannot stand in for a complete subject", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "reminder", text: "给妈妈打电话", dueAt: start + 3600000 });
  const target = f.assistant.state().affairs![0]!.id;
  for (const binding of [{ subject: "打电话" }, {}]) {
    f.enqueue(tool("search_execution", { query: "打电话" }), tool("read_execution", { target, ...binding }), finish());
    const result = await f.send("给小姨打电话的提醒设了吗？");
    assert.equal(exploration(f).body, "给妈妈打电话");
    assert.match(result.text, /未核实|没有核实/);
    assert.doesNotMatch(result.text, /妈妈|已保存|已通知/);
    assert.equal(result.sources, undefined);
  }
});

test("an exact search followed by a read grounds only its match, then allows an explicit same-target reference", async t => {
  const f = fixture(t, []);
  for (const text of ["取围巾", "收快递"]) {
    await f.assistant.manage({ op: "create", kind: "reminder", text, dueAt: start + 3600000 });
  }
  const affairs = f.assistant.state().affairs!;
  const target = affairs.find(a => a.text === "取围巾")!.id;
  const other = affairs.find(a => a.text === "收快递")!.id;
  f.enqueue(tool("search_execution", { query: "取围巾" }), tool("read_execution", { target: other }),
    tool("read_execution", { target }), finish());
  const named = await f.send("查下取围巾。");
  assert.match(named.text, /取围巾.*已保存/);
  assert.doesNotMatch(named.text, /收快递|未核实/);
  await f.assistant.manage({ op: "pause", id: target });
  f.enqueue(tool("read_execution", { target, via: "context", subject: "取围巾" }),
    tool("read_execution", { target: other, via: "context", subject: "收快递" }), showExecution(target, { context: "那件事" }));
  const next = await f.send("那件事现在怎么样？");
  assert.equal(exploration(f).body, "收快递");
  assert.match(next.text, /取围巾.*已暂停/);
  assert.doesNotMatch(next.text, /收快递|已保存|未核实/);
});

test("reading a named candidate does not publish it without a selection or matching search", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "reminder", text: "取围巾", dueAt: start + 3600000 });
  const target = f.assistant.state().affairs![0]!.id;
  f.enqueue(tool("read_execution", { target }), finish());
  const result = await f.send("取围巾这件事先别管，查下收快递。");
  assert.equal(exploration(f).body, "取围巾");
  assert.match(result.text, /未核实|没有核实/);
  assert.doesNotMatch(result.text, /取围巾|已保存/);
  assert.equal(result.sources, undefined);
});

test("an earlier reminder cannot be signed as a different current subject or as an arbitrary pronoun", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "reminder", text: "取围巾", dueAt: start + 3600000 });
  const target = f.assistant.state().affairs![0]!.id;
  for (const subject of ["收快递", "我妈的电话", "那件事", "收"]) {
    const named = await inspect(f, target, "取围巾");
    assert.match(named.text, /取围巾.*已保存/);
    f.enqueue(tool("read_execution", { target, via: "context", subject }), finish());
    const result = await f.send(subject === "收" ? "提醒收快递。" : subject + "呢？");
    assert.doesNotMatch(result.text, /取围巾|已保存/);
    assert.equal(result.sources, undefined);
  }
});

test("a real reply for a different subject reaches the tool only, without becoming a new antecedent", async t => {
  const f = fixture(t, ["read"]);
  const target = await accept(f);
  f.events.push(question, response);
  const before = f.reads.length;
  for (const [raw, binding] of [
    ["给配音发信的事有回信吗？", { subject: "配音" }],
    ["那件事呢？", { via: "context", subject: work.ref }],
  ] as const) {
    f.enqueue(tool("read_execution", { target, ...binding }), finish());
    const result = await f.send(raw);
    const detail = exploration(f);
    assert.equal(detail.originalId, question.id);
    assert.equal(detail.replyId, response.id);
    assert.equal(detail.reply, reply);
    assert.match(result.text, /未核实|没有核实/);
    assert.doesNotMatch(result.text, /档案|已接收|已回读|第三项|未发送/);
    assert.equal(result.sources, undefined);
  }
  assert.equal(f.reads.length, before + 2);
  assert.equal(f.sends.length, 1);
});

test("a named recipient in this turn limits both contextual and direct reads of another recipient", async t => {
  const f = fixture(t, ["read"]);
  const other = { ...f.agent, title: "配音", key: "demo/runtime:voice", localId: "voice", sessionKey: "voice" };
  f.agents.push(other);
  grant(f.assistant, other, ["read"]);
  const target = await accept(f);
  f.events.push(question, response);
  for (const binding of [{ subject: work.ref, via: "context" }, { subject: body }]) {
    const known = await inspect(f);
    assert.deepEqual(known.sources?.map(s => s.event), [question.id, response.id]);
    f.enqueue(tool("read_execution", { target, ...binding }), finish());
    const wrong = await f.send("配音那件事有回信吗？原话是「" + body + "」");
    assert.equal(exploration(f).reply, reply);
    assert.match(wrong.text, /未核实|没有核实/);
    assert.doesNotMatch(wrong.text, /档案|已接收|同轮回信|第四项/);
    assert.equal(wrong.sources, undefined);
  }
  assert.equal(f.sends.length, 1);
});

test("context may select an earlier action by the exact recipient returned from exploration", async t => {
  const f = fixture(t, ["read"]);
  await f.schedule("转交档案，" + body, { work });
  const target = f.draft()!.id;
  f.enqueue(tool("read_execution", { target }), () => {
    const detail = exploration(f);
    return tool("read_execution", { target: detail.target, via: "context", subject: detail.recipient });
  }, showExecution(target, { context: "那件事" }));
  assert.match((await f.send("那件事进度呢？")).text, /档案.*等待你确认.*尚未发送/);
  for (const binding of [{ via: "context" }, { subject: "档案" }, { via: "context", subject: "那件事" }]) {
    assert.match((await inspect(f)).text, /等待你确认/);
    f.enqueue(tool("read_execution", { target, ...binding }), finish());
    const result = await f.send("妈妈的电话呢？");
    assert.doesNotMatch(result.text, /档案|等待你确认|已接收|尚未发送/);
    assert.equal(result.sources, undefined);
  }
  assert.equal(f.sends.length, 0);
});

test("exploring the same candidate again cannot remove the version check from a previous result", async t => {
  const f = fixture(t);
  await f.schedule("转交档案，" + body, { work });
  const target = f.draft()!.id;
  f.enqueue(tool("read_execution", { target, subject: work.ref }), tool("read_execution", { target, subject: "配音" }), () => {
    f.assistant.editDraft(target, "改为保留第四项。");
    return finish();
  });
  const result = await f.send("档案和配音的进度呢？");
  assert.notEqual(f.draft()?.id, target);
  assert.doesNotMatch(result.text, /档案.*等待你确认|尚未发送|第三项/);
  assert.match(result.text, /变化|重新核对|未核实/);
  assert.equal(result.sources, undefined);
  assert.equal(f.sends.length, 0);
});

test("an event reminder is visible only under its own still-current grant", async t => {
  const f = fixture(t);
  const text = "通知我安排下一步";
  f.enqueue(tool("set_reminder", { text, agent: f.agent.key, until: "blocked" }), finish());
  await f.send("遇到问题时" + text);
  const target = f.assistant.state().reminders[0]!.id;
  const actual = await inspect(f, target, text);
  assert.ok(actual.text.includes(text));
  assert.match(actual.text, /需要你处理时/);
  f.revoke();
  grant(f.assistant, f.agent);
  const denied = await inspect(f, target, text);
  assert.ok(!denied.text.includes(text));
  assert.ok(!f.requests.at(-2)!.system.includes(target));
  assert.deepEqual(f.reads, []);
});

test("a manual revision between inspection and presentation invalidates the old answer", async t => {
  const f = fixture(t);
  await f.schedule("转交档案，" + body, { work });
  const id = f.draft()!.id;
  f.enqueue(tool("read_execution", { target: id, subject: work.ref }), () => {
    f.assistant.editDraft(id, "新的第三项。");
    return finish();
  });
  const answer = await f.send("档案刚才是哪个版本？");
  assert.notEqual(f.draft()?.id, id);
  assert.match(answer.text, /变化|重新核对/);
  assert.doesNotMatch(answer.text, /等待你确认/);
  assert.deepEqual(f.sends, []);
});

test("a schedule change between inspection and presentation retires the old deadline", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "reminder", text: "剪枝", dueAt: start + 1800000 });
  const id = f.assistant.state().affairs![0]!.id;
  f.enqueue(tool("read_execution", { target: id, subject: "剪枝" }), async () => {
    await f.assistant.manage({ op: "reschedule", id, dueAt: start + 3600000 });
    return finish();
  });
  const answer = await f.send("剪枝原来几点来着？");
  assert.match(answer.text, /变化|重新核对/);
  assert.doesNotMatch(answer.text, /09:30|已保存/);
  assert.equal(f.assistant.state().affairs![0]!.dueAt, start + 3600000);
});

for (const fault of ["queued", "unknown", "wrong-request", "missing-turn", "timeout", "rejected", "paged", "revoke-on-page"] as const) {
  test("execution facts require a matching receipt and authorized pages · " + fault, async t => {
    const store = new Store(":memory:");
    const a: Agent = {
      key: "demo/runtime:s", sessionKey: "session", source: "runtime", localId: "s", deviceId: "demo",
      title: "档案", isShell: false, status: "idle", canSend: true, originalWindow: true, harness: "codex", updatedAt: start,
    };
    const steps = [plan({ work }), commit(), finish()];
    const paged = fault === "paged" || fault === "revoke-on-page";
    let sends = 0, reads = 0;
    const assistant = new Assistant({
      store, now: () => start, reminderTickMs: 60000, llm: async () => steps.shift()!,
      host: {
        agents: () => [a], devices: () => [], toViewers() {}, log() {},
        async call(_, method, input) {
          if (method === "session.events") {
            reads++;
            if (paged && sends) {
              if (!("before" in input))
                return { sessionKey: "session", more: true, nextBefore: "cursor", events: [response] } as RpcResult<typeof method>;
              assert.equal(input.before, "cursor");
              if (fault === "revoke-on-page") assistant.permissions.change(viewer.id, {
                op: "revoke", confirmed: true, agent: a.key, session: "session", previous: assistant.permissions.list()[0]!.version,
              });
              return { sessionKey: "session", more: false, events: [question] } as RpcResult<typeof method>;
            }
            return { sessionKey: "session", more: false, events: [] } as RpcResult<typeof method>;
          }
          assert.equal(method, "runtimeSessions.submit");
          sends++;
          if (fault === "timeout") throw new Error("内部传输故障");
          const requestId = (input as OriginalRequest).requestId;
          return {
            requestId: fault === "wrong-request" ? "another" : requestId,
            status: paged || ["wrong-request", "missing-turn"].includes(fault) ? "accepted" : fault,
            turnId: fault === "missing-turn" ? undefined : "sent", originalId: "fake-q", replyId: "fake-a",
            reason: "编造的已送达信息",
          } as RpcResult<typeof method>;
        },
      },
    });
    t.after(() => { assistant.close(); store.close(); });
    grant(assistant, a, ["read"]);
    assistant.say("转交档案，" + body, viewer);
    await setImmediate();
    const id = assistant.state().items.find(i => i.action)!.action!.id;
    await assistant.decide(id, "confirm", viewer.id);
    await assistant.decide(id, "confirm", viewer.id);
    steps.push(tool("read_execution", { target: id, subject: work.ref }), finish());
    assistant.say("档案的进度呢？", viewer);
    await setImmediate();
    const state = assistant.state();
    const result = state.items.at(-1)!;
    const d = state.items.find(i => i.action)?.action?.delivery;
    assert.equal(sends, 1);
    assert.equal(reads, paged ? 4 : 2);
    assert.doesNotMatch(JSON.stringify(state.items), /编造的已送达信息|fake-q|fake-a/);
    if (fault === "paged") {
      assert.match(result.text, new RegExp(reply));
      assert.equal(d?.replyId, response.id);
      assert.deepEqual(result.sources?.map(s => s.event), [question.id, response.id]);
      return;
    }
    if (fault === "revoke-on-page") {
      assert.doesNotMatch(result.text, new RegExp(reply));
      assert.equal(result.sources, undefined);
      assert.equal(d?.replyId, undefined);
      assert.equal(d?.originalId, undefined);
      return;
    }
    assert.match(result.text, fault === "queued" ? /排队/ : fault === "rejected" ? /拒绝/ : /未知/);
    assert.doesNotMatch(result.text, /已送达|已接收|内部传输故障/);
    assert.equal(result.sources, undefined);
    assert.equal(d?.originalId, undefined);
    assert.equal(d?.replyId, undefined);
    assert.equal(d?.turnId, undefined);
  });
}
