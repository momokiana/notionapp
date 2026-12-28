import assert from "node:assert/strict";
import test from "node:test";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { commit, finish, fixture, plan, stamp, time, tool, viewer } from "./commitment-fixture.ts";
import { atOwnerPosition, choiceFor } from "./work-choice-fixture.ts";

const scarf = "去洗衣房取围巾", parcel = "替邻居收快递", tea = "给茶馆买桂花", umbrella = "替邻居带雨伞";
const at = "2026-01-05T19:23";
const life = (text: string, source?: unknown, conditions?: string[]) => ({ purpose: "life", text, source, conditions });
type Source = { id: string; version: number };
type Group = { parts: { source: Source; text: string; state: string; unresolved?: unknown }[] };
const last = (req: LlmRequest, failure = false) => {
  const content = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
  const result = content[0];
  assert.equal(!!result.is_error, failure, result.content);
  return result.content;
};
const find = (pending: Group[], text: string) => {
  const part = pending.flatMap(g => g.parts).find(p => p.text === text);
  assert.ok(part, text);
  return part;
};

for (const terminal of ["finish", "pause", "dismiss"] as const) {
  test("a change of title and a separate time have independent receipts · " + terminal, async t => {
    const f = fixture(t, []);
    const when = "十九点二十三分";
    f.enqueue(tool("ask_owner", { need: "defer", parts: [life(scarf), life(tea)] }));
    await f.send("这两件回头定时间，" + scarf + "和" + tea + "。");
    const rows = f.assistant.state(viewer.id).works!;
    const source = (name: string) => {
      const { id, version } = rows.find(w => w.title === name)!;
      return { id, version };
    };
    f.enqueue(req => tool("update_work", { parts: [
      life(scarf, source(scarf), [when]), { ...life(parcel, source(tea), []), ...atOwnerPosition(req, tea, 2) },
    ] }), req => {
      const { detail, pending } = JSON.parse(last(req));
      const [a, b] = detail.split("\n");
      assert.ok(a.includes(scarf) && a.includes(when) && !a.includes("改为"));
      assert.ok(b.includes("「" + tea + "」改为「" + parcel + "」") && !b.includes(when));
      const part = find(pending, parcel);
      if (terminal === "finish") return finish();
      if (terminal === "pause") return tool("control_work", { ...part.source, op: "pause" });
      return tool("dismiss_request", { target: pending[0].id, source: part.source });
    });
    if (terminal !== "finish") f.enqueue(finish());
    const result = await f.send("第一件" + when + "，第二件改成" + parcel +
      { finish: "，都先记着。", pause: "，第二件暂停。", dismiss: "，算了第二件不要了。" }[terminal]);
    const [first, second, extra] = result.text.split("\n");
    assert.ok(first?.includes(scarf) && first.includes(when) && !first.includes("改为"), result.text);
    assert.ok(second?.includes(parcel) && !second.includes(scarf), result.text);
    assert.equal(extra, undefined);
    assert.match(second!, { finish: /买桂花」改为/, pause: /已暂停/, dismiss: /已放下委托/ }[terminal]);
    assert.equal(result.text.includes(tea), terminal === "finish");
    assert.equal(f.pending(), 0);
    assert.deepEqual(f.assistant.state().affairs, []);
  });
}

test("repair a missing source, pause its sibling, settle the correction and schedule another before ending", async t => {
  const f = fixture(t, []);
  const jobs = [scarf, parcel, tea];
  const shared = "今晚见面前", when = "今晚十九点二十三分";
  f.enqueue(tool("ask_owner", { need: "defer", mode: "new", parts: jobs.map(s => life(s, "new", [shared])) }));
  await f.send(shared + "要提醒我，" + jobs.join("、") + "。时间待定。");
  const before = f.assistant.state(viewer.id).works!;
  const order = (source: Source) => plan({ life: [{
    op: "reminder", text: scarf, at, source, basis: [{ authored: when }],
  }] });
  let old: Source, changed: Source, completed = false;
  f.enqueue(tool("ask_owner", { need: "defer", parts: [life(umbrella)] }), req => {
    const options = choiceFor(req, umbrella).options;
    const sources = new Map(options.map(o => [o.text, o.source]));
    old = sources.get(scarf)!;
    return tool("control_work", { ...sources.get(tea), op: "pause" });
  }, req => {
    const { pending } = JSON.parse(last(req));
    assert.equal(find(pending, tea).state, "paused");
    return order(old);
  }, req => {
    assert.ok(req.tools.some(t => t.name === "update_work"));
    assert.equal(f.assistant.state().affairs?.length, 0);
    const { options } = choiceFor(req, umbrella);
    const held = options.find(o => o.text === parcel)!;
    const position = held.positions?.find(p => p.kind === "owner" && p.index === 2);
    assert.ok(position);
    return tool("update_work", { parts: [
      { ...life(umbrella, held.source, ["时间还是没定"]), position, retireConditions: [] },
      { ...life(scarf, old, [when]), retireConditions: [] },
    ] });
  }, req => {
    const { pending, changes } = JSON.parse(last(req));
    changed = find(pending, scarf).source;
    assert.equal(changed.id, old.id);
    assert.ok(changed.version > old.version);
    assert.equal(changes[0].previous, parcel);
    assert.equal(find(pending, umbrella).source.id, before.find(w => w.title === parcel)?.id);
    assert.ok(!find(pending, tea).unresolved);
    assert.doesNotMatch(JSON.stringify(pending), /收快递/);
    assert.equal(f.assistant.state().affairs!.length, 0);
    return order(old);
  }, req => {
    last(req, true);
    return order(changed);
  }, commit(), req => {
    assert.equal(JSON.parse(last(req)).status, "applied");
    completed = true;
    return finish();
  });
  const answer = await f.send("第二件，改成" + umbrella + "，时间还是没定。最后那件先暂停。围巾想好啦，" + when + "。");
  assert.ok(completed, answer.text);
  assert.equal(answer.replyOrigin, "records");
  assert.match(answer.text, /桂花」已暂停[\s\S]+收快递」改为「替邻居带雨伞」[\s\S]+19:23/);
  assert.doesNotMatch(answer.text, /还在等|想好了|未完成|请核对|[？?]/);
  const state = f.assistant.state(viewer.id);
  assert.deepEqual(state.works!.map(w => [w.title, w.state]), [[scarf, "completed"], [umbrella, "open"], [tea, "paused"]]);
  assert.deepEqual(state.affairs!.map(a => [a.text, a.dueAt]), [[scarf, Date.parse(at + "+08:00")]]);
  assert.equal(f.pending(), 0);
  assert.deepEqual(f.sends, []);
});

test("the work update has a real receipt, invalidates a staged proposal and cannot execute it", async t => {
  const f = fixture(t, []);
  f.enqueue(plan({ life: [{ op: "todo", text: tea }] }), tool("update_work", { parts: [life(scarf, "new")] }),
    commit(), req => {
      assert.match(last(req, true), /没有可提交/);
      return tool("ask_owner", { need: "time", focus: scarf });
    });
  const result = await f.send(tea + "先放一放，" + scarf + "还没定时间。");
  assert.match(result.text, /已新增待补委托[\s\S]+围巾/);
  assert.doesNotMatch(result.text, /委托内容已更新/);
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.deepEqual(f.assistant.state(viewer.id).works!.map(w => w.title), [scarf]);
  assert.equal(f.pending(), 0);
});

test("the version on a reschedule or other control binds its exact id, including after an intervening edit", async t => {
  const f = fixture(t, []);
  await f.schedule(scarf, { life: [{ op: "reminder", text: scarf, at }] });
  const before = f.assistant.state().affairs![0]!;
  const target = before.id;
  const version = before.version ?? 1;
  const move = { op: "reschedule", target, version, at: time(20), basis: [{ authored: "二十点" }] };
  f.enqueue(tool("read_execution", { target, version }), plan({ life: [move] }), commit(), finish());
  const result = await f.send("取围巾这件改到二十点吧。");
  assert.match(result.text, /20:00/);
  const current = f.assistant.state().affairs![0]!;
  assert.equal(current.id, target);
  assert.equal(current.dueAt, stamp(20));
  assert.ok(current.version! > version);
  for (const input of [{ ...move, at: time(21) }, { op: "pause", version, target }, { op: "done", version, target },
    { op: "cancel", target: scarf, version: current.version }, { op: "cancel", target, version: 1.5 }]) {
    f.enqueue(plan({ life: [input] }), commit(), finish());
    await f.send("我想再改一次。");
    assert.deepEqual(f.assistant.state().affairs, [current]);
  }
  f.enqueue(plan({ life: [{ op: "pause", target, version: current.version }] }), commit(), finish());
  await f.send("先暂停。");
  assert.deepEqual(f.assistant.state().affairs, [current]);
  f.enqueue(tool("read_execution", { target, version: current.version }),
    plan({ life: [{ op: "pause", target, version: current.version }] }), commit(), finish());
  await f.send("先暂停。");
  assert.equal(f.assistant.state().affairs![0]!.state, "paused");
  assert.equal(f.pending(), 0);
});
