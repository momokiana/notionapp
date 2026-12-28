import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { Affair, AffairCommand } from "@xiaoaixiaoai/protocol";
import type { LlmRequest } from "../src/assistant/llm.ts";
import type { AppointmentRef } from "../src/assistant/personal-proposal.ts";
import { fixture, commit, finish, plan, stamp, time, tool, viewer } from "./commitment-fixture.ts";
import { owner, workspace } from "./event-fixture.ts";
import { additionFor } from "./appointment-choice-fixture.ts";

const old = "取围巾", text = "取外套";
const read = (target: string, subject?: string, version?: number) =>
  tool("read_execution", { target, subject, version });
const edit = (target: string, version: number, body = text, at?: string, authored?: string) =>
  ({ op: "edit", target, version, text: body, at, ...(authored && { basis: [{ authored }] }) });
const initial = { op: "reminder", text: old, at: time(10) };
function result(request: LlmRequest, rejected = false) {
  const message = request.messages.at(-1)!.content;
  assert.ok(Array.isArray(message) && message[0]?.type === "tool_result");
  assert.equal(!!message[0].is_error, rejected, message[0].content);
  return JSON.parse(message[0].content);
}

test("search → read → edit → actual receipt → fresh read displays only the new appointment", async t => {
  const f = fixture(t, []);
  await f.schedule("十点提醒我取围巾", { life: [initial] });
  const [prior] = f.assistant.state().affairs!;
  const put = t.mock.method(f.store, "putSetting");
  f.enqueue(tool("search_execution", { query: old }), req => {
    const [candidate] = result(req).candidates;
    assert.deepEqual([candidate.target, candidate.version], [prior!.id, 1]);
    return read(candidate.target, old, candidate.version);
  }, req => {
    const { target, version, body } = result(req);
    assert.equal(body, old);
    return plan({ life: [edit(target, version, text, time(11), "十一点")] });
  }, () => {
    assert.deepEqual(f.assistant.state().affairs, [prior]);
    return commit();
  }, req => {
    const outcome = result(req);
    assert.equal(outcome.status, "applied");
    assert.deepEqual(outcome.completed, [prior!.id]);
    assert.deepEqual(outcome.pending, []);
    const [saved] = outcome.records.life;
    assert.deepEqual([saved.target, saved.version, saved.dueAt], [prior!.id, 2, stamp(11)]);
    return read(saved.target, undefined, saved.version);
  }, req => {
    assert.equal(result(req).body, text);
    return finish();
  });
  const answer = await f.send("取围巾改成十一点取外套");
  assert.equal(f.pending(), 0, answer.text);
  assert.match(answer.text, /取外套.*已保存.*11:00/);
  assert.doesNotMatch(answer.text, /取围巾|未核实|10:00/);
  assert.equal(put.mock.calls.filter(c => c.arguments[0] === "affairs").length, 1);
  assert.deepEqual(f.assistant.state().affairs?.map(a => [a.id, a.createdAt, a.text, a.version, a.dueAt]),
    [[prior!.id, prior!.createdAt, text, 2, stamp(11)]]);
  assert.deepEqual([f.reads, f.sends], [[], []]);
});

for (const via of ["plan", "timer"]) {
  test("a mistaken addition returns a repairable choice and can become one edit · " + via, async t => {
    const f = fixture(t, []);
    await f.schedule("十点提醒我取围巾", { life: [initial] });
    const before = f.assistant.state().affairs!;
    const history = f.assistant.state(viewer.id).works;
    assert.deepEqual(history?.map(w => w.state), ["completed"]);
    const add = via === "plan" ? plan({ life: [{ ...initial, text }] })
      : tool("set_reminder", { text, in_minutes: 60 });
    f.enqueue(add, req => {
      const feedback = result(req, true);
      assert.equal(feedback.code, "appointment_choice_required");
      assert.deepEqual(feedback.retain, [{ target: before[0]!.id, version: 1 }]);
      assert.deepEqual(f.assistant.state().affairs, before);
      return read(feedback.retain[0].target, old);
    }, req => {
      const { target, version } = result(req);
      return plan({ life: [edit(target, version)] });
    }, commit(), finish());
    const answer = await f.send("不取围巾了，改成取外套");
    assert.equal(f.pending(), 0, answer.text);
    assert.match(answer.text, /取外套.*已更新.*10:00/);
    assert.doesNotMatch(answer.text, /取围巾|未核实|另加|新增/);
    assert.deepEqual(f.assistant.state().affairs!.map(a => [a.id, a.dueAt, a.text, a.version]),
      [[before[0]!.id, stamp(10), text, 2]]);
    assert.deepEqual(f.assistant.state(viewer.id).works, history);
  });
}

for (const via of ["plan", "timer"] as const)
  for (const duplicate of [false, true])
    test(`an existing record read this turn cannot be lost behind an addition · ${via} · same slot ${duplicate}`, async t => {
      const f = fixture(t, []);
      const next = { ...initial, text };
      await f.schedule("十点提醒我取围巾" + (duplicate ? "和取外套" : ""), {
        life: duplicate ? [initial, next] : [initial],
      });
      const before = f.assistant.state().affairs!;
      const target = before[0]!.id;
      const add = via === "plan" ? plan({ life: [next] }) : tool("set_reminder", { text, in_minutes: 60 });
      // Model has tracked down the antecedent of “那条” but used the
      // wrong operation. It must decide, even if the new slot exists.
      let choiceReturned = false;
      f.enqueue(read(target), add, req => {
        const choice = result(req, true);
        assert.equal(choice.code, "appointment_choice_required");
        assert.deepEqual(choice.retain, [{ target, version: 1 }]);
        assert.deepEqual(f.assistant.state().affairs, before);
        choiceReturned = true;
        return duplicate ? finish() : plan({ life: [edit(target, 1)] });
      });
      if (!duplicate) f.enqueue(commit(), finish());
      const reply = await f.send("刚刚那条改成取外套，时间还是十点");
      assert.ok(choiceReturned, reply.text);
      assert.equal(f.pending(), 0, reply.text);
      assert.doesNotMatch(reply.text, /已存在|已记录|没有核对到/);
      if (duplicate) {
        assert.deepEqual(f.assistant.state().affairs, before);
        assert.doesNotMatch(reply.text, /已更新/);
      } else {
        assert.match(reply.text, /取外套.*已更新.*10:00/);
        assert.deepEqual(f.assistant.state().affairs?.map(a => [a.id, a.text, a.version]), [[target, text, 2]]);
      }
    });

test("a repeated target slot cannot hide an explicit request to change a different appointment", async t => {
  const f = fixture(t, []);
  const next = { ...initial, text };
  await f.schedule("十点提醒我取围巾和取外套", { life: [initial, next] });
  const before = f.assistant.state().affairs!;
  let choiceReturned = false;
  f.enqueue(plan({ life: [next] }), req => {
    assert.deepEqual(result(req, true).retain, [{ target: before[0]!.id, version: 1 }]);
    choiceReturned = true;
    return finish();
  });
  const reply = await f.send("十点取围巾改成取外套");
  assert.ok(choiceReturned, reply.text);
  assert.equal(f.pending(), 0, reply.text);
  assert.doesNotMatch(reply.text, /已存在|已记录|已更新/);
  assert.deepEqual(f.assistant.state().affairs, before);
});

test("an unrelated read may be expressly retained without changing, duplicating or consuming it", async t => {
  const f = fixture(t, []);
  await f.schedule("十点提醒我取围巾", { life: [initial] });
  const first = f.assistant.state().affairs![0]!;
  const next = { ...initial, text, at: time(11) };
  f.enqueue(read(first.id), plan({ life: [next] }), req => {
    const { retain } = result(req, true);
    assert.deepEqual(retain, [{ target: first.id, version: 1 }]);
    return plan({ life: [{ ...next, retain, addition: additionFor(req, "reminder", "十一点另外再提醒我取外套") }] });
  }, commit(), finish());
  const reply = await f.send("上次那条别改，十一点另外再提醒我取外套");
  assert.equal(f.pending(), 0, reply.text);
  assert.match(reply.text, /已记录.*11:00.*取外套/);
  const rows = f.assistant.state().affairs!;
  assert.deepEqual(rows[0], first);
  assert.deepEqual(rows.map(a => a.text), [old, text]);
});

test("an additional time for the same body needs a witnessed decision to retain the original", async t => {
  const f = fixture(t, []);
  await f.schedule("十点提醒我取围巾", { life: [initial] });
  const target = f.assistant.state().affairs![0]!.id;
  const add = (retain?: AppointmentRef[]) => plan({ life: [{ ...initial, at: time(11), retain }] });
  let retain: AppointmentRef[] = [];
  f.enqueue(add(), req => {
    retain = result(req, true).retain;
    return add(retain);
  }, req => {
    assert.equal(result(req, true).code, "appointment_choice_required");
    return read(target, old);
  }, req => {
    assert.equal(result(req).body, old);
    return add([{ target, version: 8 }]);
  }, req => {
    assert.equal(result(req, true).code, "appointment_choice_required");
    return plan({ life: [{ ...initial, at: time(11), retain,
      addition: additionFor(req, "reminder", "保留十点取围巾，十一点再提醒我一次取围巾") }] });
  }, commit(), finish());
  const answer = await f.send("保留十点取围巾，十一点再提醒我一次取围巾");
  assert.equal(f.pending(), 0, answer.text);
  const rows = f.assistant.state().affairs!;
  assert.deepEqual(rows.map(a => [a.text, a.dueAt]), [[old, stamp(10)], [old, stamp(11)]]);
  assert.equal(rows[0]!.id, target);
  assert.notEqual(rows[1]!.id, target);
});

test("a shortened title keeps its own citation, an unrelated longer title shares no independent occurrence", async t => {
  const f = fixture(t, []);
  const longer = "买药盒", shorter = "买药";
  await f.assistant.manage({ op: "create", kind: "todo", text: longer });
  f.enqueue(plan({ life: [{ op: "todo", text: shorter }] }), req => {
    assert.equal(result(req, true).code, "appointment_choice_required");
    return finish();
  });
  await f.send(longer + "改成" + shorter);
  assert.equal(f.pending(), 0);
  assert.deepEqual(f.assistant.state().affairs?.map(a => a.text), [longer]);
  const another = "买药盒贴纸";
  const request = "另外记下" + another;
  f.enqueue(req => plan({ life: [{ op: "todo", text: another, addition: additionFor(req, "todo", request) }] }),
    commit(), finish());
  await f.send(request);
  assert.deepEqual(f.assistant.state().affairs?.map(a => a.text), [longer, another]);
});

test("paused appointment survives a restart, an edit, another restart and fires exactly once after resume", async t => {
  const steps = [] as ReturnType<typeof tool>[];
  const f = workspace(t, async () => steps.shift()!);
  const start = f.now;
  const legacy: Affair = { id: "legacy", kind: "reminder", state: "waiting", text: old,
    createdAt: start, dueAt: start + 60_000 };
  f.store.putSetting("affairs", [legacy]);
  f.restart();
  const id = legacy.id;
  await f.assistant.manage({ op: "pause", id });
  await f.assistant.manage({ op: "create", kind: "todo", text: "买面包" });
  const sibling = f.assistant.state().affairs![1]!;
  f.restart();
  steps.push(read(id, old), plan({ life: [edit(id, 2, text, "2026-04-01T08:02", "八点零二分")] }), commit(), finish());
  f.assistant.say("取围巾改成八点零二分取外套，还是先暂停", owner);
  await flush();
  assert.equal(steps.length, 0);
  assert.match(f.assistant.state().items.at(-1)!.text, /取外套.*仍在暂停/);
  f.restart();
  const saved = f.assistant.state().affairs!;
  assert.deepEqual(saved.find(a => a.id === sibling.id), JSON.parse(JSON.stringify(sibling)));
  assert.deepEqual(saved.find(a => a.id === id), { ...legacy, version: 3, text, dueAt: start + 120_000,
    state: "paused", pausedFrom: "waiting" });
  await f.advance(60_000);
  assert.equal(f.notices.length, 0);
  await f.assistant.manage({ op: "resume", id });
  await f.advance(60_000);
  f.restart();
  await f.advance(2_000);
  assert.deepEqual(f.notices.map(n => [n.affairId, n.body]), [[id, text]]);
  const current = f.assistant.state().affairs!.find(a => a.id === id)!;
  assert.deepEqual([current.state, current.version], ["done", 5]);
  assert.deepEqual([f.reads, f.submissions], [[], []]);
});

test("an announced todo keeps its historic notice, a new deadline can rearm it once", async t => {
  const steps = [] as ReturnType<typeof tool>[];
  const f = workspace(t, async () => steps.shift()!);
  await f.assistant.manage({ op: "create", kind: "todo", text: old, dueAt: f.now + 1_000 });
  await f.advance(1_000);
  const { id, reportedAt } = f.assistant.state().affairs![0]!;
  assert.equal(reportedAt, f.now);
  steps.push(read(id, old), plan({ life: [edit(id, 2)] }), commit(), finish());
  f.assistant.say("取围巾改成取外套", owner);
  await flush();
  f.restart();
  await f.advance(2_000);
  assert.equal(f.assistant.state().affairs![0]!.reportedAt, reportedAt);
  assert.deepEqual(f.notices.map(n => n.body), [old]);
  const next = "取大衣";
  steps.push(read(id, text), plan({ life: [edit(id, 3, next, "2026-04-01T08:01", "八点零一分")] }), commit(), finish());
  f.assistant.say("取外套再改成取大衣，八点零一分提醒", owner);
  await flush();
  assert.equal(steps.length, 0);
  assert.equal(f.assistant.state().affairs![0]!.reportedAt, undefined);
  f.restart();
  await f.advance(60_000);
  assert.deepEqual(f.notices.map(n => [n.affairId, n.body]), [[id, old], [id, next]]);
});

test("editing requires a current read and an exact new owner quotation, with no manual command port", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "todo", text: old });
  const before = f.assistant.state().affairs!, target = before[0]!.id;
  const good = edit(target, 1);
  await assert.rejects(f.assistant.manage({ ...good, id: target } as unknown as AffairCommand));
  const attempts = [
    { reason: "unread", op: good, setup: [] },
    { reason: "only search", op: good, setup: [tool("search_execution", { query: old })] },
    { reason: "only old turn", op: good, setup: [] },
    { reason: "title as id", op: edit(old, 1) },
    { reason: "missing version", op: { ...good, version: undefined } },
    { reason: "stale version", op: edit(target, 2) },
    { reason: "missing owner wording", op: edit(target, 1, "买票") },
    { reason: "past instant", op: edit(target, 1, text, time(8)) },
    { reason: "bad text", op: edit(target, 1, "取\u0000外套") },
    { reason: "pending source", op: { ...good, source: "new" } },
    { reason: "oversized", op: edit(target, 1, "甲".repeat(501)) },
  ];
  for (const { reason, op, setup } of attempts) {
    if (reason === "only old turn") {
      f.enqueue(read(target, old), finish());
      await f.send("查一下取围巾");
    }
    f.enqueue(...(setup ?? [read(target, old)]), plan({ life: [op] }), commit(), finish());
    const reply = await f.send("取围巾改成取外套");
    assert.equal(f.pending(), 0, reason);
    assert.doesNotMatch(reply.text, /已更新|read_execution/, reason);
    assert.deepEqual(f.assistant.state().affairs, before, reason);
  }
  f.enqueue(read(target, old), plan({ life: [good] }), commit(), finish());
  const accepted = await f.send("取围巾改成取外套");
  assert.match(accepted.text, /取外套.*已更新/);
  const saved = f.assistant.state().affairs![0]!;
  assert.deepEqual([saved.id, saved.kind, saved.dueAt, saved.version], [target, "todo", undefined, 2]);
  f.enqueue(read(target, text), plan({ life: [edit(target, 2)] }), commit(), finish());
  await f.send("还是取外套");
  assert.deepEqual(f.assistant.state().affairs, [saved]);
});

test("pause then resume fences an old read and a staged edit, and stale version reads return no body", async t => {
  const f = fixture(t, []);
  await f.schedule("十点提醒我取围巾", { life: [initial] });
  const id = f.assistant.state().affairs![0]!.id;
  f.enqueue(read(id, old), plan({ life: [edit(id, 1)] }), async () => {
    await f.assistant.manage({ op: "pause", id });
    await f.assistant.manage({ op: "resume", id });
    return commit();
  }, finish());
  const rejected = await f.send("取围巾改成取外套");
  assert.doesNotMatch(rejected.text, /已更新|已保存/);
  const latest = f.assistant.state().affairs!;
  assert.deepEqual(latest.map(a => [a.version, a.state, a.text]), [[3, "waiting", old]]);
  let denied = "";
  f.enqueue(read(id, undefined, 1), req => {
    const content = req.messages.at(-1)!.content;
    assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && content[0].is_error);
    denied = content[0].content;
    return read(id, old);
  }, plan({ life: [edit(id, 1)] }), commit(), finish());
  await f.send("取围巾改成取外套");
  assert.match(denied, /版本/);
  assert.doesNotMatch(denied, /取围巾/);
  assert.deepEqual(f.assistant.state().affairs, latest);
});

test("preflight rejects collisions, two edits of one object, stale targets and cancel + create", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "reminder", text: old, dueAt: stamp(10) });
  await f.assistant.manage({ op: "create", kind: "reminder", text, dueAt: stamp(11) });
  const before = f.assistant.state().affairs!, id = before[0]!.id;
  const one = edit(id, 1);
  const two = edit(id, 1, text, time(11), "十一点");
  const sibling = { op: "todo", text: "买面包" };
  for (const life of [
    [sibling, two], [one, two], [one, { op: "cancel", target: id, version: 1 }],
    [{ op: "cancel", target: id, version: 1 }, { ...initial, text }], [one, { ...initial, text }],
  ]) {
    f.enqueue(read(id, old), plan({ life }), commit(), finish());
    await f.send("取围巾改成十一点取外套，另记买面包");
    assert.deepEqual(f.assistant.state().affairs, before);
  }
  await f.assistant.manage({ op: "done", id });
  f.enqueue(read(id, old), plan({ life: [edit(id, 2)] }), commit(), finish());
  await f.send("取围巾改成取外套");
  assert.deepEqual(f.assistant.state().affairs!.filter(a => a.id === id).map(a => [a.state, a.text]), [["done", old]]);
});

test("a failed edit leaves no replacement, successful receipt or retry job, and can be submitted again", async t => {
  const f = fixture(t, []);
  await f.schedule("十点提醒我取围巾", { life: [initial] });
  const before = f.assistant.state(viewer.id);
  const target = before.affairs![0]!.id;
  const put = f.store.putSetting.bind(f.store);
  const fault = t.mock.method(f.store, "putSetting", (key: string, value: unknown) => {
    if (key === "affairs") throw new Error("synthetic agenda error");
    put(key, value);
  });
  const submit = () => {
    f.enqueue(read(target, old), plan({ life: [edit(target, 1, text, time(12), "十二点")] }), commit(), finish());
    return f.send("取围巾改成十二点取外套");
  };
  const failed = await submit();
  assert.match(failed.text, /保存失败/);
  assert.doesNotMatch(failed.text, /已更新|synthetic/);
  assert.deepEqual(f.assistant.state(viewer.id).works, before.works);
  assert.deepEqual(f.assistant.state().affairs, before.affairs);
  assert.deepEqual(f.store.getSetting("affairs"), JSON.parse(JSON.stringify(before.affairs)));
  fault.mock.restore();
  const recovered = await submit();
  assert.match(recovered.text, /取外套.*已更新.*12:00/);
  assert.deepEqual(f.assistant.state().affairs?.map(a => [a.id, a.version]), [[target, 2]]);
});

test("the second observed edit supersedes the first receipt without treating it as a concurrent change", async t => {
  const f = fixture(t, []);
  await f.schedule("十点提醒我取围巾", { life: [initial] });
  const id = f.assistant.state().affairs![0]!.id;
  f.enqueue(tool("search_execution", { query: old }), read(id, old), plan({ life: [edit(id, 1)] }), commit(),
    read(id, text, 2), plan({ life: [edit(id, 2, "取帽子", time(16), "下午四点")] }), commit(), finish());
  const result = await f.send("取围巾改为取外套，等下，最终改成下午四点取帽子。");
  assert.equal(f.pending(), 0);
  assert.match(result.text, /取帽子.*已更新.*16:00/);
  assert.doesNotMatch(result.text, /取围巾|取外套|未核实|重新核对/);
  assert.deepEqual(f.assistant.state().affairs?.map(a => [a.id, a.text, a.version]), [[id, "取帽子", 3]]);
});

test("a late manual change retires the model receipt and older reads cannot corroborate it", async t => {
  const f = fixture(t, []);
  await f.schedule("十点提醒我取围巾", { life: [initial] });
  const id = f.assistant.state().affairs![0]!.id;
  f.enqueue(read(id, old), plan({ life: [edit(id, 1)] }), commit(), async req => {
    assert.equal(result(req).records.life[0].version, 2);
    await f.assistant.manage({ op: "pause", id });
    return finish();
  });
  const answer = await f.send("取围巾改成取外套");
  assert.match(answer.text, /重新核对/);
  assert.doesNotMatch(answer.text, /取围巾|已更新|已保存/);
  assert.deepEqual(f.assistant.state().affairs?.map(a => [a.id, a.text, a.version, a.state]), [[id, text, 3, "paused"]]);
});

test("partial batch failure returns only the committed prefix and repairs the second edit without replay", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "todo", text: old });
  await f.assistant.manage({ op: "create", kind: "todo", text: "买面包" });
  const [first, second] = f.assistant.state().affairs!.map(a => a.id) as [string, string];
  const put = f.store.putSetting.bind(f.store);
  let writes = 0;
  t.mock.method(f.store, "putSetting", (key: string, value: unknown) => {
    if (key === "affairs" && ++writes === 2) throw new Error("injected once");
    put(key, value);
  });
  const other = edit(second, 1, "买牛奶");
  f.enqueue(read(second, "买面包"), read(first, old),
    plan({ life: [edit(first, 1), other] }), commit(), req => {
      const { status, completed, pending } = result(req);
      assert.deepEqual([status, completed, pending], ["partial", [first], []]);
      assert.deepEqual(f.assistant.state().affairs!.map(a => a.text).sort(), ["买面包", text]);
      return read(second, "买面包", 1);
    }, plan({ life: [other] }), commit(), finish());
  const reply = await f.send("取围巾改成取外套，买面包改成买牛奶");
  assert.equal(f.pending(), 0, reply.text);
  assert.equal(writes, 3);
  assert.match(reply.text, /取外套.*已更新/);
  assert.match(reply.text, /买牛奶.*已更新/);
  assert.doesNotMatch(reply.text, /未完成|保存失败|取围巾|买面包/);
  assert.deepEqual(f.assistant.state().affairs?.map(a => [a.id, a.text, a.version]),
    [[first, text, 2], [second, "买牛奶", 2]]);
});

test("editing a private appointment cannot share the same occurrence with a draft", async t => {
  const f = fixture(t);
  await f.schedule("十点提醒我取围巾", { life: [initial] });
  const before = f.assistant.state().affairs!;
  const id = before[0]!.id;
  f.enqueue(read(id, old), plan({ life: [edit(id, 1)], work: { ref: f.agent.key, message: text } }),
    commit(), finish());
  await f.send("取围巾改成取外套，给档案说声准备好了");
  assert.deepEqual(f.assistant.state().affairs, before);
  assert.equal(f.draft(), undefined);
  assert.deepEqual(f.sends, []);
});
