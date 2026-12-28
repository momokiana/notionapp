import assert from "node:assert/strict";
import test from "node:test";
import { commit, finish, fixture, plan, stamp, time, tool, viewer } from "./commitment-fixture.ts";
import { amendedIn, choiceFor, replaceIn } from "./work-choice-fixture.ts";
import type { LlmRequest } from "../src/assistant/llm.ts";

const original = "洗窗帘";
const amended = "洗床单";
const ask = (text: string, source?: unknown) => tool("ask_owner", {
  need: "time", focus: text, parts: [{ purpose: "life", text, source }],
});
const amendment = original + "取消，改成" + amended + "。";

for (const decision of ["replace", "separate", "stop"] as const) {
  test("new cannot dispose of another quoted version in the same turn · " + decision, async t => {
    const f = fixture(t, []);
    const sibling = "寄包裹";
    const part = (text: string, source?: unknown) => ({ text, purpose: "life", source });
    f.enqueue(tool("ask_owner", { mode: "new", need: "times", parts: [part(original), part(sibling)] }));
    await f.send("提醒我洗窗帘和寄包裹，时间以后说。");
    const [old, other] = f.assistant.state(viewer.id).works!;
    const add = (source: unknown) => tool("ask_owner", { need: "time", mode: "new", parts: [part(amended, source)] });
    let seen = false;
    f.enqueue(add("new"), req => {
      const row = choiceFor(req, amended);
      assert.deepEqual(row.options.map(o => o.text), [original, sibling]);
      assert.deepEqual(row.create?.new, row.options.map(o => o.source));
      assert.equal(row.options[0]!.source.id, old!.id);
      assert.equal(row.options[0]!.source.version, old!.version);
      assert.deepEqual(row.options[1]!.source, { id: other!.id, version: other!.version });
      assert.deepEqual(f.assistant.state().affairs, []);
      seen = true;
      return decision === "stop" ? finish() : decision === "replace"
        ? ask(amended, row.options[0]!.source) : add({ ...row.create, request: original + "留着，另外加一件" + amended });
    });
    await f.send(decision === "separate" ? original + "留着，另外加一件" + amended + "。" : amendment);
    assert.ok(seen);
    const after = f.assistant.state(viewer.id).works!;
    assert.deepEqual(after.find(w => w.id === other!.id), other);
    assert.equal(after.length, decision === "separate" ? 3 : 2);
    if (decision === "stop") {
      const held = after.find(w => w.id === old!.id)!;
      const source = { id: held.id, version: held.version };
      f.enqueue(plan({ life: [{ op: "reminder", text: original, at: time(16), source }] }), finish());
      await f.send("先看看剩下的。");
      assert.deepEqual(f.assistant.state().affairs, []);
    } else {
      const added = after.find(w => w.title === amended)!;
      assert.equal(added.id === old!.id, decision === "replace");
      assert.equal(after.some(w => w.title === original), decision === "separate");
      const source = { id: added.id, version: added.version };
      await f.schedule("刚说的那件就下午三点吧。", { life: [{
        op: "reminder", text: amended, at: time(15), source, basis: [{ authored: "下午三点" }],
      }] });
      assert.deepEqual(f.assistant.state().affairs!.map(e => [e.text, e.dueAt]), [[amended, stamp(15)]]);
    }
    assert.equal(f.pending(), 0);
    assert.deepEqual([f.sends, f.reads], [[], []]);
  });
}

for (const route of ["immediate", "plan"] as const) {
  test("a cancelled title can be discussed and only an explicit rebuild creates a fresh reminder · " + route, async t => {
    const f = fixture(t, []);
    f.enqueue(ask(original));
    await f.send("回头提醒我" + original);
    const old = f.assistant.state(viewer.id).works![0]!;
    f.assistant.controlWork(viewer.id, { op: "cancel", id: old.id, version: old.version });
    const create = (source?: unknown) => route === "immediate"
      ? tool("set_reminder", { text: original, in_minutes: 60, source })
      : plan({ life: [{ op: "reminder", at: time(10), text: original, source }] });
    let blocked = 0;
    for (const source of [undefined, "new"]) {
      f.enqueue(create(source), req => {
        const issue = choiceFor(req, original);
        assert.equal(issue.cancelled, true);
        assert.equal(issue.create?.new[0]!.id, old.id);
        assert.deepEqual(issue.options, []);
        blocked++;
        return finish();
      });
      await f.send("我说的是先不提醒我" + original + "。");
      assert.deepEqual(f.assistant.state().affairs, []);
    }
    assert.equal(blocked, 2);
    f.enqueue(create("new"), req => create(choiceFor(req, original).create),
      ...(route === "plan" ? [commit()] : []), finish());
    await f.send("现在重新安排，一小时后提醒我" + original + "。");
    const state = f.assistant.state(viewer.id);
    assert.deepEqual(state.affairs!.map(a => [a.text, a.dueAt]), [[original, stamp(10)]]);
    assert.equal(state.works!.length, 2);
    assert.equal(state.works!.find(w => w.id === old.id)!.state, "cancelled");
    assert.equal(state.works!.find(w => w.id !== old.id)!.state, "completed");
    assert.equal(f.pending(), 0);
    assert.deepEqual([f.sends, f.reads], [[], []]);
  });
}

for (const strategy of ["question", "timer", "timer to plan", "new"] as const) {
  test("same Astra receives a missing choice before any effect and resolves it · " + strategy, async t => {
    const f = fixture(t, []);
    f.enqueue(ask(original));
    await f.send("记得叫我" + original + "。");
    const before = f.assistant.state(viewer.id).works![0]!;
    const adding = strategy === "new";
    const text = adding ? "买口罩" : amended;
    const timer = strategy.startsWith("timer");
    const set = (source?: unknown) => tool("set_reminder", { text, in_minutes: 60, source });
    f.enqueue(timer ? set() : ask(text), req => {
      const held = f.assistant.state(viewer.id);
      assert.deepEqual(held.affairs, []);
      assert.deepEqual(held.works!.map(w => [w.id, w.title]), [[before.id, original]]);
      const source = replaceIn(req, original, text);
      assert.ok(source.id === before.id && source.version > before.version);
      assert.equal(choiceFor(req, text).canAdd, true);
      if (timer) return tool("update_work", { parts: [{
        purpose: "life", text, source, conditions: ["一小时后"], retireConditions: [],
        schedule: { at: time(10), basis: [{ authored: "一小时后" }] },
      }] });
      return adding ? ask(text, { ...choiceFor(req, text).create, request: "顺便再提醒我买口罩" }) : tool("ask_owner", {
        need: "time", focus: text, parts: [{ purpose: "life", text, source, conditions: [] }],
      });
    }, ...(timer ? [(req: LlmRequest) => {
      const source = amendedIn(req, original, text);
      assert.equal(source.id, before.id);
      return strategy === "timer" ? set(source) : plan({ life: [{ text, source, op: "reminder", at: time(10) }] });
    }] : []), ...(strategy === "timer to plan" ? [commit()] : []), ...(timer ? [finish()] : []));
    const reply = await f.send(adding ? "顺便再提醒我买口罩。" : amendment + (timer ? "一小时后。" : ""));
    assert.doesNotMatch(reply.text, /无法唯一核对|source|没有办理|未能完成/);
    if (!timer) {
      assert.equal(reply.text, "「" + text + "」想定在几点？");
      f.enqueue(req => {
        const groups: { parts: { text: string; source: unknown }[] }[] =
          JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
        const selected = groups.flatMap(g => g.parts).filter(p => p.text === text);
        assert.equal(selected.length, 1);
        return plan({ life: [{ op: "reminder", text, at: time(14), source: selected[0]!.source,
          basis: [{ authored: "下午两点" }] }] });
      }, commit(), finish());
      await f.send("下午两点。");
    }
    const current = f.assistant.state(viewer.id);
    assert.deepEqual(current.affairs!.map(a => [a.text, a.dueAt]), [[text, stamp(timer ? 10 : 14)]]);
    assert.deepEqual(current.works!.filter(w => w.state === "open").map(w => w.title), adding ? [original] : []);
    assert.equal(current.works!.find(w => w.id === before.id)!.title, adding ? original : text);
    assert.equal(f.pending(), 0);
    assert.deepEqual([f.sends, f.reads], [[], []]);
  });
}

test("an interrupted correction cannot turn into an extra reminder even with a later current group and source", async t => {
  const f = fixture(t, []);
  f.enqueue(ask(original));
  await f.send("记得叫我洗窗帘。");
  f.enqueue(ask(amended), () => { throw Error("interrupted"); });
  await f.send(amendment);
  const held = f.assistant.state(viewer.id).works![0]!;
  const source = { id: held.id, version: held.version };
  for (const text of [original, amended]) {
    f.enqueue(req => {
      const [group] = JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
      assert.equal(group.parts[0].unresolved[0].text, amended);
      return plan({ continuation: group.id, life: [{ op: "reminder", text, at: time(15),
        ...(text === original ? { source } : {}) }] });
    }, req => {
      assert.equal(replaceIn(req, original, amended).id, held.id);
      return finish();
    });
    await f.send("还剩下什么？");
    assert.deepEqual(f.assistant.state().affairs, []);
  }
  f.enqueue(plan({ life: [{ op: "reminder", text: amended, source, at: time(14) }] }), req => {
    const content = req.messages.at(-1)!.content;
    assert.ok(Array.isArray(content) && content[0]?.type === "tool_result" && content[0].is_error);
    assert.equal(JSON.parse(content[0].content).code, "work_amendment_required");
    assert.deepEqual(f.assistant.state().affairs, []);
    return tool("update_work", { parts: [{ purpose: "life", text: amended, source, conditions: ["下午两点"],
      retireConditions: [], schedule: { at: time(14), basis: [{ authored: "下午两点" }] } }] });
  }, () => {
    const { id, version } = f.assistant.state(viewer.id).works![0]!;
    assert.equal(id, held.id);
    assert.ok(version > source.version);
    return plan({ life: [{ op: "reminder", text: amended, source: { id, version }, at: time(14) }] });
  }, commit(), finish());
  await f.send("改过的那件下午两点。");
  await f.schedule("还有呢？", { life: [{ op: "reminder", text: original, at: time(15) }] });
  assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]), [[amended, stamp(14)]]);
  assert.equal(f.pending(), 0);
});

test("an omitted change to a message follows only the revised wording into a draft", async t => {
  const f = fixture(t);
  const old = "先留一台蓝色手柄。";
  const next = "只留黑色的，不要蓝色。";
  const message = (text: string, source?: unknown) => tool("ask_owner", {
    need: "recipient", parts: [{ purpose: "message", text, recipients: [f.agent.key], source }],
  });
  f.enqueue(message(old));
  await f.send("替我传句话，" + old);
  f.enqueue(message(next), req => message(next, replaceIn(req, old, next)));
  await f.send("蓝色那句作废，改成“" + next + "”");
  await f.schedule("给档案。", { work: { ref: f.agent.key, message: next } });
  await f.schedule("接下来呢？", { work: { ref: f.agent.key, message: old } });
  assert.deepEqual(f.assistant.state(viewer.id).works!.map(w => [w.title, w.state]), [[next, "completed"]]);
  assert.equal(f.draft()?.text, next);
  assert.equal(f.draft()?.state, "pending");
  assert.deepEqual([f.reads, f.sends], [[f.agent.key], []]);
  assert.equal(f.pending(), 0);
});
