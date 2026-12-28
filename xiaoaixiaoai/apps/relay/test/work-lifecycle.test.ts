import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { Agent, AssistantItem } from "@xiaoaixiaoai/protocol";
import { grantTarget } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { Permissions } from "../src/assistant/permissions.ts";
import { WorkContext, type WorkSession } from "../src/assistant/work-context.ts";
import type { Group } from "../src/assistant/work-book.ts";
import { WorkChoiceRequired } from "../src/assistant/work-sources.ts";
import type { SourceChoice } from "../src/assistant/personal-proposal.ts";
import { ownerQuestion } from "../src/assistant/work-question.ts";

function fixture(t: TestContext) {
  let clock = 10_000;
  const store = new Store(":memory:");
  t.after(() => store.close());
  const entries: AssistantItem[] = [];
  const agents: Agent[] = ["a", "b"].map(key => ({
    key, deviceId: "demo", localId: key, sessionKey: key + "-s", source: "runtime",
    harness: "codex", status: "idle", isShell: false, title: key, updatedAt: clock,
  }));
  const now = () => clock;
  const permissions = new Permissions(store, () => agents, now);
  const grant = (index: number) => {
    const a = agents[index]!;
    return permissions.change("admin", { op: "grant", previous: store.getAgentGrant(a.key, a.sessionKey!)?.version ?? null,
      capabilities: ["read"], target: grantTarget(a), expiresAt: null, confirmed: true });
  };
  grant(0);
  const ports = {
    store, permissions, now, items: () => entries, current: (item: AssistantItem) => entries.includes(item),
    mark: (item: AssistantItem, state: NonNullable<AssistantItem["clarification"]>) => { item.clarification = state; },
  };
  let work = new WorkContext(ports);
  const open = (text = "继续", owner = "admin") => {
    const origin: AssistantItem = { role: "user", id: "u-" + ++clock, ts: clock, text };
    entries.push(origin);
    return work.open(owner, origin, text, permissions.snapshot("read"));
  };
  return {
    store, permissions, agents, entries, grant, open,
    work: () => work, list: () => work.list("admin"),
    restart: () => { work = new WorkContext(ports); },
    later: () => { clock += 86_400_000 * 31; },
  };
}
const render = () => ({ text: "下一步呢？" });
const left = { purpose: "life", text: "取围巾" };
const right = { purpose: "message", text: "发我一份样张", recipients: ["a"] };
const raw = "请明晚七点二十三分提醒我取围巾。再转告那边发我一份样张。";
const condition = "明晚七点二十三分";
const timedLeft = { ...left, conditions: [condition] };

function conflict(attempt: () => unknown) {
  try { attempt(); } catch (error) {
    assert.ok(error instanceof WorkChoiceRequired);
    const [choice] = error.feedback.choices;
    assert.ok(choice?.create);
    return { ...choice, create: choice.create };
  }
  assert.fail("a conflicting addition must not take effect");
}

for (const text of ["取围巾，拿口罩", "取围巾；再拿口罩。", "取围巾！？\n拿口罩", "取围巾, 拿口罩"]) {
  test("a punctuation-bearing subject is one citation through replacement and restart · " + JSON.stringify(text), t => {
    const f = fixture(t);
    const detail = "请" + condition + "提醒我「" + text + "」带好证件。";
    const initial = { purpose: "life", text, conditions: [detail] };
    const prior = f.open(detail + "再告诉档案" + right.text + "。");
    prior.ask({ parts: [initial, right] }, render);
    const owner = f.entries.at(-1)!;
    const first = f.open().visible[0]!;
    assert.equal(first.parts[0]!.conditions.length, 1);
    assert.ok(first.parts[0]!.conditions[0]!.authored.includes(text));
    assert.doesNotMatch(JSON.stringify(first.parts[1]), /围巾|口罩|证件/);
    f.restart();
    const current = f.open("把上面那整件换成买牛奶。");
    current.ask({ parts: [{ ...initial, text: "买牛奶", source: first.parts[0]!.source, conditions: [] }] }, render);
    f.entries.length = 0;
    f.restart();
    const last = f.open();
    const saved = last.search({ query: "买牛奶" })[0]!;
    const revised = saved.parts[0]!;
    assert.deepEqual(revised.source, { id: first.parts[0]!.source.id, version: 2 });
    assert.equal(saved.parts[1]!.source.version, 1);
    assert.doesNotMatch(JSON.stringify([saved, f.list()]), /围巾|口罩/);
    for (const word of ["取围巾", "拿口罩"]) assert.deepEqual(last.search({ query: word }), []);
    const citations = revised.conditions.filter(c => c.item === owner.id);
    assert.ok(citations.some(c => c.authored.includes(condition)));
    assert.ok(citations.some(c => c.authored.includes("带好证件")));
    for (const c of citations) assert.ok(owner.text.includes(c.authored));
  });
}

test("a correction retires only the overlapping part of an explicit citation", t => {
  const f = fixture(t);
  const text = "取围巾，拿口罩";
  const first = f.open("提醒我" + text + "，" + condition + "。");
  first.ask({ parts: [{ purpose: "life", text, conditions: ["提醒我取围巾", "拿口罩", condition] }] }, render);
  const update = f.open("上面那件换成买牛奶。");
  update.ask({ parts: [{ purpose: "life", text: "买牛奶", source: update.visible[0]!.parts[0]!.source, conditions: [] }] }, render);
  f.restart();
  const updated = f.open().visible;
  assert.doesNotMatch(JSON.stringify([updated, f.list()]), /围巾|口罩/);
  assert.ok(updated[0]!.parts[0]!.conditions.some(c => c.authored === condition));
  assert.ok(f.list()[0]!.details?.includes(condition));
});

test("previously split citations in an older store retire together when the body is replaced", t => {
  const f = fixture(t);
  const text = "取围巾，拿口罩";
  const clauses = ["请" + condition + "提醒我取围巾，", "拿口罩后带好证件。"];
  f.open(clauses.join("")).ask({ parts: [{ purpose: "life", text }] }, render);
  const legacy = f.store.listAssistantWork<Group>()[0]!;
  const prior = legacy.jobs[0]!;
  prior.conditions = clauses.map(authored => ({ ...prior.from, authored, need: "defer" }));
  const old = { ...legacy, revision: "legacy-split" };
  f.store.writeAssistantWork([{ id: legacy.id, previous: legacy.revision, value: old }]);
  f.entries.length = 0;
  f.restart();
  const update = f.open("现在换成买牛奶。");
  update.ask({ parts: [{ purpose: "life", text: "买牛奶", source: prior.source, conditions: [] }] }, render);
  f.restart();
  const after = f.open().visible[0]!;
  assert.doesNotMatch(JSON.stringify([after, f.list()]), /围巾|口罩/);
  assert.ok(after.parts[0]!.conditions.some(c => c.authored.includes(condition)));
  assert.ok(after.parts[0]!.conditions.some(c => c.authored.includes("带好证件")));
});

test("a held amendment retains condition provenance after restart and a second change", t => {
  const f = fixture(t);
  f.open("整理桌面").ask({ parts: [{ purpose: "life", text: "整理桌面" }] }, render);
  const text = "取围巾，拿口罩";
  const first = f.open("改成" + text + "，" + condition + "。");
  const owner = f.entries.at(-1)!;
  assert.throws(() => first.ask({ parts: [
    { purpose: "life", text, conditions: ["取围巾", "拿口罩", condition] },
  ] }, render), WorkChoiceRequired);
  f.entries.length = 0;
  f.restart();
  const resume = f.open("按上次那版，先别定。");
  resume.ask({ parts: [{ purpose: "life", text, source: resume.visible[0]!.parts[0]!.source }] }, render);
  const next = f.open("再改成买牛奶。");
  next.ask({ parts: [{ purpose: "life", text: "买牛奶", source: next.visible[0]!.parts[0]!.source, conditions: [] }] }, render);
  f.restart();
  const after = f.open().visible[0]!;
  assert.doesNotMatch(JSON.stringify([after, f.list()]), /围巾|口罩|桌面/);
  assert.ok(after.parts[0]!.conditions.some(c => c.item === owner.id && c.authored === condition));
});

test("a cancellation between preflight and commit requires a fresh owner citation and new identity", t => {
  const f = fixture(t);
  f.open(raw).ask({ parts: [left, right] }, render);
  const initial = f.open("再提醒我取围巾。");
  const separate = initial.select();
  separate.claim("life", left.text, undefined, "new");
  const first = conflict(separate.check);
  const previous = initial.search()[0]!.parts[0]!;
  const plan = initial.select();
  assert.equal(first.requestRequired, true);
  plan.claim("life", left.text, undefined, { ...first.create, request: "再提醒我取围巾。" });
  plan.check();
  f.work().control("admin", { ...previous.source, op: "cancel" });
  assert.throws(plan.begin);
  const freshPlan = initial.select();
  freshPlan.claim("life", left.text, undefined, "new");
  const blocked = conflict(freshPlan.begin);
  const cancelled = f.list().find(w => w.id === previous.source.id)!;
  assert.equal(blocked.cancelled, true);
  assert.deepEqual(blocked.create, { new: [{ id: cancelled.id, version: cancelled.version }] });
  assert.ok(!JSON.stringify(blocked).includes(condition));
  f.restart();
  const wrong = f.open("我说的是先不提醒我取围巾。");
  for (const source of [undefined, "new"] as const) {
    const attempt = wrong.select();
    attempt.claim("life", left.text, undefined, source);
    assert.equal(conflict(attempt.begin).cancelled, true);
  }
  const unquoted = f.open("还是那件。");
  assert.throws(() => unquoted.ask({ parts: [{ ...left, source: blocked.create }] }, render));
  assert.equal(f.list().length, 2);
  const request = "现在重新提醒我取围巾，时间稍后再说。";
  const retry = f.open(request);
  const create = (source: unknown) => retry.ask({ mode: "new", parts: [{ ...left, source }] }, render);
  assert.throws(() => create({ new: [previous.source], request }));
  const fresh = conflict(() => create({ ...blocked.create, request }));
  assert.deepEqual(fresh.options, []);
  create({ ...fresh.create, request });
  const row = f.open().visible.flatMap(g => g.parts).find(p => p.text === left.text)!;
  assert.notEqual(row.source.id, previous.source.id);
  assert.equal(row.source.version, 1);
  assert.equal(row.from.item, f.entries.at(-2)!.id);
  assert.ok(!JSON.stringify(row).includes(condition));
  assert.deepEqual(f.list().find(w => w.id === cancelled.id), cancelled);
});

test("successive terminations need one current witness and never rebind a retired version", t => {
  const f = fixture(t);
  f.open(left.text).ask({ parts: [left] }, render);
  const seen = new Set<string>();
  for (let i = 0; i < 20; i++) {
    const turn = f.open();
    const latest = turn.visible[0]!;
    const old = latest.parts[0]!.source;
    seen.add(old.id);
    turn.dismiss(latest.id, old);
    f.restart();
    const add = f.open(left.text);
    const choice = conflict(() => add.ask({ mode: "new", parts: [left] }, render));
    assert.deepEqual(choice.create.new, [{ ...old, version: old.version + 1 }]);
    add.ask({ parts: [{ ...left, source: choice.create }] }, render);
  }
  assert.equal(seen.size, 20);
  assert.equal(f.list().filter(w => w.state === "cancelled").length, 20);
  assert.equal(f.list().filter(w => w.state === "open").length, 1);
});

test("a cancellation witness cannot cross an audience or reveal a revoked job after regrant", t => {
  const f = fixture(t);
  f.grant(1);
  f.open(raw).ask({ parts: [timedLeft, right] }, render);
  const original = f.open();
  const [a, b] = original.visible[0]!.parts;
  original.dismiss(original.visible[0]!.id, b!.source);
  const request = f.open(right.text);
  const choice = conflict(() => request.ask({ parts: [right] }, render));
  assert.deepEqual(choice.options, []);
  assert.ok(!JSON.stringify(choice).includes(left.text));
  const other = { ...right, recipients: ["b"] };
  assert.throws(() => request.ask({ parts: [{ ...other, source: choice.create }] }, render));
  request.ask({ parts: [other] }, render);
  f.grant(0);
  f.restart();
  const clean = f.open(right.text);
  assert.ok(!JSON.stringify([clean.visible, f.list()]).includes(b!.source.id));
  assert.throws(() => clean.ask({ parts: [{ ...right, source: choice.create }] }, render));
  clean.ask({ parts: [right] }, render);
  assert.equal(f.list().length, 3);
  const preserved = f.open().visible[0]!.parts[0]!;
  assert.deepEqual(preserved.source, a!.source);
  assert.ok(JSON.stringify(preserved).includes(condition));
});

for (const separator of ["", "，", "。", "！？\n"]) {
  test("titles alone never assign nearby conditions · " + JSON.stringify(separator), t => {
    const f = fixture(t);
    const request = "等我确认再定" + condition + left.text + separator + right.text;
    f.open(request).ask({ parts: [left, right] }, render);
    f.entries.length = 0;
    f.restart();
    const turn = f.open();
    const [group] = turn.search({ query: condition });
    assert.ok(group);
    assert.ok(group.questions.some(q => q.authored === request && q.unassigned));
    assert.deepEqual(group.parts[0]!.conditions, []);
    assert.ok(!JSON.stringify([group.parts, f.list()]).includes(condition));
    turn.dismiss(group.id, group.parts[1]!.source);
    assert.deepEqual(f.open().search({ query: condition }), []);
  });
}

test("an unassigned answer survives restart as a question, never as one remaining item's condition", t => {
  for (const count of [1, 2]) {
    const f = fixture(t);
    const parts = [left, { purpose: "life", text: "洗床单" }].slice(0, count);
    f.open(parts.map(p => p.text).join("。")).ask({ parts }, render);
    const response = f.open(condition);
    const prior = response.visible[0]!;
    response.ask({ continuation: prior.id, parts: [], need: "time" }, render);
    f.entries.length = 0;
    f.restart();
    const latest = f.open().visible[0]!;
    assert.deepEqual(JSON.parse(JSON.stringify(latest.parts)), JSON.parse(JSON.stringify(prior.parts)));
    assert.ok(latest.questions.some(q => q.authored === condition && q.unassigned));
    assert.ok(!JSON.stringify(f.list()).includes(condition));
    if (count === 2) f.open().dismiss(latest.id, latest.parts[1]!.source);
    else f.grant(0);
    f.restart();
    const remaining = f.open().visible[0]!;
    assert.equal(JSON.stringify(remaining).includes(condition), false);
    assert.deepEqual(remaining.parts[0], latest.parts[0]);
  }
});

test("one ask changes only attributed sources, even across a correction and a grant change", t => {
  const f = fixture(t);
  const laundry = { purpose: "life", text: "洗窗帘" };
  f.open(raw + "还有洗窗帘。").ask({ parts: [timedLeft, right, laundry] }, render);
  const current = f.open("洗窗帘改成洗床单，下午两点半。发我一份样张改成只发一页，先放那里。");
  const [scarf, note, old] = current.visible[0]!.parts;
  const owner = f.entries.at(-1)!;
  current.ask({ parts: [
    { ...laundry, text: "洗床单", source: old!.source, conditions: ["下午两点半"], retireConditions: [] },
    { ...right, text: "只发一页", source: note!.source, conditions: ["先放那里"] },
  ] }, render);
  const after = f.open().visible[0]!;
  assert.deepEqual(after.parts[0], scarf);
  assert.ok(JSON.stringify(scarf).includes(condition));
  const [_life, work, revised] = after.parts;
  assert.equal(revised!.from.item, owner.id);
  assert.equal(work!.from.item, owner.id);
  assert.equal(revised!.source.id, old!.source.id);
  assert.equal(work!.source.id, note!.source.id);
  assert.ok(revised!.conditions.some(c => c.authored === "下午两点半" && c.item === owner.id));
  assert.ok(work!.conditions.some(c => c.authored === "先放那里" && c.item === owner.id));
  assert.doesNotMatch(JSON.stringify(revised), /只发一页|先放那里|洗窗帘|样张/);
  assert.doesNotMatch(JSON.stringify(work), /洗床单|下午两点半|洗窗帘|样张/);
  f.grant(0);
  f.restart();
  const remaining = f.open().visible[0]!;
  assert.deepEqual(JSON.parse(JSON.stringify(remaining.parts)), JSON.parse(JSON.stringify([scarf, revised])));
  assert.doesNotMatch(JSON.stringify(remaining), /只发一页|先放那里|样张/);
});

test("a clause naming a paused job cannot be assigned to the other job, even on different pages", t => {
  for (const separate of [false, true]) {
    const f = fixture(t);
    const other = { purpose: "life", text: "洗床单" };
    if (separate) {
      f.open(other.text).ask({ parts: [other] }, render);
      for (let i = 0; i < 12; i++) {
        const text = "另件" + i;
        f.open(text).ask({ mode: "new", parts: [{ purpose: "life", text, source: "new" }] }, render);
      }
      f.open(left.text).ask({ mode: "new", parts: [{ ...left, source: "new" }] }, render);
    } else f.open("取围巾。洗床单。").ask({ parts: [left, other] }, render);
    const turn = f.open();
    const sibling = turn.search({ query: other.text })[0]!.parts.find(p => p.text === other.text)!;
    turn.control({ op: "pause", ...sibling.source });
    const answer = f.open("取围巾和洗床单，时间再想想。");
    const before = answer.search({ query: left.text })[0]!;
    answer.ask({ continuation: before.id, parts: [] }, render);
    const after = f.open().search({ query: left.text })[0]!;
    assert.deepEqual(after.parts, before.parts);
    assert.deepEqual(after.questions, before.questions);
    assert.equal(f.list().find(w => w.title === left.text)!.details?.some(s => s.includes(other.text)) ?? false, false);
  }
});

test("replacing a body never rewrites an identical quote owned by its sibling", t => {
  const f = fixture(t);
  f.open(left.text + "分别在明晚七点二十三分和后天下午。").ask({ mode: "new", parts: [
    { ...left, conditions: [left.text + "分别在" + condition] }, { ...left, conditions: ["后天下午"] },
  ] }, render);
  const current = f.open("第二件换成寄围巾。");
  const [first, second] = current.visible[0]!.parts;
  current.ask({ parts: [{ ...left, text: "寄围巾", source: second!.source, conditions: [] }] }, render);
  const [retained, updated] = f.open().visible[0]!.parts;
  assert.deepEqual(retained, first);
  assert.ok(JSON.stringify(retained).includes(condition));
  assert.ok(JSON.stringify(updated).includes("后天下午"));
});

test("displayed order survives restart and an unrelated cancellation until a named grant changes", t => {
  const f = fixture(t);
  f.grant(1);
  const options = ["b", "a"];
  const input = {
    need: "recipient", options, parts: [left, { ...right, recipients: ["a", "b"] }],
  };
  const view = { agents: () => f.agents, links: () => [] };
  const display = ownerQuestion(input, raw, view, f.permissions.snapshot("read"));
  assert.equal(f.open(raw).ask(input, display), "这句话想捎给「b」，还是「a」？");
  f.later();
  f.entries.length = 0;
  f.restart();
  const saved = f.open().visible[0]!;
  assert.deepEqual(saved.order?.options, options);
  assert.deepEqual(saved.parts[1]!.recipients, ["a", "b"]);
  const next = f.open();
  next.dismiss(saved.id, saved.parts[0]!.source);
  f.restart();
  assert.deepEqual(f.open().visible[0]!.order?.options, options);
  f.grant(1);
  f.restart();
  assert.deepEqual(f.open().visible, []);
});

for (const decision of ["replace", "new"] as const) {
  test("a missing relationship survives a restart, then the exact owner excerpt can resolve it · " + decision, t => {
    const f = fixture(t);
    f.open(raw).ask({ parts: [timedLeft, right] }, render);
    const next = "取墨镜";
    const turn = f.open(decision === "replace" ? "围巾先放下，换成取墨镜。" : "还有一件，取墨镜。");
    const before = turn.visible[0]!;
    const [old, sibling] = before.parts;
    const ask = () => turn.ask({ parts: [{ purpose: "life", text: next }] }, render);
    assert.throws(ask, WorkChoiceRequired);
    const after = turn.search()[0]!;
    assert.throws(ask, WorkChoiceRequired);
    assert.deepEqual(turn.search()[0], after, "repeated omission must not keep rotating the decision");
    assert.equal(after.parts.length, 2);
    assert.deepEqual(after.parts[1], sibling);
    const held = after.parts[0]!;
    assert.equal(held.source.id, old!.source.id);
    assert.ok(held.source.version > old!.source.version);
    assert.deepEqual(held.conditions, old!.conditions);
    assert.equal(held.unresolved?.[0]?.text, next);
    const phrased = held.unresolved![0]!;
    const other = f.store.createDevice({ kind: "viewer", name: "other" }).device;
    assert.deepEqual(f.open("继续", other.id).visible, []);
    f.entries.length = 0;
    f.later();
    f.restart();
    if (decision === "new") {
      const ambiguous = f.open("那件按原定的时间吧。");
      const untouched = ambiguous.search({ query: next });
      const tryAdd = (source: SourceChoice) => {
        const claim = ambiguous.select();
        claim.claim("life", next, undefined, source);
        return conflict(claim.begin);
      };
      const offer = tryAdd("new");
      assert.equal(offer.requestRequired, true);
      assert.deepEqual(tryAdd(offer.create).create, offer.create);
      assert.deepEqual(ambiguous.search({ query: next }), untouched);
    }
    const request = "上次另外提的那件单独加，原来那件按原定的时间吧。";
    const resumed = f.open(decision === "new" ? request : "那件按原定的时间吧。");
    const current = resumed.search({ query: next })[0]!;
    assert.deepEqual(JSON.parse(JSON.stringify(current.parts[0])), JSON.parse(JSON.stringify(held)));
    assert.throws(() => resumed.select(before.id));
    const stale = resumed.select();
    stale.claim("life", left.text, undefined, old!.source);
    assert.throws(stale.begin);
    for (const text of [left.text, next]) {
      const unbound = resumed.select(current.id);
      unbound.claim("life", text);
      assert.throws(unbound.begin, WorkChoiceRequired);
    }
    const oldVersion = resumed.select(current.id);
    oldVersion.claim("life", left.text, undefined, held.source);
    assert.throws(oldVersion.check, WorkChoiceRequired, "latest id and version do not decide the new utterance");
    const copy = f.open("我说过" + left.text + "。");
    for (const source of ["new", held.source] as const) {
      assert.throws(() => copy.ask({ parts: [{ ...left, source }] }, render), WorkChoiceRequired);
      const duplicate = copy.select();
      duplicate.claim("life", left.text, undefined, source);
      assert.throws(duplicate.begin, WorkChoiceRequired);
    }
    const forbidden = resumed.select(current.id);
    forbidden.claim("message", next, "a", held.source);
    assert.throws(forbidden.begin);
    const split = resumed.select();
    split.claim("life", next, undefined, "new");
    const distinct = conflict(split.begin);
    assert.deepEqual(distinct.create.new, [held.source]);
    assert.deepEqual(resumed.search()[0], current);
    const chosen = decision === "new" ? { ...distinct.create, request } : held.source;
    const unresolved = resumed.select();
    unresolved.claim("life", next, undefined, chosen);
    assert.throws(unresolved.check, /旧委托的改动/);
    assert.deepEqual(resumed.search({ query: next })[0], current, "preflight must not consume the decision");
    const edit = resumed.amend({ parts: [{ purpose: "life", text: next, source: chosen, conditions: [] }] });
    const action = resumed.select();
    const receipt = action.claim("life", next, undefined, edit.changes[0]!.source);
    action.check();
    action.begin();
    action.finish(false, []);
    const available = f.open().visible.flatMap(g => g.parts);
    const revised = available.find(p => p.text === next)!;
    assert.equal(revised.from.item, phrased.item);
    assert.equal(revised.from.at, phrased.at);
    assert.equal(revised.source.id === old!.source.id, decision === "replace");
    assert.equal(available.some(p => p.unresolved), false);
    assert.equal(available.some(p => p.text === left.text), decision === "new");
    assert.ok(JSON.stringify(available.find(p => p.source.id === old!.source.id)).includes(condition));
    assert.throws(() => receipt("late"));
    assert.equal(f.list().filter(w => w.state === "completed").length, 0);
  });
}

test("an omitted message revision is audience-bound and disappears on revoke and regrant", t => {
  const f = fixture(t);
  f.grant(1);
  const other = { purpose: "message", text: "再出一张小样", recipients: ["b"] };
  f.open(raw + other.text).ask({ parts: [timedLeft, right, other] }, render);
  const next = "把那份样张先封存";
  const turn = f.open("原话改成" + next);
  const first = turn.visible[0]!;
  const edit = turn.select(first.id);
  edit.claim("message", next, "a");
  assert.throws(edit.check, WorkChoiceRequired);
  const held = turn.search()[0]!;
  assert.deepEqual(held.parts[0], first.parts[0]);
  assert.deepEqual(held.parts[2], first.parts[2]);
  const later = f.open("先处理那份校样。");
  const wrong = later.select();
  wrong.claim("message", next, "b", held.parts[2]!.source);
  assert.throws(wrong.begin);
  const otherNew = later.select();
  otherNew.claim("message", next, "b", "new");
  assert.throws(otherNew.begin);
  f.grant(0);
  f.restart();
  const visible = f.open().visible;
  assert.equal(JSON.stringify(visible).includes(next), false);
  assert.equal(JSON.stringify(f.list()).includes(next), false);
  assert.deepEqual(visible[0]!.parts.map(p => p.text), [left.text, other.text]);
  assert.ok(JSON.stringify(visible[0]!.parts[0]).includes(condition));
  const stale = f.open().select();
  stale.claim("message", next, "a", held.parts[1]!.source);
  assert.throws(stale.begin);
});

function originalTarget(visible: WorkSession["visible"], index: number, title: string) {
  const matches = visible.flatMap(g => g.parts).filter(p => p.ordinal?.index === index);
  assert.equal(matches.length, 1);
  const part = matches[0]!;
  assert.equal(part.text, title);
  return { part, source: part.source, position: { kind: "owner", item: part.ordinal!.item, index } };
}

test("repeated corrections survive restart and require disjoint, authorised decisions for every excerpt", t => {
  const f = fixture(t);
  const other = { purpose: "life", text: "整理书架" };
  const edit = { purpose: "life", text: "送快递" };
  f.open(left.text + "和" + other.text).ask({ parts: [left, other] }, render);
  for (const when of ["上午十一点", "下午四点"]) {
    const turn = f.open(when + edit.text);
    assert.throws(() => turn.ask({ parts: [{ ...edit, conditions: [when] }] }, render), WorkChoiceRequired);
  }
  f.entries.length = 0;
  f.later();
  f.restart();
  const unclear = f.open("照后来那个改。");
  const initial = originalTarget(unclear.visible, 1, left.text);
  const excerpts = initial.part.unresolved!;
  const one = excerpts.find(n => n.conditions?.includes("上午十一点"))!.item;
  const two = excerpts.find(n => n.conditions?.includes("下午四点"))!.item;
  const choice = { item: two, supersedes: [one] };
  const expected = f.list();
  assert.throws(() => unclear.amend({ parts: [{ ...edit, source: initial.source, resolves: choice }] }), WorkChoiceRequired);
  assert.deepEqual(f.list(), expected);
  assert.deepEqual(unclear.search(), unclear.visible);
  const owner = f.open("最开始说的第一件，照后来那个改。");
  const a = originalTarget(owner.visible, 1, left.text), b = originalTarget(owner.visible, 2, other.text);
  const update = (resolves: unknown, source = a.source, position = a.position) => ({ ...edit, source, position, resolves });
  for (const parts of [
    [update({ item: two })], [update({ item: two, supersedes: [two] })],
    [update({ item: two, supersedes: ["missing"] })], [update({ item: two, supersedes: [one, one] })],
    [update({ item: one, source: a.source })], [update({ item: "missing", supersedes: [one, two] })],
    [update(choice), update({ item: one }, b.source, b.position)], [update(choice, { ...a.source, version: 1 })],
    [{ ...update(choice), text: left.text }], [{ ...update(choice), source: undefined }],
  ]) {
    assert.throws(() => owner.amend({ parts }));
    assert.deepEqual(f.list(), expected);
  }
  const secondOwner = f.store.createDevice({ kind: "viewer", name: "other" }).device.id;
  assert.throws(() => f.open(edit.text, secondOwner).amend({ parts: [update(choice)] }));
  owner.amend({ parts: [update(choice)] });
  f.restart();
  const after = f.open().visible[0]!;
  const changed = after.parts[0]!;
  assert.deepEqual(changed.conditions.map(n => [n.item, n.authored]), [[two, "下午四点"]]);
  assert.equal(changed.from.item, two);
  assert.equal(after.parts[1]!.text, other.text);
  assert.doesNotMatch(JSON.stringify(after), /上午十一点|unresolved/);
  assert.throws(() => f.open(edit.text).amend({ parts: [update(choice, changed.source)] }));
});

for (const decision of ["assign", "keep", "replace"]) {
  test("one utterance can hold two distinct same-title corrections through restart · " + decision, t => {
    const f = fixture(t);
    const other = { purpose: "life", text: "整理书架" };
    const edit = { purpose: "life", text: "送快递" };
    f.open(left.text + "和" + other.text).ask({ parts: [left, other] }, render);
    const correction = f.open("先改成上午十一点送快递，再改成下午四点送快递。");
    const hours = ["上午十一点", "下午四点"];
    const propose = () => correction.ask({ parts: hours.map(time => ({ ...edit, conditions: [time] })) }, render);
    assert.throws(propose, WorkChoiceRequired);
    const held = correction.search();
    assert.throws(propose, WorkChoiceRequired);
    assert.deepEqual(correction.search(), held);
    f.entries.length = 0;
    f.restart();
    const unclear = f.open("你来改吧。");
    const initial = originalTarget(unclear.visible, 1, left.text);
    const item = initial.part.unresolved![0]!.item;
    assert.deepEqual(initial.part.unresolved!.map(r => [r.item, r.conditions]), hours.map(time => [item, [time]]));
    const before = f.list();
    assert.throws(() => unclear.amend({ parts: [{ ...edit, source: initial.source,
      resolves: { item, conditions: [hours[1]], supersedes: [item] } }] }), WorkChoiceRequired);
    assert.deepEqual(f.list(), before);
    assert.deepEqual(unclear.search(), unclear.visible);
    const turn = f.open(decision === "assign" ? "按我一开始说的，第一件用上午那版，第二件用下午那版。" :
      decision === "keep" ? "上午那句撤回，下午那版改我最初说的第一件。" : "都说的是最初的第一件，下午那版代替上午那版。");
    const a = originalTarget(turn.visible, 1, left.text), b = originalTarget(turn.visible, 2, other.text);
    const choose = ({ source, position }: typeof a, i: number) =>
      ({ ...edit, source, position, resolves: { item, conditions: [hours[i]] } });
    assert.throws(() => turn.amend({ parts: [{ ...choose(a, 0), resolves: { item } }] }));
    assert.throws(() => turn.amend({ parts: [{ ...choose(a, 0), resolves: { item, conditions: ["未给出的时间"] } }] }));
    if (decision === "assign") {
      turn.amend({ parts: [choose(b, 1), choose(a, 0)] });
    } else if (decision === "keep") {
      const command = { ...a.source, op: "keep", item, text: edit.text };
      assert.throws(() => turn.control(command));
      turn.control({ ...command, conditions: [hours[0]] });
      turn.amend({ parts: [choose(originalTarget(turn.search(), 1, left.text), 1)] });
    } else {
      const latest = choose(a, 1);
      turn.amend({ parts: [{ ...latest, resolves: { ...latest.resolves, supersedes: [item] } }] });
    }
    f.restart();
    const rows = f.open().visible[0]!.parts;
    assert.ok(rows.every(p => !p.unresolved));
    assert.deepEqual(rows.map(p => p.conditions.map(c => c.authored)), decision === "assign"
      ? [[hours[0]], [hours[1]]] : [[hours[1]], []]);
  });
}

test("a repeated amendment cannot cross recipient grants, be replayed after renewal or choose another audience", t => {
  const f = fixture(t);
  f.grant(1);
  const other = { ...right, text: "校对第二页", recipients: ["b"] };
  const edit = { ...right, text: "只校对首页" };
  f.open(raw + other.text).ask({ parts: [left, right, other] }, render);
  for (let i = 0; i < 2; i++) {
    const turn = f.open("改成" + edit.text);
    assert.throws(() => turn.ask({ parts: [edit] }, render), WorkChoiceRequired);
  }
  const pending = f.open();
  const [privateJob, a, b] = pending.visible[0]!.parts;
  const [one, two] = a!.unresolved!.map(n => n.item);
  const correction = { ...edit, source: a!.source, resolves: { item: two, supersedes: [one] } };
  assert.throws(() => pending.amend({ parts: [{ ...correction, recipients: ["b"], source: b!.source }] }));
  assert.throws(() => pending.amend({ parts: [{ ...correction, purpose: "life", recipients: undefined, source: privateJob!.source }] }));
  f.grant(0);
  assert.throws(() => pending.amend({ parts: [correction] }));
  f.restart();
  const after = f.open(edit.text);
  assert.throws(() => after.amend({ parts: [correction] }));
  assert.doesNotMatch(JSON.stringify(after.visible), /校对首页|unresolved/);
  assert.deepEqual(after.visible[0]!.parts.map(p => p.text), [left.text, other.text]);
});

test("a new answer can explicitly withdraw one unresolved excerpt, never a stale or entire set", t => {
  const f = fixture(t);
  f.open(raw).ask({ parts: [left, right] }, render);
  const additions = ["取墨镜", "还门卡"].map(text => ({ purpose: "life", text }));
  const pending = f.open("还有取墨镜、还门卡。");
  assert.throws(() => pending.ask({ parts: additions }, render), WorkChoiceRequired);
  f.restart();
  const next = f.open("那次提的取墨镜不算，门卡是另外一件。");
  const life = next.visible[0]!.parts[0]!;
  const item = life.unresolved![0]!.item;
  const command = { ...life.source, op: "keep", item };
  assert.throws(() => next.control(command));
  assert.throws(() => next.control({ ...command, text: "没说过" }));
  assert.throws(() => next.control({ ...command, item: "other", text: additions[0]!.text }));
  assert.match(next.control({ ...command, text: additions[0]!.text }), /原事项保留/);
  assert.throws(() => next.control({ ...command, text: additions[1]!.text }));
  const after = next.search()[0]!.parts[0]!;
  assert.deepEqual(after.unresolved!.map(a => a.text), [additions[1]!.text]);
  assert.deepEqual(after.conditions, life.conditions);
  const old = next.select();
  old.claim("life", left.text, undefined, after.source);
  assert.throws(old.begin, WorkChoiceRequired);
  const separate = conflict(() => next.ask({ parts: [{ ...additions[1], source: "new" }] }, render));
  assert.deepEqual(separate.create.new, [after.source]);
  next.ask({ parts: [{ ...additions[1], source: { ...separate.create, request: "门卡是另外一件。" } }] }, render);
  const ready = f.open();
  assert.equal(ready.visible[0]!.parts[0]!.unresolved, undefined);
  assert.deepEqual(ready.visible.flatMap(g => g.parts.map(p => p.text)), [left.text, right.text, additions[1]!.text]);
  assert.equal(f.list().some(w => w.state !== "open"), false);
});

test("two omissions across three groups require two explicit destinations, committed in either order", t => {
  for (const reverse of [true, false]) {
    const f = fixture(t);
    for (const text of ["挂窗帘", "洗围巾", "熨衬衫"])
      f.open(text).ask({ mode: "new", parts: [{ purpose: "life", text, source: "new" }] }, render);
    const proposed = ["关窗", "取帽子"].map(text => ({ purpose: "life", text }));
    const turn = f.open("挂窗帘换成关窗，另外取帽子。");
    assert.throws(() => turn.ask({ parts: proposed }, render), WorkChoiceRequired);
    const first = turn.search()[0]!.parts[0]!;
    const patch = [{ ...proposed[0], source: first.source }, { ...proposed[1], source: "new" }];
    assert.throws(() => turn.ask({ parts: [patch[0]] }, render), WorkChoiceRequired);
    const offer = conflict(() => turn.ask({ parts: reverse ? patch.toReversed() : patch }, render));
    assert.equal(offer.text, "取帽子");
    assert.equal(offer.requestRequired, true);
    const complete = [patch[0], { ...proposed[1], source: { ...offer.create, request: "另外取帽子。" } }];
    turn.ask({ parts: reverse ? complete.toReversed() : complete }, render);
    f.restart();
    const resulting = f.open().visible.flatMap(g => g.parts);
    assert.deepEqual(resulting.map(p => p.text), ["关窗", "洗围巾", "熨衬衫", "取帽子"]);
    assert.equal(resulting[0]!.source.id, first.source.id);
    assert.equal(resulting.some(p => p.unresolved), false);
    assert.equal(JSON.stringify(resulting).includes("挂窗帘"), false);
  }
});

test("mixed edits across groups and an independent addition commit together, irrespective of order", t => {
  const f = fixture(t);
  f.open(raw).ask({ parts: [timedLeft, right] }, render);
  const second = { purpose: "life", text: "买面包" };
  f.open(second.text).ask({ mode: "new", parts: [{ ...second, source: "new" }] }, render);
  const edit = f.open("两件换成取钥匙、买牛奶。另外寄明信片。");
  const [first, other] = edit.visible;
  const rows = [
    { ...second, text: "买牛奶", source: other!.parts[0]!.source },
    { purpose: "life", text: "寄明信片", source: "new" },
    { ...left, text: "取钥匙", source: first!.parts[0]!.source, conditions: [] },
  ];
  for (const invalid of [
    { mode: "new", parts: rows },
    { parts: rows, continuation: first!.id },
    { parts: [rows[0], rows[1], { ...rows[2], source: { id: first!.parts[0]!.source.id, version: 30 } }] },
  ]) {
    assert.throws(() => edit.ask(invalid, render));
    assert.deepEqual(edit.search(), edit.visible);
  }
  edit.ask({ parts: rows }, render);
  f.restart();
  const after = f.open().visible;
  assert.equal(after.length, 3);
  assert.deepEqual(after.flatMap(group => group.parts.map(p => p.text)), ["取钥匙", right.text, "买牛奶", "寄明信片"]);
  for (const i of [0, 1]) assert.deepEqual(after[i]!.parts[0]!.source,
    { id: edit.visible[i]!.parts[0]!.source.id, version: 2 });
  assert.ok(JSON.stringify(after[0]!.parts[0]).includes(condition));
  assert.equal(JSON.stringify(after[0]!).includes("买牛奶"), false);
  assert.equal(JSON.stringify(after[2]!).includes("取钥匙"), false);
});

for (const branch of ["cancel", "commit", "grant", "revoke", "restart"]) {
  test("independent owner details survive another item's " + branch, t => {
    const f = fixture(t);
    f.open(raw).ask({ parts: [timedLeft, right], need: "recipient" }, render);
    const turn = f.open();
    const initial = turn.visible[0]!;
    const [life, work] = initial.parts;
    if (branch === "cancel") turn.dismiss(initial.id, work!.source);
    if (branch === "commit") {
      const selection = turn.select(initial.id);
      const consume = selection.claim("message", right.text, "a", work!.source);
      selection.begin();
      consume("draft");
      selection.finish(true, ["draft"]);
    }
    if (branch === "grant") f.grant(1);
    if (branch === "revoke") { f.grant(0); f.work().expire(); }
    if (branch === "restart") { f.later(); f.entries.length = 0; f.restart(); }
    const next = f.open();
    assert.equal(next.visible.length, 1);
    const original = next.visible[0]!.parts[0]!;
    assert.deepEqual(original.source, life!.source);
    assert.ok(JSON.stringify(original).includes(condition));
    assert.equal(original.from.item, life!.from.item);
    if (["cancel", "revoke", "commit"].includes(branch)) assert.ok(!JSON.stringify(next.visible).includes(right.text));
    if (branch === "commit") assert.deepEqual(next.visible[0]!.completed, ["draft"]);
    assert.throws(() => next.select().claim("life", condition)("no-receipt"));
    const forbidden = next.select();
    forbidden.claim("life", condition, undefined, original.source);
    assert.throws(forbidden.check);
    const allowed = next.select();
    const consume = allowed.claim("life", left.text, undefined, original.source);
    allowed.begin();
    consume("life");
    assert.equal(f.list().find(w => w.title === left.text)!.state, "completed");
  });
}

test("personal-only follow-up retains the cited clause after its sibling is removed", t => {
  const f = fixture(t);
  f.open("提醒我收快递和买面包。").ask({ parts: ["收快递", "买面包"].map(text => ({ purpose: "life", text })) }, render);
  const turn = f.open("收快递就" + condition + "，面包的时间还没定，先别设。");
  turn.ask({ continuation: turn.visible[0]!.id, need: "time", parts: [
    { purpose: "life", text: "收快递", source: turn.visible[0]!.parts[0]!.source, conditions: [condition] },
  ] }, render);
  const next = f.open();
  next.dismiss(next.visible[0]!.id, next.visible[0]!.parts[1]!.source);
  const current = f.open().visible[0]!;
  assert.ok(JSON.stringify(current).includes(condition));
  assert.ok(!JSON.stringify(current).includes("面包"));
});

test("explicit condition updates only its versioned source and cannot widen a private span", t => {
  const f = fixture(t);
  f.open("取围巾。发我一份样张。").ask({ parts: [left, right] }, render);
  const added = f.open(condition);
  const [a, b] = added.visible[0]!.parts;
  added.ask({ continuation: added.visible[0]!.id, parts: [{ ...left, source: a!.source, conditions: [condition] }] }, render);
  const now = f.open();
  const [changed, sibling] = now.visible[0]!.parts;
  assert.deepEqual(changed!.source, { id: a!.source.id, version: 2 });
  assert.deepEqual(sibling!.source, b!.source);
  assert.ok(JSON.stringify(changed).includes(condition));
  assert.ok(!JSON.stringify(sibling).includes(condition));
  assert.throws(() => now.ask({ parts: [{ ...left, source: changed!.source, conditions: ["未说过"] }] }, render));
  assert.throws(() => f.open(raw).ask({ parts: [{ ...left, conditions: [right.text] }, right] }, render));
});

test("working set is paged, never evicts the oldest job and keeps every independent request", t => {
  const f = fixture(t);
  for (let i = 0; i < 15; i++) {
    const text = "领取第" + i + "件";
    f.open(text).ask({ mode: "new", parts: [{ purpose: "life", text, source: "new" }] }, render);
  }
  const turn = f.open();
  assert.equal(turn.visible.length, 12);
  assert.equal(turn.search({ offset: 12 }).length, 3);
  assert.equal(f.list().length, 15);
  const first = turn.search({ query: "领取第0件" })[0]!;
  assert.equal(first.parts[0]!.source.version, 1);
  turn.dismiss(first.id);
  assert.equal(f.list().filter(job => job.state === "open").length, 14);
});

test("a grant rotation invalidates an outstanding batch dismissal and preserves the independent job", t => {
  const f = fixture(t);
  f.open(raw).ask({ parts: [left, right] }, render);
  const turn = f.open();
  const group = turn.visible[0]!;
  f.grant(0);
  assert.throws(() => turn.dismiss(group.id, group.parts.map(p => p.source)));
  f.restart();
  assert.deepEqual(f.list().map(w => [w.title, w.state]), [[left.text, "open"]]);
});

test("dismissal checks the whole selection and never follows an old group alias past a receipt", t => {
  const f = fixture(t);
  f.open(raw).ask({ parts: [left, right] }, render);
  const turn = f.open();
  const group = turn.visible[0]!;
  const first = group.parts[0]!.source, second = group.parts[1]!.source;
  const before = f.list();
  for (const refs of [[], [first, first], [second, { ...first, version: 20 }], [first, "new"]]) {
    assert.throws(() => turn.dismiss(group.id, refs));
    assert.deepEqual(f.list(), before);
  }
  const planned = turn.select(group.id);
  const save = planned.claim("life", left.text, undefined, first);
  planned.begin();
  save("life-receipt");
  planned.finish(true, ["life-receipt"]);
  for (const refs of [undefined, second, [second]]) assert.throws(() => turn.dismiss(group.id, refs));
  const remaining = turn.search()[0]!;
  assert.throws(() => turn.dismiss(remaining.id));
  assert.deepEqual(remaining.parts.map(p => p.source), [second]);
  turn.dismiss(remaining.id, second);
  f.restart();
  assert.deepEqual(f.list().map(w => w.state).sort(), ["cancelled", "completed"]);
});

test("an identical unselected source beyond the page prevents a text-only choice", t => {
  const f = fixture(t);
  for (let i = 0; i < 13; i++) {
    const text = i === 0 || i === 12 ? left.text : "领取第" + i + "件";
    const turn = f.open(text);
    const add = (source?: unknown) => turn.ask({ mode: "new", parts: [{ purpose: "life", text, source }] }, render);
    if (i === 12) add(conflict(() => add("new")).create);
    else add("new");
  }
  const session = f.open("按刚才的时间。");
  const selected = session.visible.at(-1)!;
  assert.equal(session.visible.filter(g => g.parts[0]!.text === left.text).length, 1);
  const blind = session.select();
  blind.claim("life", left.text);
  assert.throws(blind.begin, WorkChoiceRequired);
  const scoped = session.select(selected.id);
  const receipt = scoped.claim("life", left.text);
  scoped.begin();
  receipt("known-save");
  scoped.finish(true, ["known-save"]);
  assert.deepEqual(f.list().filter(w => w.title === left.text).map(w => w.state).sort(), ["completed", "open"]);
});

test("versioned pause, takeover and resume fence prepared plans, retain provenance, and never execute", t => {
  const f = fixture(t);
  const other = f.store.createDevice({ kind: "viewer", name: "viewer" }).device;
  f.open(raw).ask({ parts: [timedLeft, right] }, render);
  const turn = f.open();
  const ref = turn.visible[0]!.parts[0]!.source;
  const selection = turn.select();
  selection.claim("life", left.text, undefined, ref);
  selection.check();
  assert.deepEqual(f.open("继续", other.id).visible, []);
  assert.throws(() => f.work().control(other.id, { ...ref, op: "cancel" }));
  f.work().control("admin", { ...ref, op: "pause" });
  assert.throws(selection.begin);
  assert.throws(() => f.work().control("admin", { ...ref, op: "resume" }));
  f.restart();
  const paused = f.open();
  const [a, b] = paused.visible[0]!.parts;
  assert.equal(a!.state, "paused");
  assert.equal(b!.source.version, 1);
  const denied = paused.select();
  denied.claim("life", left.text);
  assert.throws(denied.check);
  paused.control({ ...a!.source, op: "takeover" });
  const taken = f.open();
  const job = taken.visible[0]!.parts[0]!;
  assert.equal(job.state, "taken");
  taken.control({ ...job.source, op: "resume" });
  assert.equal(f.list().find(w => w.id === ref.id)?.state, "open");
  assert.ok(JSON.stringify(f.open().visible[0]!.parts[0]).includes(condition));
  assert.equal(f.list().find(w => w.id === ref.id)?.version, 4);
});

for (const outcome of ["known", "uncertain", "crash"]) {
  test("partial result across restart · " + outcome, t => {
    const f = fixture(t);
    const turn = f.open(raw);
    const selection = turn.select();
    const saveLeft = selection.claim("life", left.text);
    selection.claim("message", right.text, "a");
    selection.begin();
    saveLeft("life-id");
    if (outcome !== "crash") selection.finish(false, ["life-id"], outcome === "uncertain");
    f.restart();
    const retry = f.open();
    const pending = retry.visible[0]!;
    assert.deepEqual(pending.completed, ["life-id"]);
    assert.equal(pending.parts.length, 1);
    const job = pending.parts[0]!;
    assert.equal(job.text, right.text);
    const replay = retry.select();
    replay.claim("life", left.text);
    assert.throws(replay.check);
    const attempt = retry.select();
    attempt.claim("message", right.text, "a", job.source);
    if (outcome === "known") {
      assert.equal(job.state, "open");
      assert.doesNotThrow(attempt.check);
    } else {
      assert.equal(job.state, "taken");
      assert.equal(job.verify, true);
      assert.throws(attempt.check);
      assert.throws(() => retry.control({ ...job.source, op: "resume" }));
      f.work().control("admin", { ...job.source, op: "resume" });
      assert.equal(f.list().find(w => w.id === job.source.id)?.state, "open");
    }
  });
}

test("manual takeover during an await stops the old plan and releases only untouched siblings", t => {
  const f = fixture(t);
  const turn = f.open(raw);
  const chosen = turn.select();
  chosen.claim("message", right.text, "a");
  chosen.claim("life", left.text);
  chosen.begin();
  const draft = f.list().find(w => w.title === right.text)!;
  f.work().control("admin", { id: draft.id, version: draft.version, op: "takeover" });
  assert.throws(chosen.check);
  chosen.finish(false, []);
  const current = f.open();
  const [message, life] = current.visible[0]!.parts;
  assert.equal(message!.state, "taken");
  assert.equal(message!.verify, true);
  assert.equal(life!.state, "open");
  const retry = current.select();
  retry.claim("life", left.text, undefined, life!.source);
  assert.doesNotThrow(retry.check);
});

test("a receipt write failure cannot reopen a successful operation for blind retry", t => {
  const f = fixture(t);
  const turn = f.open(left.text);
  const first = turn.select();
  const consume = first.claim("life", left.text);
  first.begin();
  const fault = t.mock.method(f.store, "writeAssistantWork", () => { throw Error("synthetic receipt failure"); });
  assert.throws(() => consume("saved"), /synthetic receipt failure/);
  fault.mock.restore();
  first.finish(false, []);
  assert.equal(f.list()[0]!.verify, true);
  for (const next of [turn, f.open(left.text)]) {
    const selection = next.select();
    selection.claim("life", left.text);
    assert.throws(selection.check);
  }
});

test("a grant still valid on disk stays hidden at cold start until its exact host reconnects", t => {
  const f = fixture(t);
  f.open(raw).ask({ parts: [left, right] }, render);
  const old = f.open().visible[0]!;
  const a = f.agents.shift()!;
  f.restart();
  assert.equal(f.list().length, 1);
  assert.ok(!JSON.stringify(f.open().visible).includes(right.text));
  const personal = f.open(condition);
  personal.ask({ continuation: personal.visible[0]!.id,
    parts: [{ ...left, source: old.parts[0]!.source, conditions: [condition], retireConditions: [] }] }, render);
  f.agents.unshift(a);
  const now = f.open().visible[0]!;
  assert.deepEqual(now.parts[1]!.source, old.parts[1]!.source);
  assert.equal(now.parts[0]!.source.version, 2);
  assert.ok(JSON.stringify(now.parts[0]).includes(condition));
});

test("a selected recipient succeeds, the other fails, then uses a new version within the same turn", t => {
  const f = fixture(t);
  f.grant(1);
  f.open(right.text).ask({ parts: [{ ...right, recipients: ["a", "b"] }] }, render);
  const turn = f.open("两边都拟稿。");
  const before = turn.visible[0]!;
  const original = before.parts[0]!.source;
  const pair = turn.select(before.id);
  const first = pair.claim("message", right.text, "a", original);
  pair.claim("message", right.text, "b", original);
  pair.begin();
  first("card-a");
  assert.doesNotThrow(pair.check);
  pair.finish(false, ["card-a"]);
  const after = turn.search()[0]!;
  assert.deepEqual(after.completed, ["card-a"]);
  assert.deepEqual(after.parts[0]!.recipients, ["b"]);
  const stale = turn.select();
  stale.claim("message", right.text, "b", original);
  assert.throws(stale.check);
  const next = turn.select(after.id);
  const second = next.claim("message", right.text, "b", after.parts[0]!.source);
  next.begin();
  second("card-b");
  next.finish(true, ["card-b"]);
  assert.deepEqual(turn.search(), []);
});

test("batch compare-and-swap rolls back all reservations on a stale group, even after restart", t => {
  const f = fixture(t);
  f.open(left.text).ask({ parts: [left] }, render);
  f.open(right.text).ask({ parts: [right] }, render);
  const turn = f.open();
  const prep = turn.select();
  prep.claim("life", left.text);
  prep.claim("message", right.text, "a");
  prep.check();
  f.restart();
  f.work().control("admin", { ...turn.visible[1]!.parts[0]!.source, op: "pause" });
  assert.throws(prep.begin, /别处更新/);
  f.restart();
  const after = f.open().visible;
  assert.deepEqual(after[0]!.parts[0]!.source, turn.visible[0]!.parts[0]!.source);
  assert.equal(after[0]!.parts[0]!.state, "open");
  assert.equal(after[1]!.parts[0]!.state, "paused");
});
