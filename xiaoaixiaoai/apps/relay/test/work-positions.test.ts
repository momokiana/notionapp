import assert from "node:assert/strict";
import test from "node:test";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { Permissions } from "../src/assistant/permissions.ts";
import { WorkBook, type Group, type Job } from "../src/assistant/work-book.ts";
import { WorkContext } from "../src/assistant/work-context.ts";
import { createJob } from "../src/assistant/work-details.ts";
import { isWorkPosition, workPositions } from "../src/assistant/work-positions.ts";
import { ownerQuestion } from "../src/assistant/work-question.ts";
import { isSource, WorkChoiceRequired } from "../src/assistant/work-sources.ts";

const a = "取围巾", b = "买面包", c = "送雨伞";
const life = (text: string) => ({ purpose: "life" as const, text });
const owner = (index: number) => ({ kind: "owner", item: "list", index });
const question = (index: number) => ({ kind: "question", item: "list", index });
const directory = new Map<string, number>();
const all = (groups: Group[]) => new Map(groups.flatMap(g => g.jobs.map(j => [j.source.id, j] as const)));
const positions = (groups: Group[], current = all(groups), versions = directory, allowed = (_j: Job) => true) =>
  workPositions(groups, current, versions, allowed);

function sample(texts = [a, b, c], raw = texts.join("、")) {
  const turn: AssistantItem = { role: "user", id: "list", ts: 10, text: raw };
  const jobs = texts.map(text => createJob(turn, directory, life(text)));
  const group: Group = { id: "g", owner: "admin", origin: turn.id, revision: "r", jobs,
    order: { item: turn.id, at: turn.ts, options: [...texts].reverse(),
      scope: jobs.map(j => ({ ...j.source })), grants: [], need: "times" } };
  return group;
}

test("owner spans and displayed choices are different addresses, independent of storage and scope order", () => {
  const group = sample();
  const [first, second, third] = group.jobs;
  group.jobs = [second!, third!, first!];
  const before = structuredClone(group);
  const index = positions([group]);
  for (const [i, job] of [first!, second!, third!].entries()) {
    const source = job.source;
    const addresses = index.forSource(source);
    assert.deepEqual(addresses, [question(3 - i), owner(i + 1)]);
    for (const p of addresses) {
      assert.deepEqual(index.resolve(p), source);
      assert.equal(isSource(p), false);
    }
    assert.deepEqual(index.forSource({ ...source, version: source.version + 1 }), []);
  }
  const leaked = index.forSource(first!.source);
  leaked[0]!.index = 1;
  index.resolve(question(1))!.version++;
  assert.deepEqual(index.forSource(first!.source), [question(3), owner(1)]);
  assert.deepEqual(group, before);
});

test("only exact one-based addresses can refer to a specific list", () => {
  const index = positions([sample()]);
  const good = owner(1);
  for (const invalid of [null, "1", [good], { ...good, kind: "scope" }, { ...good, item: " " },
    { ...good, version: 1 }, { ...good, total: 3 }, { index: 1, item: "list" }, Object.create(good),
    ...[0, -1, 1.1, Number.MAX_SAFE_INTEGER + 1, NaN, "1"].map(i => ({ ...good, index: i }))]) {
    assert.equal(isWorkPosition(invalid), false);
    assert.equal(index.resolve(invalid), undefined);
  }
  assert.equal(index.resolve({ ...good, item: "another" }), undefined);
  assert.equal(index.resolve(question(4)), undefined);
});

for (const split of [false, true]) {
  test("the actual question survives an unresolved correction and SQLite reload · split=" + split, t => {
    const store = new Store(":memory:");
    t.after(() => store.close());
    let clock = 100;
    const now = () => clock;
    const permissions = new Permissions(store, () => [], now);
    const ports = { store, permissions, now, items: () => [], current: () => true, mark() {} };
    const flow = new WorkContext(ports);
    const open = (id: string, text: string) =>
      flow.open("admin", { id, role: "user", ts: ++clock, text }, text, directory);
    if (split) for (const text of [c, a])
      open(text, text).ask({ parts: [{ ...life(text), source: "new" }] }, () => ({ text: "几点？" }));
    const raw = a + "、" + c;
    const turn = open("list", raw);
    const existing = turn.visible.flatMap(g => g.parts);
    const input = { need: "times", options: ["雨伞", "围巾"],
      parts: [a, c].map(text => ({ ...life(text), source: existing.find(p => p.text === text)?.source })) };
    const render = ownerQuestion(input, raw, { agents: () => [], links: () => [] }, directory);
    assert.equal(turn.ask(input, render), "「雨伞」和「围巾」，分别想定在几点？");
    const prior = positions(store.listAssistantWork<Group>()).resolve(question(1))!;
    const correction = open("correction", "按你刚才问的顺序，第一件换成买面包。");
    assert.throws(() => correction.ask({ parts: [life(b)] }, () => ({ text: "几点？" })), WorkChoiceRequired);
    clock += 86_400_000;
    const groups = new WorkBook(ports).owned("admin");
    assert.equal(groups.length, split ? 2 : 1);
    const current = positions(groups);
    assert.deepEqual(current.offered, new Set(all(groups).keys()));
    const target = groups.flatMap(g => g.jobs).find(j => j.body?.text === c)!;
    assert.equal(target.source.id, prior.id);
    assert.ok(target.source.version > prior.version);
    assert.deepEqual(current.forSource(prior), []);
    assert.deepEqual(current.resolve(question(1)), target.source);
    assert.deepEqual(current.forSource(target.source), split ? [question(1)] : [question(1), owner(2)]);
    const changedDirectory = new Map([["changed", 2]]);
    // The owner's unrelated personal work keeps its own address. Isolate
    // the legacy held copy to verify that it cannot bypass its directory.
    assert.deepEqual(positions(groups, all(groups), changedDirectory).resolve(question(1)), target.source);
    const legacy = structuredClone(groups);
    for (const group of legacy) {
      delete group.order;
      for (const job of group.jobs) delete job.question;
      for (const ref of group.reference ?? []) if (ref.order) delete ref.order.addressed;
    }
    assert.deepEqual(positions(legacy).resolve(question(1)), target.source);
    const renewed = positions(legacy, all(legacy), changedDirectory);
    assert.equal(renewed.resolve(question(1)), undefined);
    assert.equal(renewed.offered.size, 0);
    const expired = structuredClone(legacy);
    for (const group of expired) for (const job of group.jobs) delete job.unresolved;
    assert.equal(positions(expired).resolve(question(1)), undefined);
    assert.equal(positions(expired).offered.size, 0);
    const conflict = structuredClone(groups);
    const refs = conflict[0]!.reference!;
    const copy = structuredClone(refs[0]!);
    copy.order!.options.reverse();
    refs.push(copy);
    assert.equal(positions(conflict).resolve(question(1)), undefined);
    assert.equal(positions(conflict.reverse()).resolve(question(2)), undefined);
    // One group cannot revive the changed subject or renumber its sibling.
    const renamed = structuredClone(groups);
    all(renamed).get(target.source.id)!.from = { item: "later", at: ++clock };
    assert.equal(positions(renamed).resolve(question(1)), undefined);
    assert.deepEqual(positions(renamed).resolve(question(2)), current.resolve(question(2)));
    assert.equal(positions(renamed).offered.size, 0);

    // Resume from the durable records. A model can supply the sibling's
    // genuine latest source while intending the first displayed option.
    const restored = new WorkContext(ports);
    const follow = "我说的是你刚才问的第一件。";
    const resumed = restored.open("admin", { id: "resume", role: "user", ts: ++clock, text: follow }, follow, directory);
    const sibling = current.resolve(question(2))!;
    const part = { ...life(b), source: sibling, conditions: [] };
    const before = restored.list("admin");
    assert.throws(() => resumed.amend({ parts: [part] }), WorkChoiceRequired);
    assert.throws(() => resumed.amend({ parts: [{ ...part, position: question(1) }] }), WorkChoiceRequired);
    assert.deepEqual(restored.list("admin"), before);
    const changed = resumed.amend({ parts: [{ ...part, position: question(1), source: target.source }] });
    assert.equal(changed.changes[0]!.source.id, prior.id);
    assert.equal(restored.list("admin").find(j => j.id === sibling.id)?.title, a);
    assert.equal(positions(store.listAssistantWork<Group>()).resolve(question(1)), undefined);
    const remaining = resumed.search().flatMap(g => g.parts).find(p => p.source.id === sibling.id)!;
    assert.deepEqual(remaining.question, question(2));
    assert.deepEqual(positions(store.listAssistantWork<Group>()).resolve(question(2)), remaining.source);
  });
}

test("partial, ambiguous, non-subject and overlapping option sets cannot be resolved by elimination", () => {
  for (const options of [["围巾", "取围巾"], ["围巾", "围巾"], ["围巾", "没有"], ["围巾"]]) {
    const group = sample([a, b]);
    group.order!.options = options;
    assert.equal(positions([group]).resolve(question(1)), undefined);
  }
  for (const group of [sample([a, a]), sample(["面包", "买面包"]), sample([a, b, c])]) {
    if (group.jobs.length === 3) group.order!.options.pop();
    assert.equal(positions([group]).resolve(question(1)), undefined);
    assert.deepEqual(positions([group]).offered, new Set(group.jobs.map(j => j.source.id)));
  }
  const group = sample([a, b]);
  group.order!.need = "recipient";
  assert.deepEqual(positions([group]).forSource(group.jobs[0]!.source), [owner(1)]);
});

test("a stale member retires the entire question without renumbering the original list", () => {
  const group = sample();
  const [first, , last] = group.jobs;
  first!.source.version++;
  assert.equal(positions([group]).resolve(question(1)), undefined);
  assert.equal(positions([group]).offered.size, 0);
  for (const state of ["paused", "taken", "cancelled", "completed"] as const) {
    first!.state = state;
    const index = positions([group]);
    assert.equal(index.resolve(owner(1)), undefined);
    assert.deepEqual(index.forSource(last!.source), [owner(3)]);
  }
  first!.state = "open";
  first!.processing = "reservation";
  assert.equal(positions([group]).resolve(owner(1)), undefined);
});

test("no position crosses an owner, permission, duplicate identity, omitted member or snapshot boundary", () => {
  const group = sample();
  const first = group.jobs[0]!;
  const incomplete = all([group]);
  incomplete.delete(first.source.id);
  const other = { ...sample(), owner: "someone-else" };
  const duplicate = { ...group, jobs: [first], order: undefined };
  const denied = positions([group], all([group]), directory, j => j !== first);
  const omitted = positions([group], incomplete);
  const stale = positions([group], all([structuredClone(group)]));
  const mixed = positions([group, other]);
  const repeated = positions([group, duplicate]);
  first.grants = [["agent", 1]];
  for (const index of [denied, omitted, stale, mixed, repeated,
    positions([group], all([group]), new Map([["agent", 2]]))]) {
    assert.equal(index.resolve(question(1)), undefined);
    assert.equal(index.resolve(owner(3)), undefined);
    assert.equal(index.offered.size, 0);
  }
});

test("missing, repeated and overlapping spans cannot prove owner order", () => {
  const invalid = sample([a, b]);
  invalid.jobs[0]!.from.offset = -1;
  for (const group of [invalid, sample([a, a]), sample([a, "围巾"]), sample([a, b], a + b + a), sample([a, b], a)])
    assert.equal(positions([group]).resolve(owner(1)), undefined);
});

test("reusing an amendment item or wording outside its display cannot revive that display", () => {
  const group = sample();
  const [first, second, unrelated] = group.jobs;
  const change = { ...life("还相机"), item: "edit", at: 20, offset: 4 };
  const order = { item: "list", at: 10, options: [a, b],
    scope: [first!, second!].map(j => ({ id: j.source.id, item: j.from.item })) };
  delete group.order;
  group.reference = [{ item: "edit", at: 20, texts: [change.text], authored: "第一件改还相机", directory: [],
    order, fingerprint: "test" }];
  unrelated!.unresolved = [change];
  first!.unresolved = [{ ...change, item: "other" }, { ...change, text: "还镜头" }];
  assert.equal(positions([group]).resolve(question(1)), undefined);
  first!.unresolved = [change];
  assert.deepEqual(positions([group]).resolve(question(2)), second!.source);
  second!.state = "paused";
  assert.equal(positions([group]).resolve(question(1)), undefined);
});

test("a held cross-group question may have a different pending excerpt in each group", () => {
  const base = sample([a, c]);
  const { scope, options, ...questionFields } = base.order!;
  const order = { ...questionFields, options, scope: scope.map(({ id }) => ({ id, item: "list" })) };
  const edits = ["还相机", "收快递"];
  const groups = base.jobs.map((job, i): Group => {
    job.unresolved = [{ ...life(edits[i]!), item: "edit", at: 20, offset: i * 4 }];
    return { ...base, id: "g" + i, order: undefined, jobs: [job],
      reference: [{ item: "edit", at: 20, texts: edits, authored: edits.join("、"), directory: [],
        order, fingerprint: "test" }] };
  });
  const index = positions(groups);
  assert.deepEqual(index.resolve(question(1)), base.jobs[1]!.source);
  assert.deepEqual(index.offered, new Set(all(groups).keys()));
  assert.equal(positions(groups.slice(0, 1)).offered.size, 0);
  delete base.jobs[1]!.unresolved;
  assert.equal(positions(groups).offered.size, 0);
});

test("frozen owner ranks preserve holes after grant removal, never duplicate or reassign them", () => {
  const group = sample();
  group.jobs.shift();
  group.jobs.forEach((job, i) => { job.listing = { item: "list", fixed: { index: i + 2, total: 3 } }; });
  const index = positions([group]);
  assert.equal(index.resolve(owner(1)), undefined);
  assert.deepEqual(index.resolve(owner(2)), group.jobs[0]!.source);
  group.jobs[1]!.listing!.fixed!.index = 2;
  assert.equal(positions([group]).resolve(owner(2)), undefined);
  group.jobs[1]!.listing!.fixed = { index: 3, total: 4 };
  assert.equal(positions([group]).resolve(owner(2)), undefined);
});
