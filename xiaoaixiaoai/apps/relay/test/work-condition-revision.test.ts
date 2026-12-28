import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { Permissions } from "../src/assistant/permissions.ts";
import { WorkContext, type WorkSession } from "../src/assistant/work-context.ts";
import { ChoiceRequired } from "../src/assistant/tool-choice.ts";
import { WorkChoiceRequired } from "../src/assistant/work-sources.ts";
import { commit, finish, fixture, plan, stamp, time, tool, viewer } from "./commitment-fixture.ts";
import { atOwnerPosition } from "./work-choice-fixture.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";

const left = "取画夹", right = "给兰花浇水", middle = "寄出搪瓷杯", final = "冲洗砚台";
const initial = "晚上七点二十三分", second = "下午三点", third = "下午五点", other = "明早六点";
const constraint = "带门卡";
const life = (text: string, source: unknown, conditions: string[], retireConditions?: unknown) =>
  ({ purpose: "life", text, source, conditions, retireConditions });
const retire = (old: { item: string; authored: string }, basis: string, remove?: string) =>
  ({ item: old.item, authored: old.authored, basis, remove });
const render = () => ({ text: "先记着。" });
function find(turn: WorkSession, title: string) {
  const rows = turn.search().flatMap(g => g.parts).filter(p => p.text === title);
  assert.equal(rows.length, 1);
  return rows[0]!;
}
function pending(t: TestContext, values: string[] = [initial, constraint]) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let clock = Date.parse("2026-01-01T09:00:00+08:00");
  const now = () => clock;
  const permissions = new Permissions(store, () => [], now);
  // Restart with just the SQLite state, with no access to old chat entries.
  const ports = { store, now, permissions, items: () => [], current: () => true, mark() {} };
  let work = new WorkContext(ports);
  const open = (text = "继续", owner = "admin") => {
    const item: AssistantItem = { id: "item-" + ++clock, role: "user", text, ts: clock };
    return work.open(owner, item, text, permissions.snapshot("read"));
  };
  open("先记着" + left + values.join("、") + "，" + right + other).amend({
    parts: [life(left, "new", values), life(right, "new", [other])],
  });
  // Compare durable projections on both sides of the change.
  work = new WorkContext(ports);
  return { open, list: () => work.list("admin"),
    otherOwner: () => store.createDevice({ kind: "viewer", name: "other" }).device.id,
    restart: () => { clock += 86_400_000; work = new WorkContext(ports); } };
}

for (const route of ["ask", "amend"]) {
  test("two successive changes retire only the chosen condition through a restart · " + route, t => {
    const f = pending(t);
    const prior = f.open();
    const a = find(prior, left), b = find(prior, right);
    const [when, card] = a.conditions;
    const rename = (old: string, title: string, time: string, previous: string) => {
      const reason = "原来的时间作废，改在" + time;
      const turn = f.open("第一件换成" + title + "，" + reason + "。");
      const active = find(turn, old);
      const target = active.conditions.find(c => c.authored === previous)!;
      const position = { kind: "owner", item: active.ordinal!.item, index: 1 };
      const part = { ...life(title, active.source, [time], [retire(target, reason)]), position };
      if (route === "ask") turn.ask({ need: "defer", parts: [part] }, render);
      else {
        const result = turn.amend({ parts: [part] });
        assert.ok(result.detail.includes(time) && !result.detail.includes(previous));
      }
      f.restart();
      const resumed = f.open();
      const current = find(resumed, title);
      assert.equal(current.source.id, a.source.id);
      assert.equal(current.source.version, active.source.version + 1);
      assert.deepEqual(current.conditions.map(c => c.authored), [constraint, time]);
      assert.deepEqual(current.conditions[0], card);
      assert.deepEqual(find(resumed, right), b);
      assert.deepEqual(f.list().find(j => j.id === a.source.id)?.details, [constraint, time]);
      assert.deepEqual(resumed.search({ query: previous }), []);
      assert.ok(!JSON.stringify(resumed.lookup({ query: title })).includes(previous));
      return current;
    };
    rename(left, middle, second, initial);
    const active = rename(middle, final, third, second);
    const stale = f.open("再次撤回");
    assert.throws(() => stale.amend({ parts: [life(final, active.source, [], [retire(when!, "再次撤回")])] }));
    const result = f.open("门卡不用带，时间照旧。");
    const row = result.amend({ parts: [life(final, active.source, [], [retire(card!, "门卡不用带")])] });
    assert.match(row.detail, /已撤回指定条件/);
    f.restart();
    assert.deepEqual(find(f.open(), final).conditions.map(c => c.authored), [third]);
    assert.deepEqual(find(f.open(), right), b);
  });
}

test("wrong source, duplicate, invented basis and competing changes cannot remove either subject's conditions", t => {
  const f = pending(t);
  const raw = "画夹改三点，兰花改五点。";
  const turn = f.open(raw);
  const a = find(turn, left), b = find(turn, right);
  const keep = f.list();
  const timeA = retire(a.conditions[0]!, "画夹改三点");
  const timeB = retire(b.conditions[0]!, "兰花改五点");
  const first = life(left, a.source, ["三点"], [timeA]);
  const last = life(right, b.source, ["五点"], [timeB]);
  for (const broken of [
    { ...first, source: b.source }, { ...first, source: "new" }, { ...first, source: { ...a.source, version: 0 } },
    { ...first, conditions: undefined }, { ...first, purpose: "instruction" },
    ...[[timeB], [timeA, timeA], [{ ...timeA, authored: "七点" }], [{ ...timeA, item: "other" }],
      [{ ...timeA, basis: "改到四点" }], [{ ...timeA, remove: "五点" }], [{ ...timeA, detail: true }],
      [{ ...timeA, basis: "" }], [null], "all"].map(retireConditions => ({ ...first, retireConditions })),
  ]) {
    assert.throws(() => turn.amend({ parts: [last, broken] }));
    assert.deepEqual(f.list(), keep);
  }
  assert.throws(() => f.open(raw, f.otherOwner()).amend({ parts: [first] }));
  const old = f.open(raw);
  f.restart();
  const concurrent = f.open("兰花仍按原计划，需要装水。");
  concurrent.amend({ parts: [life(right, b.source, ["装水"], [])] });
  assert.throws(() => old.amend({ parts: [first, last] }), /别处更新/);
  f.restart();
  const fresh = f.open(raw);
  assert.deepEqual(find(fresh, left), a);
  assert.throws(() => fresh.amend({ parts: [first, last] }));
  const current = find(fresh, right);
  fresh.amend({ parts: [{ ...last, source: current.source }, first] });
  f.restart();
  assert.deepEqual(find(f.open(), left).conditions.map(c => c.authored), [constraint, "三点"]);
  assert.deepEqual(find(f.open(), right).conditions.map(c => c.authored), ["装水", "五点"]);
});

test("a partial withdrawal preserves two exact spans and rejects repeated substrings", t => {
  const old = "先打电话再带门卡再走北门";
  const f = pending(t, [old]);
  const turn = f.open("不用带门卡，改拿钥匙。");
  const a = find(turn, left);
  const patch = (remove: string) => turn.amend({ parts: [life(left, a.source, ["改拿钥匙"],
    [retire(a.conditions[0]!, "不用带门卡", remove)])] });
  assert.throws(() => patch("再"));
  patch("再带门卡");
  f.restart();
  const current = find(f.open(), left);
  assert.deepEqual(current.conditions.map(c => c.authored), ["先打电话", "再走北门", "改拿钥匙"]);
  assert.ok(current.conditions.slice(0, 2).every(c => c.item === a.conditions[0]!.item && old.includes(c.authored)));
  assert.deepEqual(f.open().search({ query: constraint }), []);
});

test("a missed revision retains the disputed edit through restart and never executes its old wording", t => {
  const f = pending(t);
  const correction = f.open(left + "改为" + middle + "，下午三点。");
  const a = find(correction, left);
  assert.throws(() => correction.amend({ parts: [life(middle, a.source, [second])] }), ChoiceRequired);
  f.restart();
  const turn = f.open("原来的两个时间都取消，就改成下午五点。");
  const held = turn.search({ query: middle }).flatMap(g => g.shared ?? [])[0]!;
  assert.equal(held.boundTo, a.source.id);
  const old = turn.select();
  old.claim("life", left, undefined, a.source);
  assert.throws(old.begin, WorkChoiceRequired);
  const basis = "原来的两个时间都取消";
  turn.amend({ parts: [{ ...life(middle, a.source, [third], [
    retire(a.conditions[0]!, basis), retire({ item: held.item, authored: second }, basis),
  ]), position: { kind: "owner", item: a.ordinal!.item, index: 1 } }] });
  f.restart();
  assert.deepEqual(find(f.open(), middle).conditions.map(c => c.authored), [constraint, third]);
  assert.ok(!f.open().visible.some(g => g.shared));
});

function output(req: LlmRequest, error = false) {
  const blocks = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result");
  assert.equal(!!blocks[0].is_error, error, blocks[0].content);
  return JSON.parse(blocks[0].content);
}

for (const route of ["ask", "amend", "date"]) {
  test("a named sole job cannot absorb a replacement clause by omitting both fields · " + route, t => {
    const f = pending(t);
    const remove = f.open();
    remove.control({ op: "cancel", ...find(remove, right).source });
    f.restart();
    const turn = f.open(left + "改到" + second + "。");
    const prior = find(turn, left);
    const send = (part: unknown) => route === "amend" ? turn.amend({ parts: [part] }) :
      turn.ask({ need: route === "ask" ? "defer" : "date", parts: [part] }, render);
    const omitted = { purpose: "life", text: left, source: prior.source };
    for (const [part, code] of [[omitted, "work_conditions_required"],
      [{ ...omitted, conditions: [second] }, "work_condition_revision_required"]] as const) {
      assert.throws(() => send(part), (error: unknown) => {
        assert.ok(error instanceof ChoiceRequired);
        assert.equal(error.feedback.code, code);
        return true;
      });
      const old = turn.select();
      old.claim("life", left, undefined, prior.source);
      assert.throws(old.check, WorkChoiceRequired);
      assert.deepEqual(find(turn, left), prior);
    }
    f.restart();
    const resume = f.open("原时间作废，用刚补充的。");
    const holds = resume.search().flatMap(g => g.shared ?? []);
    assert.equal(holds.length, 1);
    assert.equal(holds[0]!.conditionOnly, true);
    assert.deepEqual(holds[0]!.conditions, [second]);
    resume.amend({ parts: [life(left, prior.source, [], [retire(prior.conditions[0]!, "原时间作废")])] });
    f.restart();
    assert.deepEqual(find(f.open(), left).conditions.map(c => c.authored), [constraint, second]);
  });
}

test("a private withdrawal cannot also supply a notification condition in the same turn", t => {
  const f = pending(t);
  const basis = "门卡不用带";
  const turn = f.open(basis);
  const row = find(turn, left);
  turn.amend({ parts: [life(left, row.source, [], [retire(row.conditions[1]!, basis)])] });
  const secondUse = turn.select();
  secondUse.quoteCondition(basis);
  assert.throws(secondUse.check, /原文/);
  assert.deepEqual(find(turn, left).conditions.map(c => c.authored), [initial]);
});

test("the same pending words for two identically named jobs settle independently after restart", t => {
  const f = pending(t);
  const rename = f.open(left + "和" + right + "两件都改成" + middle + "，时间照旧。");
  const a = find(rename, left), b = find(rename, right);
  rename.amend({ parts: [life(middle, a.source, []), life(middle, b.source, [])] });
  f.restart();
  const turn = f.open("两个都挪到" + second + "。");
  const current = (turn: WorkSession, id: string) =>
    turn.search().flatMap(g => g.parts).find(p => p.source.id === id)!;
  const first = current(turn, a.source.id), last = current(turn, b.source.id);
  assert.throws(() => turn.amend({ parts: [last, first].map(p => life(middle, p.source, [second])) }), ChoiceRequired);
  f.restart();
  const preserve = f.open("第二件保持不动。");
  const holds = preserve.search().flatMap(g => g.shared ?? []);
  assert.equal(holds.length, 2);
  assert.equal(holds[0]!.item, holds[1]!.item);
  assert.deepEqual(new Set(holds.map(h => h.boundTo)), new Set([a.source.id, b.source.id]));
  preserve.control({ op: "keep", ...last.source, item: holds[0]!.item });
  f.restart();
  const next = f.open("第一件的旧时间取消。");
  const allowed = next.select(), denied = next.select();
  allowed.claim("life", middle, undefined, last.source);
  allowed.check();
  denied.claim("life", middle, undefined, first.source);
  assert.throws(denied.begin, WorkChoiceRequired);
  next.amend({ parts: [life(middle, first.source, [], [retire(first.conditions[0]!, "旧时间取消")])] });
  f.restart();
  const saved = f.open();
  assert.deepEqual(current(saved, a.source.id).conditions.map(n => n.authored), [constraint, second]);
  assert.deepEqual(current(saved, b.source.id), last);
  assert.ok(!saved.search().some(g => g.shared));
});

test("an uncorrected tool call cannot be followed by a plan or timer with the old source", async t => {
  const f = fixture(t, []);
  f.enqueue(tool("update_work", { parts: [life(left, "new", [initial]), life(right, "new", [other])] }), finish());
  await f.send(left + initial + "，" + right + other + "，先不安排。");
  const before = f.assistant.state(viewer.id).works;
  const errors: string[] = [];
  f.enqueue(req => tool("update_work", { parts: [life(left, atOwnerPosition(req, left, 1).source, [second])] }),
    req => { errors.push(output(req, true).code); return finish(); });
  await f.send(left + "改到" + second + "。");
  f.enqueue(req => plan({ life: [{ op: "reminder", text: left, at: "2026-01-05T19:23",
    source: atOwnerPosition(req, left, 1).source }] }), req => {
    errors.push(output(req, true).code);
    return tool("set_reminder", { text: left, in_minutes: 623, source: atOwnerPosition(req, left, 1).source });
  }, req => { errors.push(output(req, true).code); return finish(); });
  await f.send("现在记的几点？");
  assert.deepEqual(errors, ["work_condition_revision_required", "work_source_required", "work_source_required"]);
  assert.equal(f.pending(), 0);
  assert.deepEqual(f.assistant.state(viewer.id).works, before);
  assert.deepEqual([f.assistant.state().affairs, f.reads, f.sends], [[], [], []]);
});

for (const decision of ["replace", "keep", "append"]) {
  test("an omitted decision on a time-only change protects the same title without re-attributing it · " + decision, t => {
    const f = pending(t);
    const turn = f.open("挪到下午三点。");
    const prior = find(turn, left);
    const propose = () => turn.amend({ parts: [life(left, prior.source, [second])] });
    for (let i = 0; i < 2; ++i) assert.throws(propose, (error: unknown) => {
      assert.ok(error instanceof ChoiceRequired);
      assert.equal(error.feedback.code, "work_condition_revision_required");
      return true;
    });
    const block = (session: WorkSession) => {
      const wrong = session.select();
      wrong.claim("life", left, undefined, prior.source);
      assert.throws(wrong.begin, WorkChoiceRequired);
    };
    block(turn);
    f.restart();
    const now = f.open("最早的时间作废，按刚才的来。");
    block(now);
    const holds = now.search({ query: second }).flatMap(g => g.shared ?? []);
    assert.equal(holds.length, 1);
    const held = holds[0]!;
    assert.equal(held.boundTo, prior.source.id);
    assert.deepEqual(find(now, left), prior);
    if (decision === "keep") {
      const withdrawal = f.open("撤回刚才的改动，保留最初安排。");
      withdrawal.control({ op: "keep", ...prior.source, item: held.item });
    } else {
      const current = decision === "replace" ? now : f.open("两个条件都保留。");
      const retirements = decision === "replace" ? [retire(prior.conditions[0]!, "最早的时间作废")] : [];
      current.amend({ parts: [{ ...life(left, prior.source, [], retirements),
        ...(decision === "replace" && { schedule: { at: time(15), basis: [{ item: held.item, authored: second }] } }) }] });
    }
    f.restart();
    const resume = decision === "append" ? "两个条件保留，这次按后一个时间办理。" : "按保留的时间继续。";
    const latest = f.open(resume);
    const active = find(latest, left);
    assert.deepEqual(active.from, prior.from);
    assert.deepEqual(active.conditions.map(c => c.authored), decision === "replace" ? [constraint, second] :
      decision === "keep" ? [initial, constraint] : [initial, constraint, second]);
    if (decision !== "keep") assert.equal(active.conditions.at(-1)?.item, held.item);
    assert.ok(!latest.visible.some(g => g.shared));
    const allowed = latest.select();
    if (decision === "replace") {
      allowed.claim("life", left, undefined, active.source, { kind: "reminder", resume, dueAt: stamp(15) });
    } else {
      const unsupported = latest.select();
      unsupported.claim("life", left, undefined, active.source, { kind: "reminder", dueAt: stamp(15) });
      assert.throws(unsupported.check, (e: unknown) => e instanceof ChoiceRequired && e.feedback.code === "work_schedule_required");
      const { item, authored } = active.conditions.find(c => c.authored === (decision === "keep" ? initial : second))!;
      const at = decision === "keep" ? "2026-01-03T19:23" : "2026-01-03T15:00";
      allowed.claim("life", left, undefined, active.source, { kind: "reminder", resume, at,
        dueAt: Date.parse(at + "+08:00"), basis: [{ item, authored }] });
    }
    allowed.check();
  });
}

test("the same Assistant can repair two omissions from tool feedback and schedule only the current time", async t => {
  const f = fixture(t, []);
  const update = (...parts: unknown[]) => tool("update_work", { parts });
  f.enqueue(update(life(left, "new", [initial, constraint]), life(right, "new", [other])), finish());
  await f.send("先别办，" + left + initial + "，" + constraint + "。" + right + other + "。");
  const jobs = () => f.assistant.state(viewer.id).works!;
  assert.equal(jobs().length, 2);
  const original = jobs().find(j => j.title === left)!;
  const untouched = jobs().find(j => j.title === right)!;
  let repairs = 0;
  for (const [old, title, former, next] of [[left, middle, initial, second], [middle, final, second, third]] as const) {
    const basis = "先前的时间作废，改在" + next;
    const edit = (req: LlmRequest, retirement?: unknown) => update({
      ...life(title, undefined, [next], retirement), ...atOwnerPosition(req, old, 1),
    });
    f.enqueue(req => edit(req), req => {
      const feedback = output(req, true);
      assert.equal(feedback.code, "work_condition_revision_required");
      assert.equal(feedback.parts.length, 1);
      assert.equal(feedback.parts[0].source.id, original.id);
      const target = feedback.parts[0].active.find((n: { authored: string }) => n.authored === former);
      assert.ok(target);
      assert.equal(jobs().find(j => j.id === original.id)?.title, old);
      assert.deepEqual(f.assistant.state().affairs, []);
      repairs++;
      return edit(req, [{ ...target, basis }]);
    }, req => {
      const info = output(req);
      assert.equal(info.changes[0].source.id, original.id);
      assert.ok(!JSON.stringify(info.pending).includes(former));
      return finish();
    });
    await f.send("第一件改为" + title + "，" + basis + "。");
    assert.equal(f.pending(), 0);
    assert.deepEqual(jobs().find(j => j.id === original.id)?.details, [constraint, next]);
    assert.deepEqual(jobs().find(j => j.id === untouched.id), untouched);
  }
  assert.equal(repairs, 2);
  let observed = false;
  f.enqueue(req => plan({ life: [{ op: "reminder", text: final, at: time(15),
    source: atOwnerPosition(req, final, 1).source }] }), req => {
    const feedback = output(req, true);
    assert.equal(feedback.code, "work_schedule_required");
    assert.equal(feedback.schedule, "review");
    assert.deepEqual(feedback.active.map((c: { authored: string }) => c.authored), [constraint, third]);
    assert.deepEqual(f.assistant.state().affairs, []);
    return update({ ...life(final, feedback.source, []),
      schedule: { at: time(17), basis: [feedback.active[1]] } });
  }, req => {
    const info = output(req);
    assert.equal(info.changes[0].source.id, original.id);
    return plan({ life: [{ op: "reminder", text: final, at: time(17), source: info.changes[0].source, resume: "第一件就按我说的最后时间办。" }] });
  }, commit(), req => {
    assert.equal(output(req).status, "applied");
    observed = true;
    return finish();
  });
  await f.send("第一件就按我说的最后时间办。");
  assert.equal(observed, true);
  assert.equal(f.pending(), 0);
  assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]), [[final, stamp(17)]]);
  assert.deepEqual([f.reads, f.sends], [[], []]);
});
