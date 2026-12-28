import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { Group } from "../src/assistant/work-book.ts";
import { compareTimeLiteral, timeLiteral } from "../src/assistant/work-time-literal.ts";
import { commit, finish, plan, tool } from "./commitment-fixture.ts";
import { workspace, owner, start } from "./event-fixture.ts";

const cite = (...texts: string[]) => texts.map(authored => ({ authored }));
const two = (n: number) => String(n).padStart(2, "0");
const clock = (h: number, m = 0) => "2026-04-01T" + two(h) + ":" + two(m);
const han = (n: number) => {
  const digits = "零一二三四五六七八九";
  if (n < 10) return digits[n]!;
  return (n < 20 ? "" : digits[Math.floor(n / 10)]!) + "十" + (n % 10 ? digits[n % 10] : "");
};

test("every wall minute agrees in three notations and rejects a changed hour or minute", () => {
  for (let h = 0; h < 24; ++h) for (let m = 0; m < 60; ++m) {
    const ascii = two(h) + ":" + two(m);
    const wide = ascii.replace(/./g, c => String.fromCharCode(c.charCodeAt(0) + 0xfee0));
    for (const text of [ascii, wide, han(h) + "点" + han(m) + "分"]) {
      const basis = cite("明天", text);
      assert.equal(compareTimeLiteral(clock(h, m), basis), "consistent", text);
      assert.equal(compareTimeLiteral(clock((h + 1) % 24, m), basis), "conflict", text);
      assert.equal(compareTimeLiteral(clock(h, (m + 1) % 60), basis), "conflict", text);
    }
  }
});

test("duplicate, nested and reordered quotations preserve every comparable clock constraint", () => {
  for (const words of [["下午五点", "下午五点"], ["下午五点", "五点"],
    ["明天下午五点", "下午五点", "五点"], ["五点，下午五点"], Array(12).fill("五点")]) {
    for (const order of [words, words.toReversed()]) {
      const basis = cite(...order);
      assert.deepEqual(timeLiteral(basis), { kind: "clock", hour: 5, exact: false });
      assert.equal(compareTimeLiteral(clock(16), basis), "conflict");
      assert.equal(compareTimeLiteral(clock(17), basis), "consistent");
    }
  }
  const precise = cite("下午五点", "五点一刻", "１７：１５");
  for (const basis of [precise, precise.toReversed(), cite("１７：１５，五点一刻", "五点")]) {
    assert.deepEqual(timeLiteral(basis), { kind: "clock", hour: 17, minute: 15, exact: true });
    assert.equal(compareTimeLiteral(clock(5, 15), basis), "conflict");
    assert.equal(compareTimeLiteral(clock(17, 16), basis), "conflict");
    assert.equal(compareTimeLiteral(clock(17, 15), basis), "consistent");
  }
  assert.deepEqual(timeLiteral(cite("十二点", "00:20")), { kind: "clock", hour: 0, minute: 20, exact: true });
  for (const basis of [cite("五点", "四点"), cite("17:00", "五点一刻"), cite("五点，再推迟十分钟")])
    assert.equal(timeLiteral(basis).kind, "mixed");
});

test("a duration has a magnitude but no inferred start, sign or authorization", () => {
  for (const text of ["只核对", "不要办", "中午", "明天同一时间"])
    assert.deepEqual(timeLiteral(cite(text)), { kind: "none" });
  for (const text of ["再推迟十分钟", "提前 10 分钟", "十分钟之后", "10 minutes"]) {
    assert.deepEqual(timeLiteral(cite(text)), { kind: "duration", milliseconds: 600_000 });
    assert.equal(compareTimeLiteral(clock(15, 10), cite(text)), "indeterminate");
  }
  for (const [minutes, words] of [
    [120, ["两个钟头", "俩小时", "2 hours", "１２０分鐘", "兩個鐘頭"]],
    [30, ["半个小时", "30分钟", "半小时", "半个钟头"]],
    [90, ["一个半小时", "1.5小时", "一小时三十分钟", "90分钟"]],
  ] as const) {
    for (const basis of [cite(...words), cite(...words).toReversed()]) {
      assert.deepEqual(timeLiteral(basis), { kind: "duration", milliseconds: minutes * 60_000 });
      assert.equal(compareTimeLiteral({ in_minutes: minutes + 1 }, basis), "conflict");
      assert.equal(compareTimeLiteral({ in_minutes: minutes }, basis), "consistent");
    }
  }
  assert.equal(timeLiteral(cite("一个钟头", "30分钟")).kind, "mixed");
  assert.equal(timeLiteral(cite("零分钟")).kind, "mixed");
});

test("measurements do not select a day period, date, zone, alternative or time shift", () => {
  for (const h of [5, 17]) {
    assert.equal(compareTimeLiteral(clock(h), cite("下午五点再去")), "consistent");
    assert.equal(compareTimeLiteral(clock(h, 15), cite("五點一刻")), "consistent");
    assert.equal(compareTimeLiteral(clock(h, 30), cite("五点半")), "consistent");
  }
  assert.equal(compareTimeLiteral(clock(15), cite("明天", "下午五点再去")), "conflict");
  assert.equal(compareTimeLiteral(clock(15), cite("À 17:00")), "conflict");
  assert.equal(compareTimeLiteral(clock(15), cite("4 pm")), "conflict");
  assert.equal(compareTimeLiteral(clock(15), cite("午後四時十分")), "conflict");
  assert.equal(compareTimeLiteral(clock(3), cite("１５：００")), "conflict");
  assert.equal(compareTimeLiteral(clock(19, 23), cite("晚上七点二十三分")), "consistent");
  for (const basis of [cite("明天同一时间"), cite("午休结束"), cite("24:15"), cite("14:60"),
    cite("UTC 17:00"), cite("17:00+05:30"), cite("17:00Z"), cite("15:10:30"), cite("17:00 或 18:00"),
    cite("17:00 PST"), cite("Europe/Paris 17:00"), cite("三～五点"), cite("一点五小时"),
    cite("下午五点再去", "再推迟十分钟"), cite("五点前十分钟"), cite("一小时后")]) {
    assert.equal(compareTimeLiteral(clock(15), basis), "indeterminate", JSON.stringify(basis));
  }
});

test("duration units compare as milliseconds, without inventing a new start or a clock", () => {
  for (const [text, minutes] of [["半分钟", 0.5], ["1.5 hours", 90], ["十秒后", 1 / 6], ["半小時", 30],
    ["一个小时后", 60], ["两小时", 120], ["３０分鐘", 30], ["in 20 minutes", 20],
    ["一个半小时后，按这个设好。", 90], ["兩個半小時", 150], ["一小时半", 90], ["三刻钟", 45],
    ["1 hour 30 minutes", 90], ["一小时三十分钟", 90], ["1小时12分30秒", 72.5]] as const) {
    assert.equal(compareTimeLiteral({ in_minutes: minutes }, cite(text)), "consistent", text);
    assert.equal(compareTimeLiteral({ in_minutes: minutes + 1 }, cite(text)), "conflict", text);
  }
  assert.equal(compareTimeLiteral({ in_minutes: 30 }, cite("一个半小时")), "conflict");
  assert.equal(compareTimeLiteral({ in_minutes: 30 }, cite("一小时", "三十分钟")), "indeterminate");
  assert.equal(compareTimeLiteral({ in_minutes: 30 }, cite("一小时减三十分钟")), "indeterminate");
  assert.equal(compareTimeLiteral({ in_minutes: 30 }, cite("一小时或两小时")), "indeterminate");
  assert.equal(compareTimeLiteral({ in_minutes: 30 }, cite("1/2 hour")), "indeterminate");
  assert.equal(compareTimeLiteral({ in_minutes: 90 }, cite("1,5 hours")), "indeterminate");
  assert.equal(compareTimeLiteral({ in_minutes: 30 }, cite("上午十点")), "indeterminate");
});

const text = "拿好取件单";
const work = { purpose: "life", text };
const update = (part: unknown) => tool("update_work", { parts: [part] });
const appointment = (source: unknown, at: string, basis?: unknown, resume?: string) =>
  plan({ life: [{ op: "reminder", text, source, at, basis, resume }] });
function result(req: LlmRequest, failed = false) {
  const content = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
  assert.equal(!!content[0].is_error, failed, content[0].content);
  const reply = JSON.parse(content[0].content);
  if (failed) assert.equal(reply.code, "work_schedule_required");
  return reply;
}

type Step = LlmResult | ((req: LlmRequest) => LlmResult);
async function staged(t: TestContext) {
  const steps: Step[] = [];
  const errors: unknown[] = [];
  const f = workspace(t, async req => {
    try {
      const step = steps.shift();
      assert.ok(step);
      return typeof step === "function" ? step(req) : step;
    } catch (error) {
      errors.push(error);
      throw error;
    }
  });
  const say = async (input: string, ...actions: Step[]) => {
    steps.push(...actions);
    f.assistant.say(input, owner);
    await flush();
    if (errors.length) throw errors[0];
    assert.equal(steps.length, 0);
    assert.deepEqual([f.reads, f.submissions], [[], []]);
  };
  await say("先记下" + text, update({ ...work, source: "new", conditions: [] }), finish());
  const group = () => f.store.listAssistantWork<Group>()[0]!;
  const job = () => group().jobs[0]!;
  return { f, say, group, job, source: job().source };
}

for (const [phrase, hour, minute] of [
  ["中午", 12, 0], ["at noon", 12, 0], ["à midi", 12, 0], ["正午に", 12, 0], ["عند الظهر", 12, 0],
  ["下午四点之后再过十分钟", 16, 10], ["下午四点再推迟一刻钟", 16, 15],
] as const) {
  test("the same turn can bind an interpreted answer through a fresh work version · " + phrase, async t => {
    const { f, say, source, job } = await staged(t);
    const at = clock(hour, minute), basis = cite(phrase);
    await say(phrase, appointment(source, at, basis), req => {
      assert.match(result(req, true).instruction, /update_work/);
      assert.deepEqual(job().source, source);
      assert.deepEqual(f.assistant.state().affairs, []);
      return update({ ...work, source, conditions: [phrase], schedule: { at, basis } });
    }, req => {
      const next = result(req).pending[0].parts[0];
      assert.deepEqual(next.source, { id: source.id, version: source.version + 1 });
      assert.equal(next.schedule.basis[0].authored, phrase);
      return appointment(next.source, at);
    }, commit(), finish());
    f.restart();
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [Date.parse(at + "+08:00")]);
    assert.equal(f.assistant.state().items.filter(i => i.role === "user").length, 2);
    assert.equal(job().receipts?.length, 1);
  });
}

test("a single-step supplement without a measurement cannot start a countdown or schedule a reminder", async t => {
  const { f, say, job, source } = await staged(t);
  const before = job();
  await say("只核对，不要办。", appointment(source, clock(15), cite("不要办")), req => {
    result(req, true);
    return tool("set_reminder", { text, source, in_minutes: 60, basis: cite("只核对") });
  }, req => {
    result(req, true);
    return finish();
  });
  f.restart();
  assert.deepEqual(job(), before);
  assert.deepEqual(f.assistant.state().affairs, []);
});

test("an absolute clock quoted for a timer is checked at the actual due minute even across midnight", async t => {
  const { f, say, source, job } = await staged(t);
  const timer = (word: string, minutes: number) =>
    tool("set_reminder", { text, source, in_minutes: minutes, basis: cite(word) });
  await say("09:01", timer("09:01", 60), req => {
    assert.match(result(req, true).instruction, /不符/);
    return finish();
  });
  await say("半个小时", timer("半个小时", 60), req => {
    result(req, true);
    return finish();
  });
  assert.equal(job().schedule, undefined);
  await f.advance(12_345);
  await say("00:15", timer("00:15", 975), finish());
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [f.now + 975 * 60_000]);
  assert.equal(job().receipts?.length, 1);
});

test("a contradictory clock is rejected before binding and can be corrected from the selected condition", async t => {
  const { f, say, job, source } = await staged(t);
  const authored = "下午五点再去";
  await say(authored, update({ ...work, source, conditions: [authored] }), finish());
  f.restart();
  const original = job(), { item } = original.conditions[0]!;
  const basis = [{ item, authored }];
  const bind = (hour: number) => update({ ...work, source: original.source, conditions: [],
    schedule: { at: clock(hour), basis } });
  await say("按刚才的办。", bind(15), req => {
    const feedback = result(req, true);
    assert.deepEqual(feedback.active, basis);
    assert.deepEqual(job(), original);
    return bind(17);
  }, req => appointment(result(req).pending[0].parts[0].source, clock(17), undefined, "按刚才的办。"), commit(), finish());
  f.restart();
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [start + 9 * 3_600_000]);
});

test("an old mismatched binding remains review-only after restart, including idempotent slot matches", async t => {
  const { f, say, job, group, source } = await staged(t);
  const word = "下午四点";
  await say(word, update({ ...work, source, conditions: [word] }), finish());
  const legacy = group(), row = legacy.jobs[0]!;
  const basis = [{ item: row.conditions[0]!.item, authored: word }];
  const dueAt = start + 7 * 3_600_000;
  row.schedule = { at: clock(15), basis, dueAt };
  f.store.writeAssistantWork([{ id: legacy.id, previous: legacy.revision, value: legacy }]);
  await f.assistant.manage({ op: "create", kind: "reminder", text, dueAt });
  f.restart();
  const before = f.assistant.state().affairs;
  await say("只核对。", appointment(row.source, clock(15)), req => {
    const feedback = result(req, true);
    assert.equal(feedback.schedule, "review");
    assert.deepEqual(feedback.active, basis);
    return finish();
  });
  assert.deepEqual(job(), row);
  assert.deepEqual(f.assistant.state().affairs, before);
});
