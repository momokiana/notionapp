import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { grantTarget, type Agent, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { Permissions } from "../src/assistant/permissions.ts";
import type { Group } from "../src/assistant/work-book.ts";
import { WorkContext } from "../src/assistant/work-context.ts";
import { ownerQuestion } from "../src/assistant/work-question.ts";
import { WorkChoiceRequired } from "../src/assistant/work-sources.ts";
import { proposal } from "../src/assistant/owner-tools.ts";
import type { WorkSession } from "../src/assistant/work-context.ts";
import { commit, finish, fixture as assistantFixture, plan, stamp, time, tool, viewer } from "./commitment-fixture.ts";
import { choiceFor } from "./work-choice-fixture.ts";

const life = (text: string, source: unknown = "new", conditions: string[] = []) =>
  ({ purpose: "life", text, source, conditions });
const first = (n: number) => "寄包裹〔" + n + "〕";
const second = (n: number) => "取围巾〔" + n + "〕";
const next = "还相机";

function offers(action: () => unknown) {
  try { action(); } catch (error) {
    assert.ok(error instanceof WorkChoiceRequired, String(error));
    return error.feedback.choices.map(row => {
      assert.ok(row.create);
      return { ...row, create: row.create };
    });
  }
  assert.fail("an unverified addition must not succeed");
}

function fixture(t: TestContext, pairs: number) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let clock = 100;
  const now = () => clock;
  const agent: Agent = { key: "a", localId: "a", deviceId: "demo", sessionKey: "a-session", source: "runtime",
    harness: "codex", status: "idle", isShell: false, title: "档案", updatedAt: clock };
  const permissions = new Permissions(store, () => [agent], now);
  const grant = () => permissions.change("admin", { op: "grant", target: grantTarget(agent), capabilities: ["read"],
    confirmed: true, previous: permissions.list()[0]?.version ?? null, expiresAt: null });
  const ports = { store, now, permissions, items: () => [], current: () => true, mark() {} };
  let flow = new WorkContext(ports);
  const open = (text: string, owner = "admin") => {
    const item: AssistantItem = { id: "item-" + ++clock, role: "user", text, ts: clock };
    return flow.open(owner, item, text, permissions.snapshot("read"));
  };
  const groups = () => store.listAssistantWork<Group>();
  const jobs = () => flow.list("admin").toSorted((a, b) => a.id.localeCompare(b.id));
  const add = (i: number) => {
    const when = "晚上七点二十三分";
    const raw = "请先记着" + first(i) + "，" + when + "。还有" + second(i) + "。";
    const turn = open(raw);
    const ask = (sources: unknown[]) => {
      const req = { need: "times", mode: "new", options: [second(i), first(i)],
        parts: [life(first(i), sources[0], [when]), life(second(i), sources[1])] };
      return turn.ask(req, ownerQuestion(req, raw, { agents: () => [], links: () => [] }, new Map()));
    };
    if (!i) return ask(["new", "new"]);
    const prior = jobs();
    const choices = offers(() => ask(["new", "new"]));
    assert.equal(choices.length, 2);
    assert.ok(choices.every(c => c.requestRequired));
    if (i > 1) assert.deepEqual(jobs(), prior);
    const answer = ask(choices.map(c => ({ ...c.create, request: raw })));
    assert.ok(!groups().some(g => g.shared));
    if (i > 1) assert.deepEqual(jobs().filter(j => prior.some(p => p.id === j.id)), prior);
    return answer;
  };
  for (let i = 0; i < pairs; ++i) add(i);
  return { jobs, groups, open, add, grant, newOwner: () => store.createDevice({ kind: "viewer", name: "second" }).device.id,
    restart: () => { clock += 86_400_000; flow = new WorkContext(ports); } };
}

test("an incomplete amendment and a simultaneous addition protect the old text through a restart", t => {
  const f = fixture(t, 2);
  const before = f.jobs();
  const turn = f.open("第二张清单你先问的那件改为还相机，顺手再添冲洗砚台。");
  const extra = "冲洗砚台";
  const choices = offers(() => turn.amend({ parts: [{ purpose: "life", text: next }, life(extra)] }));
  assert.deepEqual(choices.map(r => [r.text, r.canAdd]), [[next, true], [extra, true]]);
  assert.deepEqual(f.jobs(), before);
  assert.equal(f.groups().filter(g => g.shared).length, 2);
  f.restart();
  const resume = f.open("刚才那张清单先核对。");
  const list = resume.search({ query: first(1) })[0]!;
  assert.equal(list.order!.options[0], second(1));
  const target = list.parts.find(p => p.text === second(1))!;
  const denied = resume.select();
  denied.claim("life", target.text, undefined, target.source);
  assert.throws(denied.begin, WorkChoiceRequired);
  assert.deepEqual(f.jobs(), before);
  assert.ok(resume.search({ query: next }).some(g => g.shared?.text === next));
  assert.ok(resume.search({ query: extra }).some(g => g.shared?.text === extra));
});

test("a missing edit address cannot silently allocate an item even without competitors", t => {
  const f = fixture(t, 0);
  const turn = f.open(next);
  assert.throws(() => turn.amend({ parts: [{ purpose: "life", text: next }] }), (error: unknown) => {
    assert.ok(error instanceof WorkChoiceRequired);
    const [choice] = error.feedback.choices;
    assert.equal(choice?.canAdd, true);
    assert.deepEqual(choice?.options, []);
    return true;
  });
  assert.deepEqual(f.jobs(), []);
  turn.amend({ parts: [life(next)] });
  assert.equal(f.jobs().length, 1);
});

test("an addition across independent lists needs a complete decision but never rewrites a candidate", t => {
  const f = fixture(t, 3);
  const before = f.groups();
  const request = "三张列表保留，单独加还相机。";
  const turn = f.open(request);
  const ask = (source: unknown) => turn.ask({ parts: [life(next, source)] }, () => ({ text: "几点？" }));
  const [row] = offers(() => ask("new"));
  assert.equal(row!.create.new.length, 6);
  assert.equal(row!.create.snapshot, undefined);
  assert.deepEqual(f.groups().filter(g => !g.shared), before);
  assert.equal(f.groups().filter(g => g.shared).length, 1);
  assert.throws(() => ask({ new: row!.create.new.slice(1), request }), /变化或失效/);
  for (const missing of [row!.create, { ...row!.create, request: next }, { ...row!.create, request: "新增还相机" }]) {
    const [again] = offers(() => ask(missing));
    assert.equal(again!.requestRequired, true);
    assert.deepEqual(again!.create, row!.create);
    assert.deepEqual(f.groups().filter(g => !g.shared), before);
    assert.equal(f.groups().filter(g => g.shared).length, 1);
  }
  assert.equal(ask({ ...row!.create, new: row!.create.new.toReversed(), request }), "几点？");
  assert.deepEqual(f.groups().slice(0, before.length), before);
  assert.ok(!f.groups().some(g => g.shared));
  assert.equal(f.jobs().filter(j => j.title === next).length, 1);
});

test("a bounded offer covers every current version beyond the search page, including at reservation", t => {
  const f = fixture(t, 15);
  const before = f.jobs();
  const raw = "增加还相机和送面包。";
  const turn = f.open(raw);
  assert.equal(turn.visible.length, 12);
  const amend = (source: unknown, text = next) => turn.amend({ parts: [life(text, source)] });
  const [row] = offers(() => amend("new"));
  const create = row!.create;
  const separate = { ...create, request: raw };
  assert.equal(row!.more, 24);
  assert.equal(create.new.length, 6);
  assert.equal(typeof create.snapshot, "string");
  assert.ok(proposal({ life: [{ op: "todo", text: next, source: separate }] }));
  assert.deepEqual(offers(() => amend("new"))[0]!.create, create);
  assert.equal(f.groups().filter(g => g.shared).length, 1);
  for (const bad of [{ new: create.new, request: raw }, { ...separate, new: create.new.slice(1) },
    { ...separate, snapshot: "x".repeat(36) }, { ...separate, extra: true }])
    assert.throws(() => amend(bad), /变化或失效/);
  assert.throws(() => amend(separate, "送面包"), /变化或失效/);
  assert.throws(() => f.open(raw).amend({ parts: [life(next, separate)] }), /变化或失效/);
  assert.deepEqual(f.jobs(), before);
  const timer = turn.select();
  timer.claim("life", next, undefined, separate);
  timer.check();
  const outside = before.find(j => j.title === first(8))!;
  assert.ok(!create.new.some(s => s.id === outside.id));
  const control = f.open("暂停后恢复");
  control.control({ id: outside.id, version: outside.version, op: "pause" });
  const paused = control.search({ query: outside.title })[0]!.parts[0]!.source;
  control.control({ ...paused, op: "resume" });
  assert.throws(timer.begin, /变化或失效/);
  assert.throws(() => amend(separate), /变化或失效/);
  const [fresh] = offers(() => amend("new"));
  assert.notEqual(fresh!.create.snapshot, create.snapshot);
  const ready = turn.select();
  const receipt = ready.claim("life", next, undefined, { ...fresh!.create, request: raw });
  ready.begin();
  receipt("clock-receipt");
  ready.finish(true, ["clock-receipt"]);
  f.restart();
  assert.ok(!f.groups().some(g => g.shared));
  assert.equal(f.jobs().filter(j => j.state === "completed" && j.title === next).length, 1);
  assert.equal(f.jobs().length, 31);
});

test("an unlocated correction blocks old work after restart, then changes only the first displayed address", t => {
  const f = fixture(t, 10);
  const prior = f.jobs();
  const text = "按你最后那张问题的顺序，第一件改成还相机，记得凭证。";
  const attempt = f.open(text);
  const [row] = offers(() => attempt.amend({ parts: [life(next, "new", ["记得凭证"])] }));
  const held = f.groups();
  assert.equal(held.filter(g => g.shared).length, 1);
  assert.ok(held.every(g => g.jobs.every(j => !j.unresolved)));
  f.restart();
  const turn = f.open("就是你问我的第一件。");
  const [change] = turn.search({ query: next }).flatMap(group => group.shared ?? []);
  assert.equal(change?.text, next);
  assert.deepEqual(change.conditions, ["记得凭证"]);
  const list = turn.search({ query: first(9) })[0]!;
  assert.equal(list.order!.options[0], second(9));
  const position = { kind: "question", item: list.order!.item, index: 1 };
  const [sibling, target] = list.parts;
  assert.equal(target!.ordinal!.index, 2);
  const old = turn.select();
  old.claim("life", target!.text, undefined, target!.source);
  assert.throws(old.begin, WorkChoiceRequired);
  const edit = (source: unknown, at: unknown = position) => turn.amend({
    parts: [{ ...life(next, source), position: at }],
  });
  assert.throws(() => turn.amend({ parts: [life(next, row!.create)] }), /变化或失效/);
  assert.throws(() => edit(sibling!.source, position), WorkChoiceRequired);
  assert.throws(() => edit(target!.source, { ...position, kind: "owner" }), WorkChoiceRequired);
  assert.deepEqual(f.groups(), held);
  const updated = edit(target!.source).changes[0]!;
  assert.equal(updated.source.id, target!.source.id);
  f.restart();
  assert.deepEqual(f.jobs().filter(j => j.id !== updated.source.id), prior.filter(j => j.id !== updated.source.id));
  assert.deepEqual(f.jobs().find(j => j.id === updated.source.id)?.details, ["记得凭证"]);
  assert.ok(!f.groups().some(g => g.shared));
});

for (const change of ["new hold", "old version", "other owner"] as const) {
  test("read-only competitors are checked in the same SQLite transaction as the reservation · " + change, t => {
    const f = fixture(t, 9);
    const request = "单独加还相机。";
    const turn = f.open(request);
    const [offer] = offers(() => turn.amend({ parts: [life(next)] }));
    const plan = turn.select();
    plan.claim("life", next, undefined, { ...offer!.create, request });
    plan.check();
    f.restart();
    if (change === "other owner") {
      const other = f.open("领取门卡", f.newOwner());
      assert.deepEqual(other.visible, []);
      other.amend({ parts: [life("领取门卡")] });
      plan.begin();
      plan.finish(false, []);
      f.restart();
      assert.equal(f.jobs().filter(j => j.title === next).length, 1);
      assert.ok(!f.groups().some(g => g.shared));
      return;
    }
    if (change === "new hold") {
      const second = f.open("那天说的第二件改成还钥匙。");
      offers(() => second.amend({ parts: [life("还钥匙")] }));
    } else {
      const second = f.open("暂停");
      const last = second.search({ query: first(8) })[0]!.parts[0]!;
      second.control({ ...last.source, op: "pause" });
    }
    const after = f.groups();
    assert.throws(plan.begin, /别处更新/);
    assert.deepEqual(f.groups(), after);
    assert.ok(!f.jobs().some(j => j.title === next || j.verify));
  });
}

test("keep removes exactly one unlocated amendment without changing its candidates or executing them", t => {
  const f = fixture(t, 3);
  const originals = f.groups();
  const extra = "取电影票";
  const before = f.open("前面两件改为还相机、取电影票。");
  offers(() => before.amend({ parts: [life(next), life(extra)] }));
  f.restart();
  const turn = f.open("刚才相机那句撤回。");
  const [hold] = turn.search({ query: next }).flatMap(g => g.shared ?? []);
  const source = turn.search({ query: first(2) })[0]!.parts[0]!.source;
  const keep = (text?: string) => turn.control({ op: "keep", ...source, item: hold!.item, text });
  assert.throws(() => keep(), /变化或失效/);
  keep(next);
  assert.throws(() => keep(next), /变化或失效/);
  assert.deepEqual(f.groups().filter(g => !g.shared), originals);
  const pending = turn.select();
  pending.claim("life", first(2), undefined, source);
  assert.throws(pending.begin, WorkChoiceRequired);
  keep(extra);
  assert.deepEqual(f.groups(), originals);
  f.restart();
  assert.equal(f.jobs().length, 6);
});

test("a page filled with pending excerpts still permits recovery of the earliest one after restart", t => {
  const f = fixture(t, 9);
  const prior = f.jobs();
  const names = Array.from({ length: 16 }, (_, i) => "领取凭证〔" + i + "〕");
  const ask = f.open(names.join("、"));
  const initial = offers(() => ask.amend({ parts: names.map(text => life(text)) }));
  assert.equal(initial.length, names.length);
  f.restart();
  const request = "第一项是独立新加，原来那些全部保留。";
  const turn = f.open(request);
  assert.ok(turn.visible.every(g => !g.parts.length));
  const text = names[0]!;
  const page = turn.search({ query: text });
  assert.equal(page.flatMap(g => g.parts).length, prior.length);
  assert.equal(page.filter(g => g.shared).length, 1);
  const add = (source: unknown) => turn.amend({ parts: [life(text, source)] });
  assert.throws(() => add({ ...initial[0]!.create, request }), /变化或失效/);
  const [renewed] = offers(() => add("new"));
  assert.notEqual(renewed!.create.snapshot, initial[0]!.create.snapshot);
  add({ ...renewed!.create, request });
  assert.equal(f.groups().filter(g => g.shared).length, names.length - 1);
  assert.deepEqual(f.jobs().filter(j => j.title !== text), prior);
});

test("renewal drops a shared outbound excerpt and its context, leaving independent private work alone", t => {
  const f = fixture(t, 2);
  const before = f.jobs();
  f.grant();
  const message = (text: string, source: unknown = "new") => ({ purpose: "message", text, source, recipients: ["a"] });
  for (let i = 0; i < 2; ++i) {
    const a = "核对第" + i + "页", b = "保留第" + i + "页";
    const turn = f.open(a + "、" + b);
    const add = (sources: unknown[] = []) => turn.amend({ parts: [message(a, sources[0]), message(b, sources[1])] });
    if (i === 0) add();
    else add(offers(add).map(row => row.create));
  }
  const secret = "重新核对目录";
  const amend = f.open("第一条改成" + secret);
  const [row] = offers(() => amend.amend({ parts: [message(secret)] }));
  assert.ok(f.groups().some(g => g.shared?.excerpt.text === secret));
  assert.deepEqual(f.jobs().filter(j => before.some(b => j.id === b.id)), before);
  f.grant();
  assert.throws(() => amend.amend({ parts: [message(secret, row!.create)] }), /变化或失效/);
  f.restart();
  assert.throws(() => f.open(secret).amend({ parts: [message(secret, row!.create)] }), /变化或失效/);
  assert.deepEqual(f.jobs(), before);
  assert.ok(!JSON.stringify(f.groups()).includes(secret));
  assert.deepEqual(f.open("继续").search({ query: secret }), []);
});

test("Assistant can save another full list, then commit one independent reminder and observe its receipt", async t => {
  const f = assistantFixture(t, []);
  const jobs = () => f.assistant.state(viewer.id).works!.toSorted((a, b) => a.id.localeCompare(b.id));
  const list = (n: number) => Array.from({ length: 16 }, (_, i) => "归还图书〔" + n + "-" + i + "〕");
  const save = (parts: unknown[]) => tool("ask_owner", { need: "defer", mode: "new", parts });
  f.enqueue(save(list(1).map(text => life(text))));
  await f.send("先记着" + list(1).join("、"));
  assert.equal(jobs().length, 16);
  const secondRequest = "之前那批都留着。还要记着" + list(2).join("、");
  f.enqueue(tool("search_work"), req => {
    const blocks = req.messages.at(-1)?.content;
    assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result");
    const visible: WorkSession["visible"] = JSON.parse(blocks[0].content.split("\n")[0]!);
    const keep = { new: visible.flatMap(g => g.parts.map(p => p.source)), request: secondRequest };
    return save(list(2).map(text => life(text, keep)));
  });
  await f.send(secondRequest);
  const firstTwo = jobs();
  assert.equal(firstTwo.length, 32);
  const thirdRequest = "仍然分开记，第三批" + list(3).join("、");
  f.enqueue(save(list(3).map(text => life(text))), req => save(list(3).map(text => {
    const row = choiceFor(req, text);
    assert.ok(row.create && row.requestRequired);
    return life(text, { ...row.create, request: thirdRequest });
  })));
  await f.send(thirdRequest);
  const prior = jobs();
  assert.equal(prior.length, 48);
  assert.deepEqual(prior.filter(j => firstTwo.some(b => j.id === b.id)), firstTwo);
  const reminder = (source: unknown) => plan({ life: [{ op: "reminder", text: next, at: time(15), source }] });
  let observed = false;
  f.enqueue(reminder("new"), req => {
    const row = choiceFor(req, next);
    assert.equal(row.more, 42);
    assert.ok(row.create?.snapshot);
    assert.deepEqual(jobs(), prior);
    assert.deepEqual(f.assistant.state().affairs, []);
    return reminder({ ...row.create, request: "另外今天下午三点提醒我还相机。" });
  }, commit(), req => {
    const blocks = req.messages.at(-1)?.content;
    assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result" && !blocks[0].is_error);
    assert.equal(JSON.parse(blocks[0].content).status, "applied");
    observed = true;
    return finish();
  });
  await f.send("上面三批先不办，另外今天下午三点提醒我还相机。");
  assert.equal(f.pending(), 0);
  assert.equal(observed, true);
  assert.deepEqual(jobs().filter(j => j.state === "open"), prior);
  assert.deepEqual(f.assistant.state().affairs!.map(a => [a.text, a.dueAt]), [[next, stamp(15)]]);
  assert.deepEqual([f.sends, f.reads], [[], []]);
});
