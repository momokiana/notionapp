import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { Permissions } from "../src/assistant/permissions.ts";
import { ChoiceRequired } from "../src/assistant/tool-choice.ts";
import { WorkContext, type WorkSession } from "../src/assistant/work-context.ts";
import { ownerQuestion } from "../src/assistant/work-question.ts";
import type { SourceRef } from "../src/assistant/personal-proposal.ts";
import { commit, finish, fixture, plan, stamp, start, time, tool, viewer } from "./commitment-fixture.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";

const clock = "取修好的钟", other = "下楼拿冰袋", extra = "带上取件单";
const three = "下午三点", four = "下午四点", five = "下午五点";
const entry = (text: string, source: unknown, conditions: string[]) => ({ purpose: "life", text, source, conditions });
const part = (source: unknown, conditions: string[] = []) => entry(clock, source, conditions);
const cited = (hour: number, authored: string, item?: string) => ({ at: time(hour), basis: [{ authored, item }] });
type Reference = { item: string; authored: string };
const retire = ({ item, authored }: Reference, basis: string) => ({ item, authored, basis });
function find(turn: WorkSession, title = clock) {
  const rows = turn.search().flatMap(g => g.parts).filter(p => p.text === title);
  assert.equal(rows.length, 1);
  return rows[0]!;
}
function reject(fn: () => unknown, code = "work_schedule_required") {
  assert.throws(fn, (e: unknown) => {
    assert.ok(e instanceof ChoiceRequired, String(e));
    assert.equal(e.feedback.code, code);
    return true;
  });
}
function reserve(turn: WorkSession, source?: SourceRef, hour?: number, resume?: string) {
  const selection = turn.select();
  const save = selection.claim("life", clock, undefined, source, hour === undefined ? { kind: "todo" } :
    { kind: "reminder", dueAt: stamp(hour), resume });
  return { ...selection, save };
}
function setup(t: TestContext, bound = true) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let tick = start;
  const now = () => tick;
  const permissions = new Permissions(store, () => [], now);
  const ports = { store, now, permissions, items: () => [], current: () => true, mark() {} };
  let context = new WorkContext(ports);
  const open = (text = "就按我确定的最新时间办。") => {
    const origin: AssistantItem = { role: "user", id: "r" + ++tick, ts: tick, text };
    return context.open("admin", origin, text, permissions.snapshot("read"));
  };
  const restart = () => { tick += 5_400_000; context = new WorkContext(ports); };
  open(clock + "定" + three + "，" + extra + "。另记" + other + "，明早再说。").amend({
    parts: [{ ...part("new", [three, extra]), ...(bound && { schedule: cited(15, three) }) },
      entry(other, "new", ["明早再说"])],
  });
  restart();
  const original = find(open()), untouched = find(open(), other);
  const basis = "原先三点不要了";
  const turn = open(clock + basis + "，改为" + four + "。");
  turn.amend({ parts: [{ ...part(original.source, [four]), retireConditions: [retire(original.conditions[0]!, basis)],
    ...(bound && { schedule: cited(16, four) }) }] });
  restart();
  return { open, restart, original, untouched, current: find(open()) };
}

for (const bound of [true, false]) {
  test("only an explicitly selected version and an interpreted active condition can authorize a changed time · " + bound, t => {
    const { open, original, current, untouched, restart } = setup(t, bound);
    assert.equal(current.source.version, original.source.version + 1);
    assert.deepEqual(current.conditions.map(c => c.authored), [extra, four]);
    const active = current.conditions[1]!;
    assert.deepEqual(current.schedule, bound ? cited(16, four, active.item) : "review");
    const turn = open();
    assert.throws(reserve(turn, original.source, 15).begin);
    for (const source of [undefined, current.source]) {
      reject(reserve(turn, source, 15).begin);
      reject(reserve(turn, source).begin);
    }
    reject(reserve(turn, undefined, 16).check);
    const edit = (schedule: unknown) => turn.amend({ parts: [{ ...part(current.source), schedule }] });
    const legacy = original.conditions[0]!;
    for (const stale of [cited(15, three, legacy.item), cited(15, four, legacy.item), cited(16, four),
      cited(15, "明早再说", untouched.conditions[0]!.item), { at: time(16), basis: [] }, { at: "", basis: [active] },
      { at: time(16), basis: [null] }, { at: "2026-02-31T16:00", basis: [{ item: active.item, authored: four }] },
      { ...cited(16, four, active.item), extra: true }]) reject(() => edit(stale));
    assert.deepEqual(find(turn), current);
    if (bound) {
      reject(() => edit(cited(15, four, active.item)));
      reject(() => edit(cited(16, extra, current.conditions[0]!.item)));
    } else {
      reject(reserve(turn, current.source, 16).check);
      edit(cited(16, four, active.item));
    }
    restart();
    const now = open();
    assert.deepEqual(find(now, other), untouched);
    const latest = find(now);
    assert.deepEqual(latest.schedule, cited(16, four, active.item));
    assert.ok(!JSON.stringify(now.search()).includes(three));
    reject(reserve(now, latest.source, 15).check);
    const allowed = reserve(now, latest.source, 16, "就按我确定的最新时间办。");
    allowed.check();
    allowed.begin();
    allowed.save("receipt");
    allowed.finish(true, ["receipt"]);
    assert.deepEqual(open().search({ query: clock }), []);
  });
}

for (const variant of ["retired", "basis", "partial", "schedule"]) {
  test("a rejected five o'clock proposal prevents execution at four until the exact proposal is corrected · " + variant, t => {
    const { open, restart, current, original, untouched } = setup(t);
    const proposal = open(clock + "挪到" + five + "，四点作废。");
    const target = variant === "retired" ? original.conditions[0]! : current.conditions[1]!;
    const change = { ...retire(target, variant === "basis" ? "非本人原话" : "四点作废"),
      ...(variant === "partial" && { remove: "不存在" }) };
    reject(() => proposal.amend({ parts: [{ ...part(current.source, [five]), retireConditions: [change],
      schedule: variant === "schedule" ? cited(15, three, original.conditions[0]!.item) : cited(17, five) }] }),
    variant === "schedule" ? "work_schedule_required" : "work_condition_revision_required");
    assert.deepEqual(find(proposal), current);
    restart();
    const check = open("先只检查，别执行。");
    reject(reserve(check, current.source, 16).begin, "work_source_required");
    assert.deepEqual(find(check, other), untouched);
    const held = check.search({ query: five }).flatMap(g => g.shared ?? []);
    assert.equal(held.length, 1);
    assert.equal(held[0]!.boundTo, current.source.id);
    assert.deepEqual(held[0]!.conditions, [five]);
    const restore = open("四点不要了，按刚才的来。");
    restore.amend({ parts: [{ ...part(current.source), retireConditions: [retire(current.conditions[1]!, "四点不要了")],
      schedule: cited(17, five, held[0]!.item) }] });
    restart();
    const next = open();
    const changed = find(next);
    assert.deepEqual(changed.conditions.map(c => c.authored), [extra, five]);
    assert.ok(!next.search().some(g => g.shared));
    reject(reserve(next, changed.source, 16).check);
    reserve(next, changed.source, 17, "就按我确定的最新时间办。").check();
  });
}

for (const join of ["", " ", "，", "\n"]) {
  test("a resume and an adjacent job cover their own words · " + JSON.stringify(join), t => {
    const { open, current, untouched } = setup(t);
    const check = (request: string, resume: string) => {
      const turn = open([other, clock, request].join(join));
      const selection = reserve(turn, current.source, 16, resume);
      selection.claim("life", other, undefined, untouched.source, { kind: "todo" });
      return selection.check;
    };
    check("按说好的时间办", "按说好的时间办")();
    reject(check("不要办", "要办"), "work_resume_required");
    reject(check("要办" + join + "等等先放下", "要办"), "work_resume_required");
    reject(check("要办" + join + "要办", "要办"), "work_resume_required");
  });
}

test("a time basis cannot cover a qualifier omitted from its own resume", t => {
  const { open, untouched } = setup(t);
  const selection = open("下午四点不要办").select();
  selection.claim("life", other, undefined, untouched.source, { kind: "reminder", at: time(16), dueAt: stamp(16),
    resume: "要办", basis: [{ authored: four }, { authored: "不" }] });
  reject(selection.check, "work_resume_required");
});

test("an unrelated withdrawal preserves the time, a withdrawal of the time allows only an explicit untimed todo", t => {
  const { open, current, restart } = setup(t);
  const turn = open("取件单不必带了。");
  turn.amend({ parts: [{ ...part(current.source), retireConditions: [retire(current.conditions[0]!, "取件单不必带了")] }] });
  restart();
  const correction = open("取消四点，只记待办。");
  const row = find(correction);
  assert.deepEqual(row.schedule, current.schedule);
  reject(reserve(correction, row.source, 16).check, "work_resume_required");
  const earlier = reserve(open(), row.source, 16, "就按我确定的最新时间办。");
  earlier.check();
  correction.amend({ parts: [{ ...part(row.source), retireConditions: [retire(row.conditions[0]!, "取消四点")],
    schedule: { at: null, basis: [] } }] });
  assert.throws(earlier.begin);
  restart();
  const moved = open();
  const after = find(moved);
  assert.deepEqual(after.conditions, []);
  reject(reserve(moved, after.source, 16).begin);
  reserve(moved, after.source).check();
});

test("a new date completes a clock-only condition while a stale adjacent operation cannot consume a sibling", t => {
  const { open, restart, current, untouched } = setup(t, false);
  const correction = open("改到明天，时间照旧。");
  const at = "2026-01-06T16:00", priorTime = current.conditions[1]!;
  correction.amend({ parts: [{ ...part(current.source, ["明天"]), retireConditions: [],
    schedule: { at, basis: [{ item: priorTime.item, authored: four }, { authored: "明天" }] } }] });
  restart();
  const session = open("两件一起办，另一件下午两点。");
  const fresh = find(session);
  assert.deepEqual(fresh.schedule, { at, basis: [{ item: priorTime.item, authored: four },
    { item: fresh.conditions.at(-1)!.item, authored: "明天" }] });
  const batch = session.select();
  batch.claim("life", other, undefined, untouched.source, { kind: "reminder", at: time(14), dueAt: stamp(14),
    basis: [{ authored: "下午两点" }] });
  batch.claim("life", clock, undefined, fresh.source, { kind: "reminder", dueAt: stamp(16) });
  reject(batch.begin);
  restart();
  const now = open();
  assert.deepEqual(find(now, other), untouched);
  assert.deepEqual(find(now), fresh);
  const future = now.select();
  future.claim("life", clock, undefined, fresh.source, { kind: "reminder", resume: "就按我确定的最新时间办。", dueAt: Date.parse(at + "+08:00") });
  future.check();
});

function result(req: LlmRequest, failed = false) {
  const content = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
  assert.equal(!!content[0].is_error, failed, content[0].content);
  return JSON.parse(content[0].content);
}

test("an unassigned change and a later delay must both be resolved before using the new time", t => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let tick = start;
  const now = () => tick;
  const permissions = new Permissions(store, () => [], now);
  const ports = { store, now, permissions, items: () => [], current: () => true, mark() {} };
  let context = new WorkContext(ports);
  const open = (text = "看看") => {
    const origin: AssistantItem = { role: "user", id: "j" + ++tick, ts: tick, text };
    return context.open("admin", origin, text, permissions.snapshot("read"));
  };
  const scarf = "去外婆家取围巾", key = "去取钥匙", first = "晚上七点二十三分";
  const late = "下午五点再去", date = "明天", delay = "再推迟十分钟";
  open(scarf + "，" + first + "。当天往返，日期晚点说。还有" + key + "。").amend({
    parts: [entry(scarf, "new", [first, "当天往返"]), entry(key, "new", [])],
  });
  const correction = open("围巾改到下午三点，不要再等到晚上。");
  const initial = find(correction, scarf);
  correction.amend({ parts: [{ ...entry(scarf, initial.source, [three]),
    retireConditions: [retire(initial.conditions[0]!, "不要再等到晚上")] }] });
  const raw = "她改时间了，" + late + "。日期仍没定。";
  const ask = open(raw);
  const selection = { need: "selection", continuation: ask.visible[0]!.id, focus: late, options: [scarf, key] };
  ask.ask(selection, ownerQuestion(selection, raw, { agents: () => [], links: () => [] }, permissions.snapshot("read")));
  context = new WorkContext(ports);
  const dates = open("围巾就是明天，钥匙明天中午十二点零五。");
  const disputed = find(dates, scarf);
  const pending = disputed.unresolved![0]!;
  assert.equal(pending.unassigned, true);
  reject(() => dates.amend({ parts: [{ ...entry(scarf, disputed.source, []),
    schedule: cited(17, late, pending.item) }] }));
  dates.amend({ parts: [{ ...entry(scarf, disputed.source, [date]), retireConditions: [] },
    entry(key, find(dates, key).source, ["明天中午十二点零五"])] });
  const shifted = open("外婆那个再推迟十分钟，原来的别再响。");
  const prior = find(shifted, scarf);
  shifted.amend({ parts: [{ ...entry(scarf, prior.source, [delay]),
    retireConditions: [retire(prior.conditions.find(c => c.authored === three)!, "原来的别再响")] }] });
  context = new WorkContext(ports);
  const decision = open("五点说的是围巾。");
  const latest = find(decision, scarf);
  const check = (source: SourceRef, at: string) => {
    const action = decision.select();
    action.claim("life", scarf, undefined, source, { kind: "reminder", resume: "五点说的是围巾。", dueAt: Date.parse(at + "+08:00") });
    return action.check;
  };
  const obsolete = "2026-01-06T15:10", requested = "2026-01-06T17:10";
  reject(check(latest.source, obsolete), "work_assignment_required");
  const basis = latest.conditions.filter(c => c.authored === date || c.authored === delay)
    .map(({ item, authored }) => ({ item, authored }));
  assert.equal(basis.length, 2);
  basis.push({ item: pending.item, authored: late });
  decision.amend({ parts: [{ ...entry(scarf, latest.source, []), retireConditions: [],
    resolves: { item: pending.item, basis: "五点说的是围巾" }, schedule: { at: requested, basis } }] });
  const done = find(decision, scarf);
  assert.deepEqual(done.schedule, { at: requested, basis });
  assert.deepEqual(done.conditions.map(n => n.authored), ["当天往返", date, delay, late]);
  reject(check(done.source, obsolete));
  check(done.source, requested)();
  assert.equal(find(decision, key).unresolved?.[0]!.item, pending.item);
});

for (const via of ["plan", "timer"]) {
  test("the owner tool loop rejects an unbound time and a late obsolete condition · " + via, async t => {
    const f = fixture(t, []);
    const update = (record: unknown) => tool("update_work", { parts: [record] });
    const route = (hour: number, source?: SourceRef, resume?: string) => via === "plan"
      ? plan({ life: [{ op: "reminder", text: clock, at: time(hour), source, resume }] })
      : tool("set_reminder", { text: clock, in_minutes: (hour - 9) * 60, source, resume });
    const errors: string[] = [];
    const recordError = (req: LlmRequest) => {
      const response = result(req, true);
      errors.push(response.code);
      assert.deepEqual(f.assistant.state().affairs, []);
      return response;
    };
    type Active = WorkSession["visible"][number]["parts"][number];
    const read = (req: LlmRequest): Active => {
      const rows = result(req).pending.flatMap((g: WorkSession["visible"][number]) => g.parts);
      assert.equal(rows.length, 1);
      return rows[0];
    };
    let first!: Active, latest!: Active;
    f.enqueue(update(part("new", [three])), req => { first = read(req); return finish(); });
    await f.send(clock + "定" + three + "，先别正式设闹铃。");
    f.enqueue(update({ ...part(first.source, [four]),
      retireConditions: [retire(first.conditions[0]!, "原先三点不要了")] }),
    req => { latest = read(req); return finish(); });
    await f.send(clock + "原先三点不要了，改为" + four + "。");
    assert.equal(latest.schedule, "review");
    f.enqueue(route(15), req => {
      assert.equal(recordError(req).source.id, latest.source.id);
      return route(15, latest.source);
    }, req => {
      const response = recordError(req);
      assert.deepEqual(response.active, [{ item: latest.conditions[0]!.item, authored: four }]);
      return update({ ...part(response.source), schedule: { at: time(16), basis: response.active } });
    }, req => {
      latest = read(req);
      return route(15, latest.source);
    }, req => { recordError(req); return finish(); });
    await f.send("就按我确定的最新时间办。");
    assert.deepEqual(errors, Array(3).fill("work_schedule_required"));
    assert.deepEqual(latest.schedule, cited(16, four, latest.conditions[0]!.item));
    f.enqueue(update({ ...part(latest.source, [five]), retireConditions: [retire(first.conditions[0]!, "四点作废")] }),
      req => { assert.equal(recordError(req).parts[0].mismatch, true); return finish(); });
    await f.send(clock + "挪到" + five + "，四点作废。");
    f.enqueue(route(16, latest.source), req => { recordError(req); return finish(); });
    await f.send("先只检查，别执行。");
    assert.deepEqual(errors.slice(3), ["work_condition_revision_required", "work_source_required"]);
    assert.deepEqual(f.assistant.state().affairs, []);
    f.enqueue(tool("search_work", { query: five }), req => {
      const content = req.messages.at(-1)?.content;
      assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && !content[0].is_error);
      const found: WorkSession["visible"] = JSON.parse(content[0].content.split("\n")[0]!);
      const held = found.flatMap(g => g.shared ?? []);
      assert.equal(held.length, 1);
      const current = found.flatMap(g => g.parts)[0]!;
      return update({ ...part(current.source), retireConditions: [retire(current.conditions[0]!, "四点已经取消")],
        schedule: cited(17, five, held[0]!.item) });
    }, req => route(17, read(req).source, "按最后的时间办。"), ...(via === "plan" ? [commit()] : []), finish());
    await f.send("四点已经取消，按最后的时间办。");
    assert.equal(f.pending(), 0);
    assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]), [[clock, stamp(17)]]);
    assert.equal(f.assistant.state(viewer.id).works!.filter(j => j.state === "completed").length, 1);
    assert.deepEqual([f.sends, f.reads], [[], []]);
  });
}
