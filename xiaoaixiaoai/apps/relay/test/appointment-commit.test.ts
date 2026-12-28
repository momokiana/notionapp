import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Affair, Reminder } from "@xiaoaixiaoai/protocol";
import { fixture, commit, finish, plan, draftResponse, stamp, time, tool, showExecution, viewer } from "./commitment-fixture.ts";
import { call, owner, workspace } from "./event-fixture.ts";
import { replaceIn } from "./work-choice-fixture.ts";
import { additionFor } from "./appointment-choice-fixture.ts";

const text = "收实验样品";
const request = "一小时后，十点提醒我" + text;
const reminder = { op: "reminder", text, at: time(10) };
function pending(f: ReturnType<typeof fixture>) {
  const { id, version } = f.assistant.state(viewer.id).works!.find(w => w.title === text && w.state === "open")!;
  return { id, version };
}
const create = {
  schedule: () => plan({ life: [reminder] }),
  timer: () => tool("set_reminder", { text, in_minutes: 60 }),
};

for (const first of ["schedule", "timer"] as const)
  for (const second of ["schedule", "timer"] as const)
    test("one stored reminder, one receipt per request · " + first + " then " + second, async t => {
      const f = fixture(t, []);
      f.enqueue(create[first](), ...(first === "schedule" ? [commit()] : []), finish());
      const saved = await f.send(request);
      assert.match(saved.text, /提醒已记录/);
      const before = f.assistant.state().affairs!;
      assert.deepEqual(before.map(a => [a.text, a.dueAt, a.state]), [[text, stamp(10), "waiting"]]);
      f.enqueue(create[second](), ...(second === "schedule" ? [commit()] : []), finish());
      const existing = await f.send(request);
      assert.match(existing.text, /已存在/);
      assert.doesNotMatch(existing.text, /已记录|未完成|没有完成/);
      assert.deepEqual(f.assistant.state().affairs, before);
      assert.deepEqual(f.store.listReminders(), []);
      assert.deepEqual(f.store.getSetting("affairs"), JSON.parse(JSON.stringify(before)));
      assert.deepEqual([f.reads, f.sends], [[], []]);
    });

for (const method of ["schedule", "timer"] as const)
  test("a time-only follow-up completes a single-use reminder and exposes the real record · " + method, async t => {
    const f = fixture(t, []);
    const question = "希望几点提醒你？";
    f.enqueue(tool("ask_owner", { need:"time", parts: [{ purpose: "life", text }] }));
    const asked = await f.send("记得叫我" + text);
    assert.ok(asked.text.includes(question));
    assert.equal(f.assistant.state().affairs?.length, 0);
    const timing = { source: pending(f), basis: [{ authored: "上午十点" }] };
    f.enqueue(...(method === "schedule" ? [plan({life:[{...reminder, ...timing}]}), commit()] :
      [tool("set_reminder", { text, in_minutes: 60, ...timing })]), finish());
    const saved = await f.send("上午十点");
    assert.ok(f.requests.at(-2)!.system.includes(text));
    assert.match(saved.text, /提醒已记录/);
    const entry = f.assistant.state().affairs![0]!;
    assert.deepEqual([entry.text, entry.dueAt], [text, stamp(10)]);
    f.enqueue(tool("read_execution", { target: entry.id, via: "context", subject: text }), showExecution(entry.id, { context: "那件事" }));
    const confirmation = await f.send("那件事定在什么时候？");
    assert.ok(f.requests.at(-2)!.system.includes(entry.id));
    assert.ok(!f.requests.at(-2)!.system.includes(text));
    assert.match(confirmation.text, /收实验样品.*已保存.*10:00/);
    f.enqueue(tool("set_reminder", { text, in_minutes: 90 }), finish());
    const replay = await f.send("聊点别的吧");
    assert.doesNotMatch(replay.text, /已记录/);
    assert.equal(f.assistant.state().affairs?.length, 1);
  });

test("timer can be paused, found, rescheduled, resumed and cancelled by its original ID", async t => {
  const f = fixture(t, []);
  f.enqueue(create.timer(), finish());
  await f.send(request);
  const id = f.assistant.state().affairs![0]!.id;
  const change = (op: string, at?: string, authored?: string) => {
    const version = f.assistant.state().affairs![0]!.version;
    f.enqueue(tool("read_execution", { target: id, version }),
      plan({ life: [{ op, target: id, version, ...(at ? { at } : {}), ...(authored && { basis: [{ authored }] }) }] }), commit(), finish());
    return f.send("调整刚才的提醒" + (authored ? "到" + authored : ""));
  };
  assert.match((await change("pause")).text, /已暂停/);
  const duplicate = await f.schedule(request, { life: [reminder] });
  assert.match(duplicate.text, /已存在.*暂停/);
  const paused = f.assistant.state().affairs;
  await change("reschedule", time(11));
  assert.deepEqual(f.assistant.state().affairs, paused);
  await change("reschedule", time(11), "十一点");
  assert.deepEqual(f.assistant.state().affairs?.map(a => [a.id, a.dueAt, a.state]), [[id, stamp(11), "paused"]]);
  f.enqueue(tool("list_reminders"), finish());
  await f.send("提醒清单里有什么？");
  const listed = JSON.stringify(f.requests.at(-1)!.messages);
  assert.ok(listed.includes(id) && listed.includes(text) && listed.includes("已暂停"));
  await change("resume");
  assert.equal(f.assistant.state().affairs![0]?.state, "waiting");
  assert.ok(f.assistant.cancelReminder(id));
  assert.equal(f.assistant.state().affairs![0]?.state, "cancelled");
  assert.equal(f.assistant.cancelReminder(id), false);
  const cancelled = { target: id, version: f.assistant.state().affairs![0]!.version };
  f.enqueue(tool("read_execution", cancelled), req => plan({ life: [{ ...reminder,
    addition: additionFor(req, "reminder", request), retain: [cancelled] }] }), commit(), finish());
  await f.send(request);
  const next = f.assistant.state().affairs!.find(a => a.state === "waiting")!;
  assert.ok(next && next.id !== id);
});

test("a mixed retry keeps the saved reminder and finishes the missing draft", async t => {
  const f = fixture(t);
  const instruction = "让档案那边区分两个版本";
  const work = { ref: "档案", instruction, apart: ["另外一小时后", "十点提醒我"] };
  const mixed = plan({ work, life: [reminder] });
  const input = instruction + "，另外" + request;
  f.enqueue(mixed, commit(), () => { throw Error("mock drafting outage"); }, finish());
  const partial = await f.send(input);
  assert.match(partial.text, /提醒已记录/);
  assert.match(partial.text, /其余安排未完成/);
  const before = f.assistant.state().affairs!;
  assert.equal(before.length, 1);
  assert.equal(f.draft(), undefined);
  f.enqueue(mixed, req => plan({ work: { ...work, source: replaceIn(req, instruction, instruction) },
    life: [reminder] }), commit(), draftResponse("请把两个版本分开标记。"), finish());
  const retried = await f.send(input);
  assert.doesNotMatch(retried.text, /提醒已记录|其余安排未完成/);
  assert.deepEqual(f.assistant.state().affairs, before);
  assert.equal(f.draft()?.text, "请把两个版本分开标记。");
  assert.equal(f.draft()?.state, "pending");
  assert.equal(f.sends.length, 0);
});

test("reject collisions before committing siblings or rescheduling another active reminder", async t => {
  const f = fixture(t, []);
  await f.schedule(request, { life: [reminder, reminder] });
  await f.assistant.manage({ op: "create", kind: "reminder", text, dueAt: stamp(11) });
  const before = f.assistant.state().affairs!;
  assert.equal(before.length, 2);
  const move = { op: "reschedule", target: before[1]!.id, version: before[1]!.version, at: time(10), basis: [{ authored: "十点" }] };
  f.enqueue(tool("read_execution", { target: move.target, version: move.version }),
    plan({ life: [{ op: "todo", text: "换鞋" }, move] }), commit(), finish());
  await f.send("加上换鞋，再把第二个提醒提前到十点");
  assert.deepEqual(f.assistant.state().affairs, before);
  await assert.rejects(f.assistant.manage({ op: "reschedule", id: move.target, dueAt: stamp(10) }));
  assert.deepEqual(f.assistant.state().affairs, before);
});

test("concurrent pause and resume invalidates the earlier proposal even when fields match again", async t => {
  const f = fixture(t, []);
  await f.schedule(request, { life: [reminder] });
  const id = f.assistant.state().affairs![0]!.id;
  f.enqueue(tool("read_execution", { target: id, version: 1 }),
    plan({ life: [{ op: "cancel", target: id, version: 1 }] }), async () => {
    await f.assistant.manage({ op: "pause", id });
    await f.assistant.manage({ op: "resume", id });
    return commit();
  }, finish());
  const denied = await f.send("取消那件事");
  assert.doesNotMatch(denied.text, /已取消/);
  assert.equal(f.assistant.state().affairs![0]!.state, "waiting");
});

test("a failed personal write has no success receipt or in-memory phantom and can be retried", async t => {
  const f = fixture(t, []);
  const put = f.store.putSetting.bind(f.store);
  const fault = t.mock.method(f.store, "putSetting", (key: string, value: unknown) => {
    if (key === "affairs") throw Error("synthetic storage fault");
    put(key, value);
  });
  f.enqueue(create.timer(), finish());
  const failed = await f.send(request);
  assert.ok(fault.mock.calls.some(c => c.arguments[0] === "affairs"));
  assert.match(failed.text, /保存失败/);
  assert.doesNotMatch(failed.text, /已记录|定好了|synthetic storage fault/);
  assert.equal(f.assistant.state().affairs?.length, 0);
  assert.deepEqual(f.assistant.state().reminders, []);
  fault.mock.restore();
  f.enqueue(create.schedule(), req => plan({ life: [{ ...reminder, source: replaceIn(req, text, text),
    basis: [{ authored: "十点" }] }] }), commit(), finish());
  assert.match((await f.send(request)).text, /提醒已记录/);
  assert.equal(f.assistant.state().affairs?.length, 1);
});

test("both tools allow 500 characters, reject overflow and hide manual credential entries from lists", async t => {
  const f = fixture(t, []);
  const body = "用".repeat(500);
  for (const item of [body, body + "量"]) {
    await f.schedule(item, { life: [{ ...reminder, text: item }] });
    const timer = item.replaceAll("用", "取");
    const prior = f.assistant.state().affairs![0]!;
    const ref = { target: prior.id, version: prior.version };
    f.enqueue(tool("read_execution", ref),
      req => tool("set_reminder", { text: timer, in_minutes: 120, addition: additionFor(req, "reminder", timer), retain: [ref] }),
      finish());
    await f.send(timer);
    assert.deepEqual(f.assistant.state().affairs?.map(a => a.dueAt), [stamp(10), stamp(11)]);
    assert.deepEqual(f.assistant.state().affairs?.map(a => a.text), [body, "取".repeat(500)]);
  }
  const privateText = "密码相关事项";
  await f.assistant.manage({ op: "create", kind: "reminder", text: privateText, dueAt: stamp(12) });
  f.enqueue(tool("list_reminders"), finish());
  await f.send("查一下提醒");
  const listed = JSON.stringify(f.requests.at(-1)!.messages);
  assert.ok(listed.includes(body) && !listed.includes(privateText));
});

test("a time-only answer can retry after storage failure without losing its pending source", async t => {
  const f = fixture(t, []);
  f.enqueue(tool("ask_owner", { need: "time", parts: [{ purpose: "life", text }] }));
  await f.send("请提醒我" + text);
  const put = f.store.putSetting.bind(f.store);
  const fault = t.mock.method(f.store, "putSetting", (key: string, value: unknown) => {
    if (key === "affairs") throw Error("synthetic storage fault");
    put(key, value);
  });
  f.enqueue(tool("set_reminder", { text, in_minutes: 60, source: pending(f), basis: [{ authored: "一个小时后" }] }), finish());
  const failed = await f.send("一个小时后");
  assert.ok(fault.mock.calls.some(c => c.arguments[0] === "affairs"));
  assert.doesNotMatch(failed.text, /已记录/);
  assert.deepEqual(f.assistant.state().affairs, []);
  fault.mock.restore();
  const item = f.assistant.state().items.find(i => i.role === "user" && i.text === "一个小时后")!.id;
  f.enqueue(tool("update_work", { parts: [{ purpose: "life", text, source: pending(f), conditions: ["十点"],
    retireConditions: [{ item, authored: "一个小时后", basis: "改为十点" }],
    schedule: { at: time(10), basis: [{ authored: "十点" }] } }] }),
  () => plan({ life: [{ ...reminder, source: pending(f) }] }), commit(), finish());
  const recovered = await f.send("改为十点再试一次");
  assert.match(recovered.text, /提醒已记录/);
  assert.deepEqual(f.assistant.state().affairs?.map(a => [a.text, a.dueAt]), [[text, stamp(10)]]);
});

test("an existing appointment never supplies a missing owner source to either creation tool", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "reminder", text, dueAt: stamp(10) });
  for (const propose of [create.schedule, create.timer]) {
    f.enqueue(propose(), finish());
    const result = await f.send("说说今天天气");
    assert.doesNotMatch(result.text, /已存在|已记录|收实验样品/);
    assert.equal(f.assistant.state().affairs?.length, 1);
  }
});

test("an immediate timer survives a model outage once, without a silent retry", async t => {
  const f = fixture(t, []);
  f.enqueue(create.timer(), () => { throw Error("model interrupted"); });
  const result = await f.send(request);
  assert.match(result.text, /提醒已记录/);
  assert.match(result.text, /Astra/);
  assert.equal(f.assistant.state().affairs?.length, 1);
  const retry = await f.schedule(request, { life: [reminder, { op: "todo", text }] });
  assert.match(retry.text, /提醒已存在/);
  assert.match(retry.text, /待办已记录/);
  assert.deepEqual(f.assistant.state().affairs?.map(a => a.kind), ["reminder", "todo"]);
});

test("a legacy timer survives interrupted migration, fires once and cannot reopen a closed ID", async t => {
  const f = workspace(t);
  const old = { id: "legacy", text, dueAt: f.now + 2000, createdAt: f.now };
  f.store.putReminder(old.id, old);
  f.store.putReminder("copy", { ...old, id: "copy" });
  const interrupted = t.mock.method(f.store, "deleteReminder", () => { throw Error("temporary failure"); });
  assert.throws(() => f.restart(), /temporary failure/);
  assert.equal(f.store.getSetting<Affair[]>("affairs")?.length, 1);
  interrupted.mock.restore();
  f.restart();
  assert.deepEqual(f.store.listReminders(), []);
  assert.deepEqual(f.assistant.state().affairs?.map(a => [a.id, a.dueAt]), [[old.id, old.dueAt]]);
  await f.advance(2000);
  assert.deepEqual(f.notices.map(n => [n.affairId, n.body]), [[old.id, text]]);
  f.store.putReminder(old.id, old);
  f.restart();
  await f.advance(2000);
  assert.equal(f.notices.length, 1);
  assert.equal(f.assistant.state().affairs?.[0]!.state, "done");
});

test("timer deadline after a restart and the separate permission-bound status reminder", async t => {
  const steps = [
    call("set_reminder", { text, in_minutes: 0.05 }), call("finish_turn", {}),
    call("set_reminder", { text, agent: "pc/runtime:sample", until: "finished" }), call("finish_turn", {}),
  ];
  const f = workspace(t, async () => steps.shift()!);
  f.grant();
  f.assistant.say("三秒后提醒我" + text, owner);
  await setImmediate();
  f.assistant.say("它停下时也提醒我" + text, owner);
  await setImmediate();
  const timer = f.assistant.state().affairs![0]!;
  assert.equal(timer.dueAt, f.now + 3000);
  assert.deepEqual(f.store.listReminders<Reminder>().map(r => r.agent), [f.a.key]);
  f.restart();
  f.revoke();
  f.publish();
  f.publish({ status: "done" });
  await f.advance(3000);
  f.restart();
  await f.advance(3000);
  assert.deepEqual(f.notices.map(n => [n.affairId, n.body]), [[timer.id, text]]);
  assert.deepEqual([f.reads, f.submissions], [[], []]);
});
