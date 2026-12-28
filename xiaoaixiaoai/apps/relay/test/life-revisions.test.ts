import test from "node:test";
import assert from "node:assert/strict";
import { scheduleTime } from "../src/assistant/personal-schedule.ts";
import { setTimeZone } from "../src/assistant/timezone.ts";
import { commit, finish, fixture, plan, stamp, start, time, tool } from "./commitment-fixture.ts";

test("explicit wall clocks reject impossible, stale, repeated and missing local instants", () => {
  assert.equal(scheduleTime(time(16), start), stamp(16));
  for (const invalid of ["2026-02-29T13:00", "2026-01-05T09:00", "2026-01-06T24:00", "明天两点"])
    assert.throws(() => scheduleTime(invalid, start));
  setTimeZone("America/New_York");
  try {
    assert.throws(() => scheduleTime("2026-03-08T02:30", start));
    assert.throws(() => scheduleTime("2026-11-01T01:30", start));
    assert.equal(scheduleTime("2026-11-01T02:30", start), Date.parse("2026-11-01T02:30:00-05:00"));
  } finally {
    setTimeZone("Asia/Shanghai");
  }
});

test("the same structured plan handles multiple independent errands and a change of mind", async t => {
  const f = fixture(t, []);
  const text = "把旧画框取回来";
  const todo = "复核第 11 页";
  const initial = { life: [{ op: "reminder", text, at: time(17) }, { op: "todo", text: todo }] };
  await f.schedule("清单里添个" + todo + "。傍晚五点敲我一下，" + text, initial);
  const entries = () => f.assistant.state().affairs!;
  assert.deepEqual(entries().map(a => [a.kind, a.text, a.dueAt]), [["reminder", text, stamp(17)], ["todo", todo, undefined]]);
  await f.schedule("重复请求 " + text + todo, initial);
  assert.equal(entries().length, 2);
  const target = entries()[0]!.id;
  const other = entries()[1]!.id;
  f.enqueue(tool("read_execution", { target, version: 1 }),
    plan({ life: [{ op: "reschedule", target, version: 1, at: time(19), basis: [{ authored: "两个钟头" }] }] }), commit(), finish());
  await f.send("那个框的事，往后挪两个钟头");
  assert.equal(entries().find(a => a.id === target)?.dueAt, stamp(19));
  f.enqueue(tool("read_execution", { target, version: 2 }), tool("read_execution", { target: other, version: 1 }),
    plan({ life: [{ op: "cancel", target, version: 2 }, { op: "done", target: other, version: 1 }] }), commit(), finish());
  await f.send("取框那项划掉，另一件已收工");
  assert.equal(entries().find(a => a.id === target)?.state, "cancelled");
  assert.equal(entries().find(a => a.text === todo)?.state, "done");
  assert.deepEqual(f.reads, []);
});

test("invalid replacements, stale targets and malformed dates never commit an earlier staged operation", async t => {
  const f = fixture(t);
  const text = "寄还样衣";
  const original = { life: [{ op: "reminder", text, at: time(12) }] };
  f.enqueue(plan(original), plan({ life: [{ op: "reminder", text, at: "2026-02-31T12:00" }] }), finish());
  await f.send(text);
  assert.equal(f.assistant.state().affairs?.length, 0);
  await f.schedule(text, original);
  const target = f.assistant.state().affairs![0]!.id;
  f.enqueue(tool("read_execution", { target, version: 1 }),
    plan({ life: [{ op: "reschedule", target, version: 1, at: time(14), basis: [{ authored: "两点" }] }] }), async () => {
    await f.assistant.manage({ op: "cancel", id: target });
    return commit();
  }, finish());
  await f.send("改到两点");
  assert.equal(f.assistant.state().affairs![0]!.state, "cancelled");
});

test("owner quiet and briefing operations use validated settings only", async t => {
  const f = fixture(t);
  await f.schedule("我想睡会儿，午饭前先留着。以后每天早上八点半再说进度。", { quietUntil: time(12), briefing: "08:30" });
  assert.equal(f.assistant.workQuiet(), true);
  assert.equal(f.assistant.state().briefing?.time, "08:30");
  await f.schedule("现在恢复，简报不必了。", { quietUntil: null, briefing: null });
  assert.equal(f.assistant.workQuiet(), false);
  assert.equal(f.assistant.state().briefing, undefined);
});
