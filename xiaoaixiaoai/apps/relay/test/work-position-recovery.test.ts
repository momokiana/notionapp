import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { grantTarget, type Agent } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { Permissions } from "../src/assistant/permissions.ts";
import { scheduleTime } from "../src/assistant/personal-schedule.ts";
import { change, type Group } from "../src/assistant/work-book.ts";
import { WorkContext, type WorkSession } from "../src/assistant/work-context.ts";
import { workPositions } from "../src/assistant/work-positions.ts";
import { ownerQuestion } from "../src/assistant/work-question.ts";
import { WorkChoiceRequired } from "../src/assistant/work-sources.ts";

const life = (text: string, source: unknown = "new") => ({ purpose: "life", text, source, conditions: [] });
const first = "下楼拿冰袋", second = "取修好的钟", cup = "寄出搪瓷杯", ink = "冲洗砚台";
const at = (item: string, index: number) => ({ kind: "question", item, index });
function find(turn: WorkSession, text: string) {
  const rows = turn.search().flatMap(g => g.parts).filter(p => p.text === text);
  assert.equal(rows.length, 1, text);
  return rows[0]!;
}

function fixture(t: TestContext, file = ":memory:") {
  const store = new Store(file);
  t.after(() => store.close());
  let clock = 1_000;
  const now = () => clock;
  const agent: Agent = { key: "a", localId: "a", deviceId: "demo", sessionKey: "a-session", source: "runtime",
    harness: "codex", status: "idle", isShell: false, title: "档案", updatedAt: clock };
  const permissions = new Permissions(store, () => [agent], now);
  const grant = () => permissions.change("admin", { op: "grant", target: grantTarget(agent), capabilities: ["read"],
    confirmed: true, previous: permissions.list()[0]?.version ?? null, expiresAt: null });
  const ports = { store, permissions, now, items: () => [], current: () => true, mark() {} };
  let flow = new WorkContext(ports);
  const open = (text: string, id?: string) => {
    const ts = ++clock;
    return flow.open("admin", { id: id ?? "m" + ts, ts, text, role: "user" }, text, permissions.snapshot("read"));
  };
  const read = () => store.listAssistantWork<Group>();
  const show = (split = false) => {
    if (split) for (const text of [second, first]) open(text).amend({ parts: [life(text)] });
    const raw = second + "和" + first;
    const turn = open(raw, "display");
    const current = turn.visible.flatMap(g => g.parts.map(p => p.source));
    const parts = [second, first].map(text => life(text,
      split ? find(turn, text).source : current.length ? { new: current, request: raw } : "new"));
    const req = { need: "times", options: [first, second], parts };
    const render = ownerQuestion(req, raw, { agents: () => [], links: () => [] }, permissions.snapshot("read"));
    assert.equal(turn.ask(req, render), "「" + first + "」和「" + second + "」，分别想定在几点？");
    return { turn, req, render };
  };
  return { open, show, read, grant, permissions, jobs: () => flow.list("admin"),
    restart: () => { clock += 86_400_000; flow = new WorkContext(ports); } };
}

test("an answer setting both times survives a process exit and preserves the reversed question", t => {
  const dir = mkdtempSync(join(tmpdir(), "work-question-"));
  const file = join(dir, "isolated.db");
  const output = execFileSync(process.execPath, ["--input-type=module", "-", file], {
    cwd: fileURLToPath(new URL("../", import.meta.url)), encoding: "utf8",
    input: `
      import { Store } from "./src/store.ts";
      import { WorkContext } from "./src/assistant/work-context.ts";
      import { Permissions } from "./src/assistant/permissions.ts";
      import { ownerQuestion } from "./src/assistant/work-question.ts";
      const store = new Store(process.argv[2]);
      const permissions = new Permissions(store, () => []);
      const book = new WorkContext({ store, permissions, now: () => 100, items: () => [], current: () => true, mark() {} });
      const open = (id, text, ts) => book.open("admin", { role: "user", id, text, ts }, text, new Map());
      const raw = "归还画夹和给兰花浇水，都先记着。";
      const parts = ["归还画夹", "给兰花浇水"].map(text => ({ purpose: "life", text, conditions: [], source: "new" }));
      const req = { need: "times", parts, options: ["给兰花浇水", "归还画夹"] };
      open("order", raw, 10).ask(req, ownerQuestion(req, raw, { agents: () => [], links: () => [] }, new Map()));
      const times = open("times", "第二件下午三点，第一件下午五点，先别设。", 20);
      const previous = times.visible[0].parts;
      times.amend({ parts: previous.map(({ text, source }) =>
        ({ purpose: "life", text, source, conditions: [text === "归还画夹" ? "下午三点" : "下午五点"] })) });
      console.log(JSON.stringify({ pid: process.pid, old: previous.find(p => p.text === "给兰花浇水").source }));
      store.close();
    `,
  });
  const { pid, old } = JSON.parse(output);
  assert.notEqual(pid, process.pid);
  const f = fixture(t, file);
  // Hooks run in registration order. Close the fixture's SQLite handles
  // before removing the directory, as required by Windows.
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const turn = f.open("就刚才问我的第一件改为取柠檬，原时间。");
  const target = find(turn, "给兰花浇水");
  assert.deepEqual(turn.visible[0]!.order?.options, ["给兰花浇水", "归还画夹"]);
  assert.deepEqual(target.question, at("order", 1));
  assert.equal(target.source.id, old.id);
  assert.ok(target.source.version > old.version);
  const edit = (source: unknown) => turn.amend({ parts: [{ ...life("取柠檬", source), position: target.question }] });
  assert.throws(() => edit(old), /变化或失效/);
  assert.equal(edit(target.source).changes[0]!.source.id, old.id);
  assert.deepEqual(find(turn, "取柠檬").conditions.map(c => c.authored), ["下午五点"]);
  assert.deepEqual(find(turn, "归还画夹").conditions.map(c => c.authored), ["下午三点"]);
  assert.deepEqual(find(turn, "归还画夹").question, at("order", 2));
  assert.ok(turn.search().every(g => !g.order));
  assert.doesNotMatch(JSON.stringify(turn.search()), /给兰花浇水/);
});

for (const split of [false, true]) {
  test("a single unlocated edit refined for just one subject cannot free the old sibling · split=" + split, t => {
    const f = fixture(t);
    f.show(split);
    const step = f.open("按你刚才问的两项都改成寄出搪瓷杯，前一个下午三点，后一个下午四点。", "both");
    const unlocated = () => step.amend({ parts: [life(cup)] });
    assert.throws(unlocated, WorkChoiceRequired);
    const before = f.read();
    assert.throws(unlocated, WorkChoiceRequired);
    assert.deepEqual(f.read(), before);
    assert.doesNotMatch(JSON.stringify(step.search()), /coverage/);
    const one = find(step, first), two = find(step, second);
    step.amend({ parts: [{ ...life(cup, one.source), position: one.question, conditions: ["下午三点"] }] });
    f.grant();
    f.restart();
    const check = f.open("先不要照旧办，核对一下。");
    const remaining = find(check, second);
    assert.equal(remaining.source.id, two.source.id);
    assert.deepEqual(remaining.question, at("display", 2));
    assert.deepEqual(remaining.conditions, []);
    assert.deepEqual(remaining.unresolved?.map(a => [a.text, a.item, a.conditions]), [[cup, "both", []]]);
    const plan = check.select();
    plan.claim("life", second, undefined, remaining.source);
    assert.throws(plan.begin, WorkChoiceRequired);
    const next = f.open("后一件也改好，下午四点。");
    next.amend({ parts: [{ ...life(cup, remaining.source), position: remaining.question, conditions: ["下午四点"] }] });
    f.restart();
    const final = f.open("核对两件").visible.flatMap(g => g.parts);
    assert.equal(final.length, 2);
    assert.ok(final.every(p => p.text === cup && !p.unresolved));
    const times = new Map(final.map(p => [p.source.id, p.conditions.map(c => c.authored)]));
    assert.deepEqual(times.get(one.source.id), ["下午三点"]);
    assert.deepEqual(times.get(two.source.id), ["下午四点"]);
  });

  test("the original time distinguishes two otherwise identical held edits · split=" + split, t => {
    const f = fixture(t);
    f.show(split);
    const hold = f.open("两个都改成寄出搪瓷杯，第一件下午三点，第二件下午四点。", "times");
    const times = ["下午三点", "下午四点"];
    assert.throws(() => hold.amend({ parts: times.map(time => ({ ...life(cup), conditions: [time] })) }),
      WorkChoiceRequired);
    f.restart();
    const step = f.open("先改第一件。");
    const one = find(step, first);
    assert.equal(one.unresolved?.length, 2);
    const part = { ...life(cup, one.source), position: one.question };
    assert.throws(() => step.amend({ parts: [part] }), /同样的改动提过多次/);
    step.amend({ parts: [{ ...part, resolves: { item: "times", conditions: ["下午三点"] } }] });
    f.restart();
    const next = f.open("再把第二件改好。");
    const remaining = find(next, second);
    assert.deepEqual(remaining.unresolved?.map(a => a.conditions), [["下午四点"]]);
    const plan = next.select();
    plan.claim("life", second, undefined, remaining.source);
    assert.throws(plan.begin, WorkChoiceRequired);
    next.amend({ parts: [{ ...life(cup, remaining.source), position: remaining.question,
      resolves: { item: "times", conditions: ["下午四点"] } }] });
    const final = f.open("核对两件").visible.flatMap(g => g.parts);
    assert.equal(final.length, 2);
    assert.ok(final.every(p => p.text === cup && !p.unresolved));
    assert.deepEqual(final.find(p => p.source.id === one.source.id)!.conditions.map(c => c.authored), ["下午三点"]);
    assert.deepEqual(final.find(p => p.source.id === remaining.source.id)!.conditions.map(c => c.authored), ["下午四点"]);
  });

  test("two held replacements can resolve by displayed address in separate turns · split=" + split, t => {
    const f = fixture(t);
    f.show(split);
    const hold = f.open("刚才你问的，第一项改成寄出搪瓷杯，第二项改成冲洗砚台。");
    assert.throws(() => hold.amend({ parts: [life(cup), life(ink)] }), WorkChoiceRequired);
    f.restart();
    const step = f.open("分开改，先改前一件。");
    const one = find(step, first), two = find(step, second);
    assert.deepEqual(one.question, at("display", 1));
    assert.deepEqual(two.question, at("display", 2));
    const changed = step.amend({ parts: [{ ...life(cup, one.source), position: one.question }] });
    assert.equal(changed.changes[0]!.source.id, one.source.id);
    f.restart();
    const next = f.open("把第二件也改好。");
    const remaining = find(next, second);
    assert.equal(remaining.source.id, two.source.id);
    assert.deepEqual(remaining.question, at("display", 2));
    assert.equal(find(next, cup).question, undefined);
    assert.doesNotMatch(JSON.stringify(next.visible), /下楼拿冰袋/);
    const edit = (source: unknown, index: number) =>
      next.amend({ parts: [{ ...life(ink, source), position: at("display", index) }] });
    assert.throws(() => edit(remaining.source, 1), /变化或失效/);
    assert.throws(() => edit(two.source, 2), /变化或失效/);
    assert.equal(edit(remaining.source, 2).changes[0]!.source.id, two.source.id);
    f.restart();
    assert.deepEqual(f.jobs().map(w => [w.id, w.title]).sort(), [[one.source.id, cup], [two.source.id, ink]].sort());
    assert.ok(f.open("核对").visible.every(g => !g.reference && !g.order && g.parts.every(p => !p.question)));
  });
}

for (const together of [false, true])
test("identical proposals in a single batch survive retries and resolve per address · together=" + together, t => {
  const f = fixture(t);
  f.show(true);
  const held = f.open("两项都改成寄出搪瓷杯。", "pair");
  const propose = () => held.amend({ parts: [life(cup), life(cup)] });
  assert.throws(propose, WorkChoiceRequired);
  const before = f.read();
  assert.throws(propose, WorkChoiceRequired);
  assert.deepEqual(f.read(), before);
  f.restart();
  const firstStep = f.open(together ? "一起改。" : "先办第一项。");
  const target = (turn: WorkSession, text: string) => {
    const part = find(turn, text);
    assert.equal(part.unresolved?.length, 1);
    return { ...life(cup, part.source), position: part.question, resolves: { item: "pair" } };
  };
  const a = target(firstStep, first), b = target(firstStep, second);
  if (together) firstStep.amend({ parts: [b, a] });
  else {
    firstStep.amend({ parts: [a] });
    f.restart();
    const next = f.open("再核对第二项。");
    const old = next.select();
    old.claim("life", second, undefined, find(next, second).source);
    assert.throws(old.begin, WorkChoiceRequired);
    next.amend({ parts: [target(next, second)] });
  }
  const result = f.open("检查结果。").visible.flatMap(g => g.parts);
  assert.equal(result.length, 2);
  assert.ok(result.every(p => p.text === cup && !p.unresolved));
});

for (const basis of ["只改你问的第一项", cup, "下午三点"]) {
  test("an independent owner citation can settle a one-item edit · " + basis, t => {
    const f = fixture(t);
    f.show();
    const step = f.open("只改你问的第一项，改成寄出搪瓷杯，下午三点。", "single");
    assert.throws(() => step.amend({ parts: [life(cup)] }), WorkChoiceRequired);
    const one = find(step, first);
    const proposal = (basis: string) => step.amend({ parts: [{ ...life(cup, one.source),
      position: one.question, conditions: ["下午三点"], resolves: { item: "single", basis } }] });
    assert.throws(() => proposal("未出现的依据"), /变化或失效/);
    proposal(basis);
    f.restart();
    const next = f.open("只改第一项，另一项保持原样。");
    const other = find(next, second);
    if (basis !== "只改你问的第一项") {
      assert.equal(other.unresolved?.length, 1);
      next.control({ op: "keep", ...other.source, item: "single" });
    }
    const kept = find(next, second);
    assert.equal(kept.unresolved, undefined);
    const plan = next.select();
    plan.claim("life", second, undefined, kept.source);
    plan.begin();
    plan.finish(false, []);
  });
}

test("same words outside the original display cannot settle either address", t => {
  const f = fixture(t);
  const extra = "第三本册子";
  f.open(extra).amend({ parts: [life(extra)] });
  f.show();
  const step = f.open("两项都改成寄出搪瓷杯。");
  assert.throws(() => step.amend({ parts: [life(cup)] }), WorkChoiceRequired);
  const outside = find(step, extra);
  assert.equal(outside.unresolved, undefined);
  step.amend({ parts: [life(cup, outside.source)] });
  f.restart();
  const next = f.open("检查两件。");
  assert.equal(find(next, cup).unresolved, undefined);
  for (const text of [first, second]) {
    const original = find(next, text);
    assert.equal(original.unresolved?.length, 1);
    const plan = next.select();
    plan.claim("life", text, undefined, original.source);
    assert.throws(plan.begin, WorkChoiceRequired);
  }
});

for (const op of ["pause", "takeover"] as const)
test("one partial edit leaves the held sibling protected through " + op, t => {
  const f = fixture(t);
  f.show(true);
  const step = f.open("两项都改成寄出搪瓷杯，先办下午三点的，另一项先停下。");
  assert.throws(() => step.amend({ parts: [life(cup)] }), WorkChoiceRequired);
  step.control({ op, ...find(step, second).source });
  const one = find(step, first);
  step.amend({ parts: [{ ...life(cup, one.source), position: one.question, conditions: ["下午三点"] }] });
  f.restart();
  const next = f.open("恢复第二项，再核对。");
  const paused = find(next, second);
  assert.equal(paused.state, op === "pause" ? "paused" : "taken");
  next.control({ op: "resume", ...paused.source });
  const original = find(next, second);
  assert.deepEqual(original.question, at("display", 2));
  assert.equal(original.unresolved?.length, 1);
  const plan = next.select();
  plan.claim("life", second, undefined, original.source);
  assert.throws(plan.begin, WorkChoiceRequired);
});

test("split changes preserve prior terms and each selected appointment across a grant change", t => {
  const f = fixture(t);
  f.show(true);
  const terms = f.open("第一件去东门，第二件带上凭证。", "place");
  terms.amend({ parts: ([[first, "去东门"], [second, "带上凭证"]] as const).map(([text, place]) => ({
    ...life(text, find(terms, text).source), conditions: [place],
  })) });
  const held = f.open("两件都改成寄出搪瓷杯，先办下午三点的那件，其他条件不变。");
  assert.throws(() => held.amend({ parts: [life(cup)] }), WorkChoiceRequired);
  const one = find(held, first);
  const at3 = "1970-01-09T15:00", at4 = "1970-01-09T16:00";
  held.amend({ parts: [{ ...life(cup, one.source), position: one.question, conditions: ["下午三点"],
    retireConditions: [], schedule: { at: at3, basis: [{ authored: "下午三点" }] } }] });
  f.grant();
  f.restart();
  const next = f.open("第二件也改，下午四点，原条件也保留。");
  const two = find(next, second);
  assert.deepEqual(two.conditions.map(c => c.authored), ["带上凭证"]);
  next.amend({ parts: [{ ...life(cup, two.source), position: two.question, conditions: ["下午四点"],
    retireConditions: [], schedule: { at: at4, basis: [{ authored: "下午四点" }] } }] });
  f.restart();
  const check = f.open("按新时间安排。");
  const rows = check.visible.flatMap(g => g.parts);
  const a = rows.find(p => p.source.id === one.source.id)!, b = rows.find(p => p.source.id === two.source.id)!;
  assert.deepEqual(a.conditions.map(c => c.authored), ["去东门", "下午三点"]);
  assert.deepEqual(b.conditions.map(c => c.authored), ["带上凭证", "下午四点"]);
  const reminder = (time: string) => ({ kind: "reminder" as const, dueAt: scheduleTime(time, 0), resume: "按新时间安排。" });
  const wrong = check.select();
  wrong.claim("life", cup, undefined, b.source, reminder(at3));
  assert.throws(wrong.begin, /时刻和当前委托尚未核对/);
  const ordered = check.select();
  const later = ordered.claim("life", cup, undefined, b.source, reminder(at4));
  const earlier = ordered.claim("life", cup, undefined, a.source, reminder(at3));
  ordered.begin();
  later("later");
  earlier("earlier");
  ordered.finish(true, ["later", "earlier"]);
  assert.deepEqual(f.jobs().map(w => w.state), ["completed", "completed"]);
});

test("a repeated call cannot move a position or reuse it after a change back to the same words", t => {
  const f = fixture(t);
  const { turn, req, render } = f.show();
  const before = f.read();
  assert.throws(() => turn.ask(req, render), /变化或失效/);
  const raw = second + "和" + first;
  const reversed = { ...req, options: [...req.options].reverse(),
    parts: req.parts.map(p => life(p.text, find(turn, p.text).source)) };
  const retry = ownerQuestion(reversed, raw, { agents: () => [], links: () => [] }, new Map());
  assert.throws(() => turn.ask(reversed, retry), /变化或失效/);
  f.restart();
  assert.throws(() => f.open(raw, "display").ask(reversed, retry), /变化或失效/);
  assert.deepEqual(f.read(), before);
  const edit = f.open(first + "改为" + cup);
  edit.amend({ parts: [life(cup, find(edit, first).source)] });
  const back = f.open(cup + "改回" + first);
  back.amend({ parts: [life(first, find(back, cup).source)] });
  f.restart();
  const check = f.open("按原问题核对。");
  assert.equal(find(check, first).question, undefined);
  assert.deepEqual(find(check, second).question, at("display", 2));
  assert.ok(check.visible.every(g => !g.order));
});

test("pause, takeover, cancellation and reactivation never hand a sibling the vacant position", t => {
  const f = fixture(t);
  f.show(true);
  const old = find(f.open("核对"), first);
  for (const op of ["pause", "resume", "takeover", "resume", "cancel"] as const) {
    const turn = f.open(op);
    turn.control({ ...find(turn, first).source, op });
    f.restart();
    const next = f.open("按原顺序");
    const other = find(next, second);
    assert.deepEqual(other.question, at("display", 2));
    if (op === "resume") {
      assert.deepEqual(find(next, first).question, old.question);
      assert.ok(find(next, first).source.version > old.source.version);
    } else {
      assert.ok(next.visible.every(g => !g.order));
      if (op !== "cancel") assert.equal(find(next, first).question, undefined);
    }
  }
  const check = f.open("第一件改为" + ink);
  const current = find(check, second);
  assert.throws(() => check.amend({ parts: [{ ...life(ink, current.source), position: old.question }] }), /变化或失效/);
});

for (const anchor of [false, true])
test("regrant cannot recover a retired position or expose old labels · revoke anchor=" + anchor, t => {
  const f = fixture(t);
  f.grant();
  const message = { text: "校对版放门口", purpose: "message", recipients: ["a"], source: "new" };
  f.open(message.text).amend({ parts: [message] });
  f.open(second).amend({ parts: [life(second)] });
  const raw = "两项选哪个？";
  const turn = f.open(raw, "display");
  const parts = [{ ...message, source: find(turn, message.text).source }, life(second, find(turn, second).source)];
  if (!anchor) parts.reverse();
  const req = { need: "selection", parts, options: [message.text, second] };
  turn.ask(req, ownerQuestion(req, raw, { agents: () => [], links: () => [] }, f.permissions.snapshot("read")));
  const groups = f.read();
  assert.equal(groups.find(g => g.order)!.jobs[0]!.body?.text, anchor ? message.text : second);
  const messageJob = groups.flatMap(g => g.jobs).find(j => j.body?.text === message.text)!;
  const modified = change(messageJob, 100_000, { body: { ...messageJob.body!, recipients: ["elsewhere"] } });
  assert.equal(modified.question, undefined);
  const changedGrant = change(messageJob, 100_000, { grants: [["a", messageJob.grants[0]![1] + 1]] });
  assert.equal(changedGrant.question, undefined);
  const [old] = f.permissions.list();
  f.permissions.change("admin", { op: "revoke", confirmed: true, previous: old!.version, agent: "a", session: "a-session" });
  f.restart();
  assert.doesNotMatch(JSON.stringify(f.read()), /校对版放门口/);
  f.grant();
  f.restart();
  const follow = f.open("就刚才第二件");
  const active = find(follow, second);
  assert.deepEqual(active.question, at("display", 2));
  assert.doesNotMatch(JSON.stringify(follow.visible), /校对版放门口/);
  const owned = f.read();
  const positions = workPositions(owned, new Map(owned.flatMap(g => g.jobs.map(j => [j.source.id, j]))),
    f.permissions.snapshot("read"), () => true);
  assert.equal(positions.resolve(at("display", 1)), undefined);
  assert.deepEqual(positions.resolve(at("display", 2)), active.source);
  const fresh = f.open(message.text);
  fresh.amend({ parts: [message] });
  const unrelated = find(fresh, message.text);
  assert.notEqual(unrelated.source.id, messageJob.source.id);
  assert.equal(unrelated.question, undefined);
  const edit = f.open("请归还原稿");
  assert.throws(() => edit.amend({ parts: [{ ...message, text: "请归还原稿", source: unrelated.source,
    position: at("display", 1) }] }), /变化或失效/);
});
