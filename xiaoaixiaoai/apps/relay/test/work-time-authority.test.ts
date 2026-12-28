import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { Group } from "../src/assistant/work-book.ts";
import type { WorkSession } from "../src/assistant/work-context.ts";
import { commit, finish, plan, tool } from "./commitment-fixture.ts";
import { owner, start, workspace } from "./event-fixture.ts";

const title = "下楼拿冰袋", sibling = "给兰花浇水", when = "下午三点", detail = "带上门卡";
const at = "2026-04-01T15:00", later = "2026-04-01T16:00", due = start + 7 * 3_600_000;
const entry = (text = title, conditions: string[] = [], source: unknown = "new") =>
  ({ purpose: "life", text, source, conditions });
const schedule = { at, basis: [{ authored: when }] };
const update = (...parts: unknown[]) => tool("update_work", { parts });
const reminder = (source: unknown, basis?: unknown) => ({ op: "reminder", text: title, at, source, basis });
const submit = (source: unknown, basis?: unknown) => plan({ life: [reminder(source, basis)] });
type Step = LlmResult | ((req: LlmRequest) => LlmResult | Promise<LlmResult>);

function setup(t: TestContext) {
  const steps: Step[] = [];
  const errors: unknown[] = [];
  const f = workspace(t, async req => {
    try {
      const step = steps.shift();
      assert.ok(step, "unexpected model call");
      return typeof step === "function" ? await step(req) : step;
    } catch (error) {
      errors.push(error);
      throw error;
    }
  });
  const send = async (text: string, calls: Step[]) => {
    steps.push(...calls);
    f.assistant.say(text, owner);
    await flush();
    if (errors.length) throw errors[0];
    const last = f.assistant.state().items.at(-1)!;
    assert.equal(steps.length, 0, last.text);
    assert.deepEqual([f.reads, f.submissions], [[], []]);
    return last;
  };
  const say = async (text: string, ...calls: Step[]) => {
    const last = await send(text, calls);
    assert.equal(last.role, "assistant");
    return last.text;
  };
  const job = (text = title) => f.store.listAssistantWork<Group>().flatMap(g => g.jobs).find(j => j.body?.text === text)!;
  const startWork = (conditions: string[] = []) => say("暂存" + title + "。" + conditions.join("，"),
    update(entry(title, conditions)), finish());
  const result = (r: LlmRequest, error = false) => {
    const blocks = r.messages.at(-1)?.content;
    assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result");
    assert.equal(!!blocks[0].is_error, error, blocks[0].content);
    return JSON.parse(blocks[0].content);
  };
  const rejected = (r: LlmRequest) => {
    const response = result(r, true);
    assert.equal(response.code, "work_schedule_required");
    assert.deepEqual(response.source, job().source);
    assert.match(response.instruction, /basis.*update_work/);
    return response;
  };
  return { f, say, send, job, startWork, result, rejected };
}

for (const keep of [false, true]) {
  test("renaming preserves the prior date as evidence until rebound · " + (keep ? "same" : "changed"), async t => {
    const { f, say, job, result } = setup(t);
    const next = "寄出搪瓷杯", tomorrow = "下午四点";
    await say(title + when + "，" + detail + "。先存着。",
      update({ ...entry(title, [when, detail]), schedule }), finish());
    const before = job();
    const clock = { item: before.conditions[0]!.item, authored: when };
    const text = (keep ? "时间照旧，" : "此前三点作废，") + title + "改成" + next + (keep ? "。" : "，" + tomorrow + "。");
    const held = await say(text, update(entry(next, [], before.source)), r => {
      const response = result(r);
      const change = response.changes[0];
      assert.equal(change.timeUnresolved, true);
      const part = response.pending[0].parts[0];
      assert.equal(part.schedule, "review");
      assert.equal(part.priorSchedule.at, at);
      assert.deepEqual(part.priorSchedule.basis, [clock]);
      return finish();
    });
    assert.match(held, /原时刻仍有记录，未套用/);
    f.restart();
    const changed = job(next);
    const proposal = (source: unknown, value: string, resume?: string) =>
      plan({ life: [{ op: "reminder", source, text: next, at: value, resume }] });
    await say("按新的时间办。", proposal(changed.source, at), r => {
      const response = result(r, true);
      assert.equal(response.code, "work_schedule_required");
      assert.equal(response.schedule, "review");
      assert.deepEqual(response.priorSchedule.basis, [clock]);
      return finish();
    });
    assert.deepEqual(job(next), changed);
    assert.equal(f.assistant.state().affairs!.length, 0);
    const value = keep ? at : later;
    await say(keep ? "就按原定的时刻提醒。" : "三点改为下午四点，办吧。",
      ...(keep ? [tool("search_work", { query: changed.from.item })] : []), update({
      ...entry(next, keep ? [] : [tomorrow], changed.source),
      retireConditions: keep ? [] : [{ ...clock, basis: "三点改为下午四点" }],
      schedule: { at: value, basis: keep ? [clock] : [{ authored: tomorrow }] },
    }), r => proposal(result(r).changes[0].source, value, keep ? "就按原定的时刻提醒。" : undefined), commit(), finish());
    const done = job(next);
    assert.equal(done.source.id, before.source.id);
    assert.equal(done.state, "completed");
    assert.deepEqual(done.conditions.map(c => c.authored), keep ? [when, detail] : [detail, tomorrow]);
    assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]), [[next, due + (keep ? 0 : 3600000)]]);
  });
}

async function missedAmendment(t: TestContext, mixed = false) {
  const ctx = setup(t);
  const { f, job, say } = ctx;
  f.grant();
  const next = "寄出搪瓷杯", time = "下午四点";
  await say(title + when + "，" + detail + "。先存着。" + (mixed ? sibling + "也先放着。" : ""),
    update({ ...entry(title, [when, detail]), schedule }, ...(mixed ? [entry(sibling)] : [])), finish());
  const previous = job();
  const raw = "此前三点作废，" + title + "改成" + next + "，" + time + "。先放着。";
  await say(raw, update({ ...entry(next, [], previous.source), retireConditions: [] }), finish());
  const changed = job(next);
  const item = changed.from.item;
  const prior = { item: previous.from.item, authored: when };
  const request = "按新的时间办。";
  const select = (authored = time, which = item, value = later) => update({
    ...entry(next, [], changed.source), retireConditions: [{ ...prior, basis: request }],
    schedule: { at: value, basis: [{ item: which, authored }] },
  });
  const read = tool("search_work", { query: item });
  const apply = (source: unknown, resume?: string) =>
    plan({ life: [{ op: "reminder", text: next, source, at: later, resume }] });
  return { ...ctx, changed, next, time, raw, item, request, select, read, apply };
}

for (const mixed of [false, true]) test("recover a missed time through the exact owner amendment · sibling=" + mixed, async t => {
  const { f, job, say, result, next, time, raw, item, request, select, read, apply, changed } = await missedAmendment(t, mixed);
  await f.advance(45 * 60000);
  f.restart();
  const details = f.assistant.state(owner.id).works?.find(w => w.title === next)?.details?.join("");
  assert.match(details!, /改名前的时刻未沿用/);
  assert.ok(!details!.includes(when) && details!.includes(detail));
  const siblingBefore = job(sibling);
  await say(request, read, req => {
    assert.ok(JSON.stringify(req.messages.at(-1)).includes(raw));
    return select();
  }, req => apply(result(req).changes[0].source), req => {
    assert.equal(result(req, true).code, "work_resume_required");
    assert.equal(f.assistant.state().affairs!.length, 0);
    return apply(job(next).source, request);
  }, commit(), finish());
  assert.equal(job(next).source.id, changed.source.id);
  assert.equal(job(next).state, "completed");
  assert.deepEqual(job(next).conditions.map(n => [n.authored, n.item === item]), [[detail, false], [time, true]]);
  assert.deepEqual(job(sibling), siblingBefore);
  assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]), [[next, due + 3600000]]);
});

for (const fault of ["no-read", "earlier-read", "pruned", "regrant", "sibling", "forged", "mixed", "clock"]) {
  test("a missed amendment cannot be imported across evidence boundaries · " + fault, async t => {
    const { f, job, say, result, next, raw, request, select, read, changed } = await missedAmendment(t, fault === "sibling");
    if (fault === "earlier-read") await say("核对改口。", read, finish());
    if (fault === "pruned") f.store.clearAssistantItems();
    if (fault === "regrant") { f.revoke(); f.grant(); }
    if (fault === "sibling") f.assistant.controlWork(owner.id, { op: "cancel", ...job(sibling).source });
    f.restart();
    const action = fault === "forged" ? select("下午4点") : fault === "mixed" ? select("下午四点。先放着") :
      fault === "clock" ? select(undefined, undefined, at) : select();
    const steps: Step[] = fault === "no-read" || fault === "earlier-read" ? [action] : [read, req => {
      if (["pruned", "regrant", "sibling"].includes(fault)) assert.ok(!JSON.stringify(req.messages.at(-1)).includes(raw));
      return action;
    }];
    await say(request, ...steps, req => {
      assert.equal(result(req, true).code, "work_schedule_required");
      return finish();
    });
    assert.deepEqual(job(next), changed);
    assert.deepEqual(f.assistant.state().affairs, []);
  });
}

for (const mode of ["no-read", "copy", "empty-basis", "forged-time", "stale-version", "deleted", "regranted"]) {
  test("a held clock cannot be restored by copying its fields · " + mode, async t => {
    const { f, job, say, result, next, request, read, changed, select } = await missedAmendment(t);
    const prior = changed.schedule;
    assert.ok(prior && prior !== "review" && "at" in prior);
    if (mode === "regranted") { f.revoke(); f.grant(); }
    f.restart();
    const retry = () => {
      if (mode === "deleted") f.store.clearAssistantItems();
      if (mode === "empty-basis" || mode === "forged-time")
        return update({ ...entry(next, [request], changed.source),
          retireConditions: prior.basis.map(n => ({ ...n, basis: request })),
          schedule: { at: mode === "forged-time" ? "2026-04-01T17:00" : at, basis: [{ authored: request }] } });
      return update({ ...entry(next, [], job(next).source), retireConditions: [],
        schedule: { at, basis: prior.basis } });
    };
    const steps: Step[] = mode === "no-read" ? [retry] : mode === "stale-version"
      ? [read, update({ ...entry(next, ["带红票"], changed.source), retireConditions: [] }),
        () => update({ ...entry(next, [], job(next).source), retireConditions: prior.basis.map(n => ({ ...n, basis: request })),
          schedule: { at: later, basis: [{ item: changed.from.item, authored: "下午四点" }] } })]
      : [read, retry];
    await say(request + (mode === "stale-version" ? "带红票。" : ""), ...steps, req => {
      assert.equal(result(req, true).code, "work_schedule_required");
      return finish();
    });
    assert.deepEqual(job(next).schedule, prior);
    assert.deepEqual(f.assistant.state().affairs, []);
    // A rejected, unreviewed import must not create a second, empty edit
    // that would block re-reading and repairing the same source.
    if (mode === "no-read") await say(request, select(), req => {
      assert.equal(result(req, true).code, "work_schedule_required");
      return read;
    }, select(), req => {
      assert.equal(result(req).pending[0].parts[0].schedule.at, later);
      return finish();
    });
  });
}

for (const laterChange of [false, true]) {
  test("read the complete amendment chain after a title round trip · later change=" + laterChange, async t => {
    const { f, job, say, result, next, request, raw, item, time } = await missedAmendment(t);
    const interim = "清点零件", newTime = "晚上七点二十三分";
    const second = "再改为" + interim + (laterChange ? "。" + newTime + "。" : "。时间不变。");
    const third = "改回" + next + "，时间按刚才的。";
    const source = job(next).source;
    await say(second, update({ ...entry(interim, [], source), retireConditions: [] }), finish());
    const secondItem = job(interim).from.item;
    f.restart();
    await say(third, update({ ...entry(next, [], job(interim).source), retireConditions: [] }), finish());
    await f.advance(45 * 60000);
    f.restart();
    const changed = job(next), old = changed.conditions.find(n => n.authored === when)!;
    const target = laterChange ? "2026-04-01T19:23" : later;
    const recover = (value: string, quote: string, id: string) => update({ ...entry(next, [], changed.source),
      retireConditions: [{ item: old.item, authored: when, basis: request }],
      schedule: { at: value, basis: [{ item: id, authored: quote }] } });
    const earlier = recover(later, time, item);
    await say(request, tool("search_work", { query: item }), earlier, req => {
      assert.equal(result(req, true).code, "work_schedule_required");
      return tool("search_work", { query: changed.from.item });
    }, req => {
      const block = req.messages.at(-1)!.content;
      assert.ok(Array.isArray(block) && block[0]?.type === "tool_result");
      const rows = JSON.parse(block[0].content.split("\n")[0]!) as WorkSession["visible"];
      assert.deepEqual(rows[0]!.questions.map(n => n.authored), [raw, second, third]);
      return earlier;
    }, ...(laterChange ? [(req: LlmRequest) => {
      assert.equal(result(req, true).code, "work_schedule_required");
      return recover(target, newTime, secondItem);
    }] : []), req => {
      const current = result(req).changes[0].source;
      assert.equal(current.id, source.id);
      return plan({ life: [{ op: "reminder", text: next, source: current, at: target, resume: request }] });
    }, commit(), finish());
    assert.deepEqual(job(next).conditions.map(n => n.authored), [detail, laterChange ? newTime : time]);
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [Date.parse(target + "+08:00")]);
    assert.equal(job(next).receipts?.length, 1);
  });
}

for (const same of [true, false]) {
  test("a same-turn rename can reuse the clock only when the numbers agree · " + same, async t => {
    const { f, job, say, result } = setup(t);
    const next = "拿钟", old = "取下午四点的号牌", copy = "时间照旧";
    await say(old + "，今天" + when + "，" + detail + "。还有" + sibling + "。",
      update({ ...entry(old, [when, "今天", detail]),
        schedule: { at, basis: [{ authored: when }, { authored: "今天" }] } }, entry(sibling)), finish());
    const previous = job(old), text = old + "改成" + next + "。" + (same ? copy : "这件改下午四点") +
      "。" + sibling + "改到晚上七点二十三分。";
    const rename = update({ ...entry(next, [], previous.source), retireConditions: [], schedule: { at,
      basis: [when, "今天"].map(authored => ({ authored, item: previous.from.item })) } });
    await say(text, rename, req => {
      const saved = result(req).changes[0];
      assert.equal(!!saved.timeUnresolved, !same);
      return finish();
    });
    f.restart();
    const changed = job(next), request = "按说好的时间办。";
    const book = (source: unknown, value: string) =>
      plan({ life: [{ op: "reminder", at: value, text: next, resume: request, source }] });
    if (same) await say(request, book(changed.source, at), commit(), finish());
    else await say(request, book(changed.source, at), req => {
      assert.equal(result(req, true).code, "work_schedule_required");
      return tool("search_work", { query: changed.from.item });
    }, update({ ...entry(next, [], changed.source),
      retireConditions: [{ item: previous.from.item, authored: when, basis: request }],
      schedule: { at: later, basis: [{ item: previous.from.item, authored: "今天" },
        { item: changed.from.item, authored: "下午四点" }] } }),
    req => book(result(req).changes[0].source, later), commit(), finish());
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [same ? due : due + 3600000]);
    assert.deepEqual(job(sibling).conditions, []);
  });
}

for (const stage of ["already withdrawn", "earlier version", "same title", "previously unbound"]) {
  test("withdrawal preserves only the evidence needed to resolve the new time · " + stage, async t => {
    const { f, job, say, result } = setup(t);
    const next = stage === "same title" ? title : "寄出相片";
    const clock = "下午四点", correction = "此前三点作废", request = "就按新的时间办。";
    await say(title + when + "，" + detail + "。", update({ ...entry(title, [when, detail]),
      ...(stage !== "previously unbound" && { schedule }) }), finish());
    const before = job(), old = { item: before.from.item, authored: when };
    const split = stage === "earlier version";
    const rename = title === next ? title : title + "改成" + next;
    const changed = correction + "，" + rename + "。定" + clock + "，先记下。";
    await say(changed, update({ ...entry(next, [], before.source),
      retireConditions: split ? [] : [{ ...old, basis: correction }] }), finish());
    const item = f.assistant.state().items.findLast(i => i.role === "user")!.id;
    const lookup = tool("search_work", { query: item });
    const recover = () => update({ ...entry(next, [], job(next).source), retireConditions: [],
      schedule: { at: later, basis: [{ item, authored: clock }] } });
    f.restart();
    if (split) await say("撤回原时间。", lookup, update({ ...entry(next, [], job(next).source),
      retireConditions: [{ ...old, basis: "撤回原时间" }] }), () => recover(), req => {
      assert.equal(result(req, true).code, "work_schedule_required");
      return finish();
    });
    const current = job(next);
    assert.deepEqual(current.conditions.map(c => c.authored), [detail]);
    f.restart();
    const book = (source: unknown, resume?: string) =>
      plan({ life: [{ op: "reminder", source, text: next, at: later, resume }] });
    await say(request, book(current.source), req => {
      const feedback = result(req, true);
      assert.equal(feedback.code, "work_schedule_required");
      assert.equal(feedback.priorSchedule, undefined);
      assert.equal(feedback.timeReview.changedIn, item);
      return lookup;
    }, req => {
      assert.ok(JSON.stringify(req.messages.at(-1)).includes(changed));
      return recover();
    }, req => book(result(req).changes[0].source), req => {
      assert.equal(result(req, true).code, "work_resume_required");
      return book(job(next).source, request);
    }, commit(), finish());
    assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]), [[next, due + 3600000]]);
    assert.deepEqual(job(next).conditions.map(c => c.authored), [detail, clock]);
  });
}

for (const restart of [false, true]) {
  test("separating withdrawal from rebind does not make a request a measured time · restart=" + restart, async t => {
    const { f, job, say, result, next, request, changed } = await missedAmendment(t);
    const prior = changed.conditions.find(n => n.authored === when)!;
    const withdraw = update({ ...entry(next, [], changed.source),
      retireConditions: [{ item: prior.item, authored: prior.authored, basis: request }] });
    if (restart) {
      await say(request, withdraw, finish());
      f.restart();
    }
    await say(request, ...restart ? [] : [withdraw], () => update({
      ...entry(next, [request], job(next).source), retireConditions: [],
      schedule: { at, basis: [{ authored: request }] },
    }), req => {
      assert.equal(result(req, true).code, "work_schedule_required");
      return finish();
    });
    assert.deepEqual(job(next).conditions.map(c => c.authored), [detail]);
    assert.deepEqual(f.assistant.state().affairs, []);
  });
}

for (const stage of ["pending", "withdrawn", "unbound", "replacing"]) {
  test("a clipped clock cannot reinstate the withdrawn time · " + stage, async t => {
    const { f, say, job, result } = setup(t);
    const next = stage === "replacing" ? title : "清点胶片";
    await say(title + "，" + when + "。先放着。", update({ ...entry(title, [when]),
      ...(stage !== "unbound" && { schedule }) }), finish());
    const before = job(), old = { item: before.from.item, authored: when };
    const withdrawn = stage === "unbound" || stage === "withdrawn";
    if (next !== title) await say("三点作废，" + title + "改成" + next + "，下午四点。",
      update({ ...entry(next, [], before.source), retireConditions: withdrawn ? [{ ...old, basis: "三点作废" }] : [] }),
      finish());
    f.restart();
    const source = job(next).source;
    const replace = (text: string, basis: string) => update({ ...entry(next, [text], source),
      retireConditions: withdrawn ? [] : [{ ...old, basis }], schedule: { at, basis: [{ authored: text }] } });
    const refused = (req: LlmRequest) => {
      const feedback = result(req, true);
      assert.equal(feedback.code, "work_schedule_required");
      assert.deepEqual(feedback.source, source);
      assert.match(feedback.instruction, /同一 source.*conditions.*schedule\.basis.*完整要求/);
      assert.deepEqual(f.assistant.state().affairs, []);
    };
    const accept = "按下午三点办。";
    await say(accept, replace(when, accept), req => {
      refused(req);
      return replace(accept, accept);
    }, req => plan({ life: [{ op: "reminder", text: next, source: result(req).changes[0].source, at }] }),
    commit(), finish());
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [due]);
    assert.equal(job(next).receipts?.length, 1);
  });
}

for (const change of ["下午三点作废，按新的时间办。", "不要下午三点。", "下午三点。已经作废", "按下午四点办。"]) {
  test("only a reused time needs the full current request · " + change, async t => {
    const { f, say, job, result, next, changed } = await missedAmendment(t);
    const same = change.includes(when), text = same ? when : "下午四点";
    const old = changed.conditions.find(n => n.authored === when)!;
    f.restart();
    await say(change, update({ ...entry(next, [text], changed.source),
      retireConditions: [{ item: old.item, authored: when, basis: change }],
      schedule: { at: same ? at : later, basis: [{ authored: text }] } }),
    req => {
      if (same) {
        assert.match(result(req, true).instruction, /完整要求/);
        return finish();
      }
      return plan({ life: [{ op: "reminder", text: next, source: result(req).changes[0].source, at: later }] });
    }, ...same ? [] : [commit(), finish()]);
    if (same) assert.deepEqual(job(next), changed);
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), same ? [] : [due + 3600000]);
  });
}

test("saving a reselected time separately checks the request before a later binding", async t => {
  const { f, say, job, result } = setup(t);
  await say(title + when, update({ ...entry(title, [when]), schedule }), finish());
  const old = job(), request = "还是按下午三点办";
  const record = (text: string) => update({ ...entry(title, [text], old.source),
    retireConditions: [{ item: old.from.item, authored: when, basis: request }] });
  await say(request, record(when), req => {
    assert.equal(result(req, true).code, "work_schedule_required");
    assert.deepEqual(job(), old);
    return record(request);
  }, finish());
  f.restart();
  const pending = job(), item = pending.conditions.find(c => c.authored === request)!.item;
  const resume = "按照刚刚的约定设好";
  await say(resume, update({ ...entry(title, [], pending.source), retireConditions: [],
    schedule: { at, basis: [{ item, authored: request }] } }),
  req => plan({ life: [{ ...reminder(result(req).changes[0].source), resume }] }), commit(), finish());
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [due]);
});

for (const join of ["", " ", "，"]) {
  test("reselecting a withdrawn time keeps other quoted assignments separate · " + JSON.stringify(join), async t => {
    const { f, say, job, result } = setup(t);
    await say(title + when + "先放着", update({ ...entry(title, [when]), schedule }), finish());
    const old = job(), request = "还是按下午三点办", extra = "下午五点";
    const change = (text: string) => update({
      ...entry(title, [text], old.source),
      retireConditions: [{ item: old.from.item, authored: when, basis: request }],
      schedule: { at, basis: [{ authored: text }] },
    }, entry(sibling, [extra]));
    await say([sibling, extra, title, request].join(join), change(when), req => {
      assert.equal(result(req, true).code, "work_schedule_required");
      assert.deepEqual(job(), old);
      assert.equal(job(sibling), undefined);
      return change(request);
    }, finish());
    const selected = job().schedule;
    assert.ok(selected && selected !== "review" && "at" in selected);
    assert.deepEqual(selected.basis.map(c => c.authored), [request]);
    assert.ok(job().conditions.every(c => c.item !== old.from.item && request.includes(c.authored)));
    assert.deepEqual(job(sibling).conditions.map(c => c.authored), [extra]);
    assert.deepEqual(f.assistant.state().affairs, []);
  });
}

for (const timer of [false, true]) for (const bound of [false, true]) {
  test("a prior time is not this turn's request to run · timer=" + timer + " bound=" + bound, async t => {
    const { f, job, say, result } = setup(t);
    const old = timer ? "十分钟" : when;
    await say("先记下" + title + "，" + old + "。等我说了再办。", update({
      ...entry(title, [old]), ...(bound && { schedule: { at: timer ? { in_minutes: 10 } : at, basis: [{ authored: old }] } }),
    }), finish());
    f.restart();
    const prior = job();
    const action = (resume?: string) => {
      const params = { text: title, source: prior.source, resume,
        ...(!bound && { basis: [{ item: prior.conditions[0]!.item, authored: old }] }) };
      return timer ? tool("set_reminder", { ...params, in_minutes: 10 })
        : plan({ life: [{ ...params, at, op: "reminder" }] });
    };
    for (const resume of [undefined, "要办", "等我说了再办", "现在办吧", "。"]) {
      await say("我只核对，不要办。", action(resume), r => {
        const feedback = result(r, true);
        assert.equal(feedback.code, "work_resume_required");
        assert.deepEqual(feedback.source, prior.source);
        return finish();
      });
      assert.deepEqual(job(), prior);
      assert.deepEqual(f.assistant.state().affairs, []);
    }
    const response = await say("就按刚才说的办吧。", action(), r => {
      assert.equal(result(r, true).code, "work_resume_required");
      return action("就按刚才说的办吧。");
    }, ...(timer ? [] : [commit()]), finish());
    assert.match(response, /提醒已记录/);
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [timer ? f.now + 600000 : due]);
    assert.equal(job().receipts?.length, 1);
  });
}

test("a direct scheduling reservation preserves quoted time on failed write and verified retry", async t => {
  const { f, say, job, result } = setup(t);
  const save = f.store.putSetting.bind(f.store);
  const fault = t.mock.method(f.store, "putSetting", (key: string, value: unknown) => {
    if (key === "affairs") throw new Error("synthetic write fault");
    save(key, value);
  });
  await say("今天" + when + "提醒我" + title, submit("new", schedule.basis), commit(), finish());
  fault.mock.restore();
  f.restart();
  const failed = job();
  assert.equal(failed.state, "open");
  assert.deepEqual(failed.schedule, { at, dueAt: due, basis: [{ item: failed.from.item, authored: when }] });
  const resume = "按我说的时间重试。";
  const attempt = (time: string) => plan({ life: [{ ...reminder(failed.source), at: time, resume }] });
  await say(resume, attempt(later), r => {
    assert.equal(result(r, true).code, "work_schedule_required");
    return attempt(at);
  }, commit(), finish());
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [due]);
  assert.equal(job().receipts?.length, 1);
});

test("an unlocated proposal survives a restart without making a current old clock executable", async t => {
  const { f, say, job, result } = setup(t);
  await say("先记下" + title + "，" + when + "。", update({ ...entry(title, [when]), schedule }), finish());
  const before = job();
  const replacement = "寄出搪瓷杯";
  await say("刚才那件改成" + replacement + "，下午五点。", update(entry(replacement, ["下午五点"])), req => {
    assert.equal(result(req, true).code, "work_source_required");
    return finish();
  });
  assert.equal(job(replacement), undefined);
  assert.deepEqual(job(), before);
  f.restart();
  await say("只核对，不要办。", submit(job().source), req => {
    assert.equal(result(req, true).code, "work_source_required");
    return finish();
  });
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.deepEqual(job(), before);
});

for (const method of ["reminder", "todo", "timer", "existing"] as const) {
  test("an unbound work version cannot authorize a timed write or its receipt after restart · " + method, async t => {
    const { f, say, startWork, job, rejected } = setup(t);
    await startWork();
    const before = job();
    assert.equal(before.schedule, undefined);
    if (method === "existing")
      await f.assistant.manage({ op: "create", kind: "reminder", text: title, dueAt: due });
    const appointments = f.assistant.state().affairs;
    await f.advance(45 * 60_000);
    f.restart();
    const source = before.source;
    const op = method === "todo" ? "todo" : "reminder";
    const attempt = method === "timer" ? tool("set_reminder", { text: title, in_minutes: 20, source }) :
      plan({ life: [{ ...reminder(source), op }] });
    let observed = false;
    const answer = await say("先别办，只核对一下。", attempt, r => {
      const feedback = rejected(r);
      assert.deepEqual(feedback.active, []);
      observed = true;
      return commit();
    }, finish());
    assert.equal(observed, true, answer);
    assert.doesNotMatch(answer, /已记录|已存在|已保存/);
    f.restart();
    assert.deepEqual(f.assistant.state().affairs, appointments);
    assert.deepEqual(job(), before);
  });
}

test("Astra can repair its missed time in this turn, preserving the quotation only on reservation", async t => {
  const { f, say, startWork, job, rejected } = setup(t);
  await startWork([detail]);
  const before = job();
  const propose = () => submit(before.source, schedule.basis);
  await say("就" + when + "。", submit(before.source), req => {
    const feedback = rejected(req);
    assert.deepEqual(feedback.active, [{ item: before.conditions[0]!.item, authored: detail }]);
    return propose();
  }, () => {
    assert.deepEqual(job(), before);
    assert.deepEqual(f.assistant.state().affairs, []);
    return finish();
  });
  f.restart();
  assert.deepEqual(job(), before);
  const answer = await say("就" + when + "办。", submit(before.source), req => {
    rejected(req);
    return propose();
  }, () => {
    assert.deepEqual(job(), before);
    return commit();
  }, finish());
  assert.match(answer, /提醒已记录.*15:00/);
  const item = f.assistant.state().items.findLast(i => i.role === "user")!.id;
  f.restart();
  const done = job();
  assert.equal(done.state, "completed");
  assert.deepEqual(done.conditions.map(c => c.authored), [detail, when]);
  assert.deepEqual(done.schedule, { at, dueAt: due, basis: [{ item, authored: when }] });
  assert.deepEqual(done.receipts?.map(r => r.id), f.assistant.state().affairs!.map(a => a.id));
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [due]);
});

test("only this version's active condition or an owner's new words can complete the schedule", async t => {
  const { f, say, job, rejected } = setup(t);
  await say("先记" + title + "，" + when + "。还有" + sibling + "。", update(entry(title, [when]), entry(sibling)), finish());
  await say("兰花改到下午四点。", update(entry(sibling, ["下午四点"], job(sibling).source)), finish());
  f.restart();
  const before = job(), other = job(sibling);
  const correct = { item: before.conditions[0]!.item, authored: when };
  for (const basis of [[{ authored: when }], [correct, correct], [{ item: other.conditions[0]!.item, authored: "下午四点" }],
    [{ ...correct, authored: "下午五点" }]]) {
    const answer = await say("> 下午三点\n\n只核对。", submit(before.source, basis), r => {
      assert.deepEqual(rejected(r).active, [correct]);
      return finish();
    });
    assert.doesNotMatch(answer, /已记录/);
    assert.deepEqual(job(), before);
  }
  const seen = (req: LlmRequest) => {
    const rows: WorkSession["visible"] = JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
    const actual = rows.flatMap(g => g.parts).find(p => p.text === title)!;
    const { item, authored } = actual.conditions[0]!;
    return plan({ life: [{ ...reminder(actual.source, [{ item, authored }]), resume: "第一件按说好的时间办。" }] });
  };
  assert.match(await say("第一件按说好的时间办。", seen, commit(), finish()), /提醒已记录.*15:00/);
  assert.deepEqual(job(sibling), other);
});

test("a rejected sibling, same-turn private quote or concurrent pause aborts the complete reservation", async t => {
  const { f, say, send, job } = setup(t);
  f.grant();
  await say("先留着" + title + "和" + sibling, update(entry(), entry(sibling)), finish());
  const before = job(), other = job(sibling);
  const first = reminder(before.source, schedule.basis);
  const second = { ...reminder(other.source), text: sibling, at: later };
  await say("第一件" + when, plan({ life: [first, second] }), commit(), finish());
  await say("第一件" + when, plan({ life: [first], work: { ref: f.a.key, message: when } }), commit(), finish());
  assert.deepEqual(job(), before);
  assert.deepEqual(job(sibling), other);
  const interrupted = await send("第一件" + when, [plan({ life: [first] }), () => {
    f.assistant.controlWork(owner.id, { op: "pause", ...before.source });
    return commit();
  }]);
  assert.equal(interrupted.role, "user");
  f.restart();
  assert.equal(job().state, "paused");
  assert.deepEqual(job().conditions, []);
  assert.deepEqual(f.assistant.state().affairs, []);
});

test("an extra condition cannot change a bound clock, even if its old basis is retained", async t => {
  const { f, say, job, rejected } = setup(t);
  await say(title + when, update({ ...entry(title, [when]), schedule }), finish());
  const old = job(), first = { item: old.conditions[0]!.item, authored: when };
  let refused = false;
  await say("明天再去。", update({ ...entry(title, ["明天"], old.source), retireConditions: [],
    schedule: { at: "2026-04-02T16:00", basis: [first, { authored: "明天" }] } }), r => {
    assert.equal(rejected(r).schedule.at, at);
    refused = true;
    return finish();
  });
  assert.ok(refused);
  f.restart();
  assert.deepEqual(job(), old);
  await say("先别按以前的办。", submit(old.source), commit(), finish());
  assert.deepEqual(f.assistant.state().affairs, []);
});

test("a ticket cannot move a bound date, retiring only the date preserves the owner's clock", async t => {
  const { f, say, job, rejected, result } = setup(t);
  const date = "今天", tomorrow = "明天", ticket = "带上红票", next = "2026-04-02T15:00";
  await say(title + "，" + date + when, update({ ...entry(title, [date, when]),
    schedule: { at, basis: [{ authored: date }, { authored: when }] } }), finish());
  const prior = job();
  const item = prior.conditions[0]!.item;
  const clock = { item, authored: when };
  const basis = [{ item, authored: date }, clock];
  // Even a second update cannot make an unrelated supplement into an
  // authority to reschedule by first attaching it to the existing slot.
  await say(ticket, update({ ...entry(title, [ticket], prior.source), retireConditions: [],
    schedule: { at: next, basis: [...basis, { authored: ticket }] } }), req => {
    assert.deepEqual(rejected(req).schedule, { at, basis });
    return update({ ...entry(title, [ticket], prior.source), retireConditions: [] });
  }, req => {
    assert.deepEqual(result(req).pending[0].parts[0].schedule, { at, basis });
    return finish();
  });
  f.restart();
  const active = job();
  assert.deepEqual(active.schedule, prior.schedule);
  await say("今天改到明天，时间照旧。", update({ ...entry(title, [tomorrow], active.source),
    retireConditions: [{ item, authored: date, basis: "今天改到明天" }],
    schedule: { at: next, basis: [clock, { authored: tomorrow }] } }), finish());
  f.restart();
  const moved = job();
  assert.deepEqual(moved.conditions.map(c => c.authored), [when, ticket, tomorrow]);
  assert.deepEqual(moved.schedule, { at: next, dueAt: due + 86_400_000,
    basis: [clock, { item: moved.conditions.at(-1)!.item, authored: tomorrow }] });
  await say("核对旧的。", submit(moved.source), commit(), finish());
  assert.deepEqual(f.assistant.state().affairs, []);
  await say("按改好的办。", plan({ life: [{ ...reminder(moved.source), at: next, resume: "按改好的办。" }] }), commit(), finish());
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [due + 86_400_000]);
});

test("after an unsuccessful write a past date must not roll forward on retry", async t => {
  const { f, say, job, startWork, rejected } = setup(t);
  await startWork();
  const before = job();
  const soon = "八点零一分", local = "2026-04-01T08:01", tomorrow = "2026-04-02T08:01";
  const attempt = (source: unknown, at: string, authored?: string) =>
    plan({ life: [{ ...reminder(source, authored ? [{ authored }] : undefined), at }] });
  const write = f.store.putSetting.bind(f.store);
  const fault = t.mock.method(f.store, "putSetting", (key: string, value: unknown) => {
    if (key === "affairs") throw new Error("synthetic write fault");
    write(key, value);
  });
  await say("今天" + soon + "办。", attempt(before.source, local, soon), commit(), finish());
  fault.mock.restore();
  const failed = job();
  assert.equal(failed.state, "open");
  assert.equal(failed.receipts, undefined);
  const item = failed.conditions.find(c => c.authored === soon)!.item;
  assert.deepEqual(failed.schedule, { at: local, dueAt: start + 60_000, basis: [{ item, authored: soon }] });
  await f.advance(61_000);
  f.restart();
  await say("重试刚才的。", attempt(failed.source, local), commit(), finish());
  await say("时间过了吗？", attempt(failed.source, tomorrow), req => {
    assert.equal(rejected(req).schedule.at, local);
    return finish();
  });
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.deepEqual(job(), failed);
  const choice = "明天同一时间";
  await say("那就改为" + choice + "。", update({ ...entry(title, [choice], failed.source),
    retireConditions: [{ item, authored: soon, basis: "改为明天同一时间" }],
    schedule: { at: tomorrow, basis: [{ authored: choice }] } }),
  () => attempt(job().source, tomorrow), commit(), finish());
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [start + 60_000 + 86_400_000]);
});

test("withdrawal survives restart, unrelated older words cannot substitute for the missing clock", async t => {
  const { f, say, job, rejected } = setup(t);
  await say(title + when + "，" + detail, update({ ...entry(title, [when, detail]), schedule }), finish());
  const old = job(), item = old.conditions[0]!.item;
  await say("撤回三点，具体时间再说。", update({ ...entry(title, [], old.source),
    retireConditions: [{ item, authored: when, basis: "撤回三点" }] }), finish());
  f.restart();
  const waiting = job();
  const retained = { item, authored: detail };
  let refused = false;
  await say("按原来的？", update({ ...entry(title, [], waiting.source), schedule: { at, basis: [retained] } }), r => {
    const feedback = rejected(r);
    assert.deepEqual(feedback.active, [retained]);
    assert.equal(feedback.schedule, "review");
    assert.doesNotMatch(JSON.stringify(feedback), /下午三点/);
    refused = true;
    return finish();
  });
  assert.ok(refused);
  assert.deepEqual(job(), waiting);
  const answer = await say("定在下午四点。", update({ ...entry(title, ["下午四点"], waiting.source),
    retireConditions: [], schedule: { at: later, basis: [{ authored: "下午四点" }] } }),
  () => plan({ life: [{ ...reminder(job().source), at: later }] }), commit(), finish());
  assert.match(answer, /提醒已记录.*16:00/);
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.dueAt), [due + 3_600_000]);
});

test("countdown evidence binds duration, starts at the actual tool call and cannot become a timed todo", async t => {
  const { f, say, job, rejected } = setup(t);
  const delay = "半分钟后", at = { in_minutes: 0.5 };
  await say(title + "，等会让你开始时，" + delay + "提醒我。", update({ ...entry(title, [delay]),
    schedule: { at, basis: [{ authored: delay }] } }), finish());
  const original = job(), source = original.source;
  await f.advance(182_741);
  f.restart();
  const timer = (in_minutes: number) => tool("set_reminder", { text: title, source, in_minutes });
  const stopped = await say("先核对。", timer(1), r => {
    assert.deepEqual(rejected(r).schedule.at, at);
    return plan({ life: [{ ...reminder(source), op: "todo" }] });
  }, r => { rejected(r); return finish(); });
  assert.doesNotMatch(stopped, /已记录/);
  assert.deepEqual(job(), original);
  await say("开始吧。", tool("set_reminder", { text: title, source, in_minutes: 0.5, resume: "开始吧。" }), finish());
  const receipt = job();
  assert.equal(receipt.state, "completed");
  const dueAt = f.now + 30_000;
  assert.deepEqual(receipt.schedule, { at, dueAt, basis: [{ item: original.conditions[0]!.item, authored: delay }] });
  assert.deepEqual(f.assistant.state().affairs!.map(entry => entry.dueAt), [dueAt]);
});

test("an untimed todo and a new appointment need no invented time binding", async t => {
  const { f, say, startWork, job } = setup(t);
  await startWork();
  const other = "买面包";
  await say("旧的只记待办，另加" + other + "，" + when + "提醒。", plan({ life: [
    { op: "todo", text: title, source: job().source },
    { op: "reminder", text: other, source: "new", at },
  ] }), commit(), finish());
  assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.kind, a.dueAt]), [
    [title, "todo", undefined], [other, "reminder", due],
  ]);
});
