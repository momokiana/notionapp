import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { owner, workspace } from "./event-fixture.ts";
import { commit, finish, plan, tool } from "./commitment-fixture.ts";
import { additionFor } from "./appointment-choice-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const original = "归还画夹", middle = "寄出搪瓷杯", latest = "冲洗砚台", next = "清点工具";
const at = "2026-04-01T15:00";
const reading = (target: string, version: number) => tool("read_execution", { target, version });
const add = (text: string, timer = false, fields: Record<string, unknown> = {}) => timer
  ? tool("set_reminder", { text, in_minutes: 120, source: "new", ...fields })
  : plan({ life: [{ op: "reminder", text, at, source: "new", ...fields }] });
const edit = (target: string, version: number, text: string) => plan({ life: [{ op: "edit", target, version, text }] });
type Step = LlmResult | ((req: LlmRequest) => LlmResult | Promise<LlmResult>);

function response(req: LlmRequest, rejected = false) {
  const content = req.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
  assert.equal(!!content[0].is_error, rejected, content[0].content);
  return JSON.parse(content[0].content);
}

function listId(req: LlmRequest) {
  const summary = listedMaterials(req)[0]!;
  assert.ok("list" in summary && typeof summary.list === "string");
  return summary.list;
}

async function setup(t: TestContext, rename = true) {
  const queue: Step[] = [];
  const f = workspace(t, async req => {
    const step = queue.shift();
    assert.ok(step, "unexpected model call");
    return typeof step === "function" ? step(req) : step;
  });
  const say = async (text: string, ...steps: Step[]) => {
    queue.push(...steps);
    f.assistant.say(text, owner);
    await setImmediate();
    const answer = f.assistant.state().items.at(-1)!;
    assert.equal(queue.length, 0, answer.text);
    assert.equal(answer.role, "assistant");
    return answer.text;
  };
  const entries = () => f.assistant.state().affairs!;
  await say("下午三点提醒我" + original, add(original), commit(), finish());
  const target = entries()[0]!.id;
  if (rename) {
    await say("换成" + middle, reading(target, 1), edit(target, 1, middle), commit(), finish());
    await say("又改成" + latest, reading(target, 2), edit(target, 2, latest), commit(), finish());
    assert.deepEqual(entries().map(a => [a.id, a.version, a.text]), [[target, 3, latest]]);
  }
  f.restart();
  return { f, say, entries, target };
}

for (const op of ["edit", "reschedule"]) {
  test("a changed clock must match the selected measurement on the original row · " + op, async t => {
    const { f, say, entries, target } = await setup(t);
    const before = entries();
    const change = (at: string, ...quotes: string[]) => plan({ life: [{
      op, target, version: 3, at: "2026-04-01T" + at, ...(op === "edit" && { text: next }),
      basis: quotes.map(authored => ({ authored })),
    }] });
    const question = "只核对" + next + "，下午五点，原定下午三点，再推迟十分钟？";
    for (const step of [change("16:00", "下午五点", "五点", "五点"), change("16:00", "下午五点", "下午三点"),
      change("16:00", "只核对"), change("15:05", "推迟十分钟")]) {
      await say(question, reading(target, 3), step, req => {
        assert.equal(response(req, true).code, "appointment_time_required");
        return finish();
      });
      assert.deepEqual(entries(), before);
    }
    f.restart();
    await say("改成" + next + "，再推迟十分钟。", reading(target, 3), change("15:05", "推迟十分钟"), req => {
      assert.equal(response(req, true).code, "appointment_time_required");
      return change("15:10", "推迟十分钟");
    }, commit(), finish());
    assert.deepEqual(entries().map(e => [e.id, e.text, e.version, e.dueAt]), [
      [target, op === "edit" ? next : latest, 4, before[0]!.dueAt! + 600_000],
    ]);
  });
}

for (const step of ["create", "edit", "list", "cancel"]) {
  test("a snapshot without inspection cannot start a second clock after a restart · " + step, async t => {
    const { f, say, entries, target } = await setup(t, step === "edit");
    if (step === "list") await say("看看提醒清单。", tool("list_reminders"), req =>
      tool("finish_turn", { materials: [listId(req)] }));
    if (step === "cancel") await say("这件取消。", reading(target, 1),
      plan({ life: [{ op: "cancel", target, version: 1 }] }), commit(), finish());
    f.restart();
    const before = entries();
    const text = step === "cancel" ? original : next;
    const raw = step === "cancel" ? "以前的" + text + "不是已经取消了吗？只核对。" : "刚才那件改成" + text + "，下午三点。";
    await say(raw, req => add(text, false, { addition: additionFor(req, "reminder", raw) }), req => {
      assert.deepEqual(response(req, true).retain, [{ target, version: before[0]!.version }]);
      return finish();
    });
    assert.equal(response(f.history.at(-1)!, true).code, "appointment_choice_required");
    assert.deepEqual(entries(), before);
  });
}

test("a published list longer than one plan can be retained, only after reading its exact pages", async t => {
  const { f, say, entries } = await setup(t, false);
  for (let i = 0; i < 26; i++) await f.assistant.manage({ op: "create", kind: "reminder",
    text: "旧事" + i, dueAt: f.now + (80 + i) * 60000 });
  const published = await say("把所有提醒列出来。", tool("list_reminders"), req =>
    tool("finish_turn", { materials: [listId(req)] }));
  assert.match(published, /共 27 条/);
  const before = entries();
  f.restart();
  const request = "原来的留着，另加清点工具，下午三点。";
  let page = "", stale = "";
  const proposing = (req: LlmRequest, retain?: string) => add(next, false, {
    addition: additionFor(req, "reminder", request), ...(retain && { retain }),
  });
  await say(request, req => proposing(req), req => {
    const { compare, count } = response(req, true);
    assert.equal(count, 27);
    page = compare.target;
    return tool("read_execution", compare);
  }, req => {
    const body = response(req);
    assert.equal(body.rows.length, 12);
    assert.equal(body.retain, undefined);
    return proposing(req, page);
  }, req => tool("read_execution", response(req, true).compare),
  req => tool("read_execution", response(req).next), req => tool("read_execution", response(req).next),
  req => {
    const final = response(req);
    assert.equal(final.rows.length, 3);
    assert.equal(final.next, undefined);
    stale = final.retain;
    return proposing(req, final.retain);
  }, commit(), finish());
  assert.ok(stale);
  assert.equal(entries().length, 28);
  assert.deepEqual(entries().slice(0, 27), before);
  const more = "再添一条下午三点看展览。";
  await say(more, req => add("看展览", false, { addition: additionFor(req, "reminder", more), retain: stale }), finish());
  assert.equal(response(f.history.at(-1)!, true).code, "appointment_choice_required");
  assert.equal(entries().length, 28);
});

for (const op of ["pause", "reschedule", "cancel", "done", "resume"]) {
  test("controls require an inspected current id and version after restart · " + op, async t => {
    const { f, entries, say, target } = await setup(t);
    if (op === "resume") await f.assistant.manage({ op: "pause", id: target });
    const before = entries();
    const version = before[0]!.version!;
    const change = (id: string, v?: number) => plan({ life: [{ op, target: id, version: v,
      ...(op === "reschedule" && { at: "2026-04-01T16:00", basis: [{ authored: "下午四点" }] }) }] });
    for (const attempt of [change(target), change(latest), change(latest, version), change(target, 1), change(target, version)]) {
      await say("之前那件早就不要了吧，先别碰现在这条。", attempt, commit(), finish());
      assert.deepEqual(entries(), before);
    }
    await say("先查一下" + latest, reading(target, version), finish());
    await say("看看它", change(target, version), commit(), finish());
    assert.deepEqual(entries(), before);
    await say("把" + latest + "这条按说好的调整一下" + (op === "reschedule" ? "，下午四点" : ""), reading(target, version), change(target, version), commit(), finish());
    assert.equal(entries()[0]!.id, target);
    assert.equal(entries()[0]!.version, version + 1);
    assert.equal(entries()[0]!.state, op === "done" ? "done" : op === "cancel" ? "cancelled" :
      op === "pause" ? "paused" : "waiting");
    assert.deepEqual([f.reads, f.submissions], [[], []]);
  });
}

for (const timer of [false, true]) {
  test("an old or current name requires retaining the actual row even with a fresh independent addition · timer " + timer, async t => {
    const { f, say, entries, target } = await setup(t);
    const before = entries();
    for (const title of [original, middle, latest]) {
      const request = "之前的" + title + "不是早就改掉了吗？先别按原来的办。";
      // Even a completely valid independent-addition snapshot cannot
      // stand in for the read when a specific title has been mentioned.
      await say(request, req => add(title, timer, { addition: additionFor(req, "reminder", request),
        ...(!timer && { at: "2026-04-01T18:00" }) }), finish());
      const res = response(f.history.at(-1)!, true);
      assert.equal(res.code, "appointment_choice_required");
      assert.deepEqual(res.retain, [{ target, version: 3 }]);
      assert.deepEqual(entries(), before);
    }
    const request = "保留现在的，另加一次" + middle;
    const retain = [{ target, version: 3 }];
    await say(request, add(middle, timer, { retain }), finish());
    assert.deepEqual(entries(), before);
    await say(request, reading(target, 3), add(middle, timer, { retain }), finish());
    assert.equal(response(f.history.at(-1)!, true).code, "appointment_choice_required");
    assert.deepEqual(entries(), before);
    const separate = await say(request, reading(target, 3), req => add(middle, timer, { retain,
      addition: additionFor(req, "reminder", request) }), ...(timer ? [] : [commit()]), finish());
    assert.match(separate, /这是另加的一条/);
    assert.deepEqual(entries().map(a => a.text), [latest, middle]);
    assert.deepEqual(entries()[0], before[0]);
  });

  test("a title-free correction can be repaired in this turn without creating a second item · timer " + timer, async t => {
    const { f, say, entries, target } = await setup(t);
    const before = entries();
    const answer = await say("刚才那个提醒别照旧，改成清点工具。", add(next, timer), req => {
      const feedback = response(req, true);
      assert.deepEqual(feedback.retain, [{ target, version: 3 }]);
      assert.deepEqual(entries(), before);
      return reading(target, 3);
    }, req => {
      const row = response(req);
      assert.equal(row.body, latest);
      return edit(row.target, row.version, next);
    }, commit(), finish());
    assert.deepEqual(entries().map(a => [a.id, a.version, a.text]), [[target, 4, next]]);
    assert.match(answer, /清点工具.*已更新/);
    assert.doesNotMatch(answer, /另加/);
    assert.equal(f.assistant.state(owner.id).works!.length, 1);
  });
}

for (const path of ["same turn", "retry", "timer", "restart"]) {
  test("a pending source never proves an independent schedule · " + path, async t => {
    const { f, say, entries, target } = await setup(t, false);
    const before = entries();
    const part = { purpose: "life", text: middle, source: "new", conditions: ["下午五点"] };
    const amendment = tool("update_work", { parts: [part] });
    const request = "刚才那件别照旧，改成寄出搪瓷杯，下午五点。";
    const timer = path === "timer";
    await say(request, ...(path === "same turn" ? [] : [add(middle)]), amendment, finish());
    assert.equal(response(f.history.at(-1)!, true).code, "appointment_choice_required");
    assert.deepEqual(entries(), before);
    assert.equal(f.assistant.state(owner.id).works!.some(w => w.title === middle), false);
    // Starting an independent, incomplete task must not authorize a later
    // addition to the agenda, even in the very same turn.
    const more = "之前的保留，另记一件寄出搪瓷杯，下午五点。";
    const independent = (req: LlmRequest) => tool("update_work", { parts: [
      { ...part, addition: additionFor(req, "pending", more), retain: [{ target, version: 1 }] },
    ] });
    if (path === "restart") {
      const saved = await say(more, reading(target, 1), independent, finish());
      assert.match(saved, /另记了一项待补委托.*寄出搪瓷杯/);
      assert.doesNotMatch(saved, /委托内容已更新/);
      f.restart();
      const { id, version } = f.assistant.state(owner.id).works!.find(w => w.title === middle)!;
      await say("按刚才改过的办。", add(middle, false, { source: { id, version } }), finish());
    } else {
      await say(more, ...(path === "same turn" ? [] : [add(middle)]), reading(target, 1), independent,
        req => add(middle, timer, { source: response(req).changes[0].source }), finish());
    }
    const refusal = response(f.history.at(-1)!, true);
    assert.equal(refusal.code, "appointment_choice_required");
    assert.deepEqual(entries(), before);
    assert.equal(f.assistant.state(owner.id).works!.find(w => w.title === middle)!.state, "open");
  });
}

test("independent additions use only this turn's matching projection and owner words", async t => {
  const { f, say, entries, target } = await setup(t);
  const retain = [{ target, version: 3 }];
  const before = entries();
  const request = "还有一件，三点提醒我清点工具。";
  let prior: unknown;
  await say(request, req => {
    prior = additionFor(req, "reminder", request);
    return finish();
  });
  await say(request, reading(target, 3), add(next, false, { addition: prior, retain }), commit(), finish());
  assert.deepEqual(entries(), before);
  await say("> 请单独清点工具\n\n" + request,
    reading(target, 3), req => add(next, true, { addition: additionFor(req, "reminder", "请单独清点工具"), retain }), finish());
  assert.deepEqual(entries(), before);
  const start = f.history.length;
  await say(request, reading(target, 3), req => add(next, false, { addition: additionFor(req, "reminder", request), retain }), commit(), finish());
  assert.equal(f.history.length - start, 4);
  assert.deepEqual(entries().map(a => a.text), [latest, next]);
});

test("a changed version cannot reuse the preflight addition even after returning to the same state", async t => {
  const { f, say, entries, target } = await setup(t);
  const request = "另加一件，三点提醒我清点工具。";
  await say(request, reading(target, 3), req => add(next, false, { addition: additionFor(req, "reminder", request),
    retain: [{ target, version: 3 }] }),
    async req => {
      assert.match(JSON.stringify(req.messages.at(-1)), /已核对并暂存/);
      await f.assistant.manage({ op: "pause", id: target });
      await f.assistant.manage({ op: "resume", id: target });
      return commit();
    }, finish());
  assert.deepEqual(entries().map(a => [a.id, a.text, a.version]), [[target, latest, 5]]);
});

test("a newly read row invalidates an earlier unrelated proposal, preserving a coherent retain decision", async t => {
  const { f, say, entries, target } = await setup(t);
  await f.assistant.manage({ op: "create", kind: "reminder", text: "放好铅笔", dueAt: f.now + 600000 });
  const before = entries();
  const request = "另加清点工具，三点。";
  await say(request, reading(target, 3), req => add(next, false, { addition: additionFor(req, "reminder", request),
    retain: [{ target, version: 3 }] }), req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /已核对并暂存/);
    return reading(before[1]!.id, 1);
  }, commit(), finish());
  assert.deepEqual(entries(), before);
});

for (const op of ["cancel", "done"] as const) {
  test("the retired name of a closed row cannot be revived by an implicit addition · " + op, async t => {
    const { f, say, entries, target } = await setup(t);
    await f.assistant.manage({ op, id: target });
    f.restart();
    const before = entries();
    await say("原来归还画夹那件改过了，别再办。", add(original), commit(), finish());
    await say("寄出搪瓷杯那件改过了，别再办。", add(middle, true), finish());
    assert.deepEqual(entries(), before);
    const retain = [{ target, version: 4 }];
    await say("上回改掉的归还画夹，这回另定下午三点。", reading(target, 4), add(original, false, { retain }), commit(), finish());
    assert.deepEqual(entries().filter(a => a.id === target), before);
    assert.deepEqual(entries().filter(a => a.id !== target).map(a => [a.text, a.state]), [[original, "waiting"]]);
  });
}

test("renames made before saving remain protected after the reminder itself is edited", async t => {
  const { f, say, entries, target } = await setup(t, false);
  await f.assistant.manage({ op: "cancel", id: target });
  const deferred = (text: string, source?: { id: string; version: number }) => tool("ask_owner", {
    need: "defer", parts: [{ purpose: "life", text, source, conditions: [] }],
  });
  await say("先记下买面包", deferred("买面包"));
  const pending = () => {
    const { id, version } = f.assistant.state(owner.id).works!.find(w => w.state === "open")!;
    return { id, version };
  };
  await say("换成取快递", deferred("取快递", pending()));
  await say("下午三点", add("取快递", false, { source: pending(), basis: [{ authored: "下午三点" }] }), commit(), finish());
  const saved = entries().find(e => e.text === "取快递")!;
  await say("还是换成去买药盒吧", reading(saved.id, 1), edit(saved.id, 1, "去买药盒"), commit(), finish());
  f.restart();
  const before = entries();
  const request = "买面包那条是不是改掉了？";
  await say(request, req => add("买面包", true, { addition: additionFor(req, "reminder", request) }), finish());
  assert.deepEqual(response(f.history.at(-1)!, true).retain, [{ target: saved.id, version: 2 }]);
  assert.deepEqual(entries(), before);
});
