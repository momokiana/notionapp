import test from "node:test";
import assert from "node:assert/strict";
import {
  agenda, changeTime, followDeadline, followSchedule, localTime, quickTimes, reportPlan,
} from "../src/lib/agenda.ts";

const now = new Date(2026, 0, 5, 9).getTime();
const hour = 3600000;
const atFive = now + 8 * hour;
const atSix = now + 9 * hour;
const base = { id: "f", text: "查一下存档", kind: "follow", state: "waiting", createdAt: now };

test("completion follow-up is distinct from a progress reply and survives a later deadline", () => {
  const completion = { ...base, onCompletion: true };
  assert.equal(reportPlan(completion, undefined, now), "核实完成后通知");
  assert.equal(followSchedule({ ...completion, latest: "正在检查", replyReceivedAt: now }, now), "核实完成后通知");
  assert.equal(followSchedule({ ...completion, dueAt: atFive }, now), "17:00 汇报进展 · 核实完成后通知");
  assert.equal(followSchedule({ ...completion, state: "cancelled" }, now), "原约定 核实完成后通知");
  assert.throws(() => changeTime(completion, base, localTime(atFive), now), /变化/);
});

test("both cards and the agenda distinguish no answer from no result after a progress reply", () => {
  const at = localTime(atFive);
  const answer = followDeadline(at, "silent", now);
  const result = followDeadline(at, "pending", now);
  assert.deepEqual(answer, { dueAt: atFive, onlyIfPending: true, onlyIfNoReply: true });
  assert.deepEqual(result, { dueAt: atFive, onlyIfPending: true, onlyIfNoReply: false });
  assert.equal(reportPlan(answer, atFive, now), "17:00 没回信才提醒");
  assert.equal(reportPlan(result, atFive, now), "17:00 没结果才提醒");
  assert.deepEqual(followDeadline("", "silent", now), {});
  assert.throws(() => followDeadline("昨天", "silent", now), /未来时间/);
  for (const [deadline, label, group] of [[answer, /不再提醒/, "跟进中"], [result, /没结果/, "今天"]]) {
    const progress = { ...base, ...deadline, latest: "还在查", replyReceivedAt: atFive - 1 };
    assert.match(followSchedule(progress, now), label);
    assert.equal(agenda([progress], now)[0].title, group);
  }
  assert.equal(followSchedule({ ...base, ...result, state: "replied" }, now), "原约定 17:00 没结果才提醒");
  const late = { ...base, ...answer, latest: "还在查", replyReceivedAt: atFive + 1, reportedAt: atFive };
  assert.equal(followSchedule(late, now), "原约定 17:00");
  assert.equal(followSchedule({ ...base, ...answer, kind: "reminder" }, now), undefined);
});

test("reschedule updates one reminder without changing its condition, sending again or overwriting takeover", () => {
  const target = { ...base, ...followDeadline(localTime(atFive), "silent", now) };
  assert.deepEqual(changeTime(target, { ...target }, localTime(atSix), now),
    { op: "reschedule", id: "f", dueAt: atSix });
  const changes = [{ state: "paused", takeover: true }, { dueAt: now + hour }, { id: "other" }, { state: "cancelled" },
    { text: "已经改过" }, { reportedAt: atFive }, { onlyIfNoReply: false }];
  for (const change of changes)
    assert.throws(() => changeTime(target, { ...target, ...change }, localTime(atSix), now), /变化/);
  assert.throws(() => changeTime(target, undefined, localTime(atSix), now), /变化/);
  assert.throws(() => changeTime(target, target, localTime(now), now), /未来/);
  assert.equal(quickTimes(now + 1234)[0].key, "2026-01-05 09:16");
  assert.ok(!quickTimes(now + 11 * hour).some(q => q.title === "今晚八点"));
});
