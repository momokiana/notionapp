import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { grantTarget, type Agent, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { WorkContext, type WorkSession } from "../src/assistant/work-context.ts";
import { WorkChoiceRequired } from "../src/assistant/work-sources.ts";
import { ChoiceRequired } from "../src/assistant/tool-choice.ts";
import { ownerQuestion } from "../src/assistant/work-question.ts";
import { Permissions } from "../src/assistant/permissions.ts";
import { fixture, finish, grant, tool, viewer } from "./commitment-fixture.ts";

const original = "取胶片", other = "寄包裹", replacement = "还相机", another = "收快递";
const phrase = "第一件改成还相机，第二件保持不动。";
const options = [other, original];
const life = (text: string, source?: unknown) => ({ purpose: "life", text, source });
const question = () => ({ text: "几点？" });

// Derive both the address and the current source from the model's view.
// The expected title is independent of the order in which tools wrote rows.
function ownerTarget(turn: WorkSession, index: number, title: string) {
  const matches = turn.search().flatMap(g => g.parts).filter(p => p.ordinal?.index === index);
  assert.equal(matches.length, 1);
  const part = matches[0]!;
  assert.equal(part.text, title);
  return { source: part.source, position: { kind: "owner", item: part.ordinal!.item, index } };
}

function questionTarget(turn: WorkSession, order: WorkSession["visible"][number]["order"], index: number, title: string) {
  assert.ok(order);
  assert.equal(order.options[index - 1], title);
  const matches = turn.search().flatMap(g => g.parts).filter(p => p.text === title);
  assert.equal(matches.length, 1);
  return { source: matches[0]!.source, position: { kind: "question", item: order.item, index } };
}

function work(t: TestContext, transcript = false) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let clock = 10_000;
  const now = () => clock;
  const owner = viewer.id;
  const agent: Agent = { key: "a", localId: "a", deviceId: "test", sessionKey: "a-session",
    source: "runtime", harness: "codex", status: "idle", isShell: false, title: "档案", updatedAt: clock };
  const permissions = new Permissions(store, () => [agent], now);
  permissions.change(owner, { op: "grant", target: grantTarget(agent), capabilities: ["read"],
    confirmed: true, previous: null, expiresAt: null });
  const entries: AssistantItem[] = [];
  const ports = { store, now, permissions, items: () => entries, current: () => true, mark() {} };
  let book = new WorkContext(ports);
  const open = (text = "继续", actor = owner, quote = "") => {
    const item: AssistantItem = { role: "user", id: "owner-" + ++clock, ts: clock, text: quote + text };
    if (transcript) entries.push(item);
    return book.open(actor, item, text, permissions.snapshot("read"));
  };
  const current = (title: string) => {
    const row = book.list(owner).find(x => x.title === title)!;
    return { id: row.id, version: row.version };
  };
  const control = (title: string, op: "pause" | "resume" | "takeover" | "cancel") =>
    book.control(owner, { ...current(title), op });
  const begin = (split: boolean) => {
    const input = "提醒我取胶片和寄包裹，时间晚点说。";
    const parts = [life(original), life(other)];
    if (split) for (const part of parts) open(part.text).ask({ parts: [{ ...part, source: "new" }], mode: "new" }, question);
    const turn = open(input);
    const request = { need: "times", options,
      parts: split ? parts.map(p => life(p.text, current(p.text))) : parts };
    const render = ownerQuestion(request, input, { agents: () => [], links: () => [] }, new Map());
    assert.equal(turn.ask(request, render), "「寄包裹」和「取胶片」，分别想定在几点？");
  };
  const hold = (raw = phrase, texts = [replacement]) => {
    const turn = open(raw);
    assert.throws(() => turn.ask({ parts: texts.map(text => life(text)) }, question), WorkChoiceRequired);
  };
  return { open, current, control, begin, hold, entries, list: () => book.list(owner),
    secondOwner: () => store.createDevice({ kind: "viewer", name: "second" }).device.id,
    renew: () => permissions.change(owner, { op: "grant", target: grantTarget(agent), capabilities: ["read"],
      confirmed: true, previous: permissions.list()[0]!.version, expiresAt: null }),
    restart() { clock += 86_400_000; book = new WorkContext(ports); } };
}

for (const split of [false, true]) {
  test("an unanswered ordinal retains the displayed order and the owner's clause across restart · split=" + split, t => {
    const f = work(t);
    f.begin(split);
    const old = f.current(other);
    f.hold("先不提那段私事。" + phrase + "别把后记带过去。");
    f.restart();
    const turn = f.open("刚改的那一件定在下午五点吧。");
    const visible = turn.search({ query: "第一件" });
    assert.ok(visible.length);
    const refs = visible.flatMap(g => g.reference ?? []);
    assert.ok(refs.some(n => n.authored.includes("第一件改成还相机")));
    assert.ok(refs.some(n => n.order?.options.join() === options.join()));
    assert.ok(turn.search({ query: replacement }).every(g => g.reference?.every(n => !n.context)));
    assert.doesNotMatch(JSON.stringify(visible), /私事|后记/);
    const rejected = turn.select();
    rejected.claim("life", replacement, undefined, old);
    assert.throws(rejected.begin);
    const quote = turn.select();
    quote.claim("life", "第一件改成还相机", undefined, f.current(other));
    assert.throws(quote.begin);
    const unresolved = turn.select();
    unresolved.claim("life", replacement, undefined, f.current(other));
    assert.throws(unresolved.begin, /旧委托的改动/);
    const display = refs.find(n => n.authored.includes("第一件改成还相机"))?.order;
    const updated = turn.amend({ parts: [{ ...life(replacement), ...questionTarget(turn, display, 1, other),
      conditions: ["下午五点"] }] });
    const chosen = turn.select();
    const save = chosen.claim("life", replacement, undefined, updated.changes[0]!.source);
    chosen.begin();
    save("receipt");
    chosen.finish(true, ["receipt"]);
    f.restart();
    assert.equal(f.current(replacement).id, old.id);
    assert.equal(f.list().find(w => w.title === original)?.state, "open");
    assert.doesNotMatch(JSON.stringify(f.open().visible), /第一件改成|还相机|寄包裹/);
  });

  for (const op of ["pause", "takeover"] as const) {
    for (const decision of ["edit", "keep", "apply"] as const) {
      test("settling an alternative removes held copies without taking control · " + [split, op, decision], t => {
        const f = work(t);
        f.begin(split);
        f.hold();
        f.control(original, op);
        f.restart();
        const paused = f.current(original);
        const turn = f.open("就前面那版。");
        const selected = f.current(other);
        if (decision === "edit") turn.ask({ parts: [life(replacement, selected)] }, question);
        if (decision === "keep") {
          const item = turn.visible.flatMap(g => g.parts).find(p => p.text === other)!.unresolved![0]!.item;
          turn.control({ ...selected, item, op: "keep" });
        }
        if (decision === "apply") {
          const pending = turn.select();
          pending.claim("life", replacement, undefined, selected);
          assert.throws(pending.check, /旧委托的改动/);
          assert.deepEqual(f.current(original), paused);
          const updated = turn.amend({ parts: [{ ...life(replacement, selected), conditions: [] }] });
          const afterEdit = f.current(original);
          const plan = turn.select();
          const save = plan.claim("life", replacement, undefined, updated.changes[0]!.source);
          plan.check();
          assert.deepEqual(f.current(original), afterEdit);
          plan.begin();
          save("saved");
          plan.finish(true, ["saved"]);
        }
        f.restart();
        const held = f.list().find(w => w.id === paused.id)!;
        assert.equal(held.state, op === "pause" ? "paused" : "taken");
        assert.ok(held.version > paused.version);
        assert.deepEqual(held.details?.filter(x => x.includes(replacement)) ?? [], []);
        f.control(original, "resume");
        const resumed = f.open("剩下的定在六点。");
        const ref = f.current(original);
        const replay = resumed.select();
        replay.claim("life", replacement, undefined, ref);
        assert.throws(replay.begin);
        const plan = resumed.select();
        const save = plan.claim("life", original, undefined, ref);
        plan.begin();
        save("remaining");
        plan.finish(true, ["remaining"]);
        assert.equal(f.list().find(w => w.id === paused.id)?.state, "completed");
      });
    }
  }
}

test("two changes keep the owner's ordering when the model reverses both batches", t => {
  const f = work(t);
  const first = f.open("先取胶片再寄包裹。");
  first.ask({ parts: [life(other), life(original)] }, question);
  const a = f.current(original), b = f.current(other);
  f.hold("第一件改成还相机，第二件换成收快递。", [another, replacement]);
  f.restart();
  const turn = f.open("一起定好吧。");
  const [c, d] = turn.visible[0]!.parts;
  assert.ok(d!.from.offset! < c!.from.offset!);
  const ref = turn.visible[0]!.reference!;
  assert.deepEqual(ref.map(r => r.authored), ["第一件改成还相机，", "第二件换成收快递。"]);
  const unresolved = turn.select();
  unresolved.claim("life", another, undefined, f.current(other));
  unresolved.claim("life", replacement, undefined, f.current(original));
  assert.throws(unresolved.begin, /旧委托的改动/);
  turn.amend({ parts: [{ ...life(another), ...ownerTarget(turn, 2, other), conditions: [] },
    { ...life(replacement), ...ownerTarget(turn, 1, original), conditions: [] }] });
  const planned = turn.select();
  const applyB = planned.claim("life", another, undefined, f.current(another));
  const applyA = planned.claim("life", replacement, undefined, f.current(replacement));
  planned.begin();
  applyA("a");
  applyB("b");
  planned.finish(true, ["a", "b"]);
  f.restart();
  assert.equal(f.current(another).id, b.id);
  assert.equal(f.current(replacement).id, a.id);
  assert.deepEqual(f.open().visible, []);
});

test("a repeated proposed phrase cannot identify a clause or disclose every matching sentence", t => {
  const f = work(t);
  f.begin(false);
  f.hold("第一段是还相机。私人后记也提了还相机。");
  f.restart();
  const found = f.open().search({ query: replacement });
  assert.equal(found.length, 1);
  assert.doesNotMatch(JSON.stringify(found), /第一段|私人后记/);
  assert.ok(found[0]!.parts.every(p => p.unresolved?.[0]?.offset === undefined));
});

test("the model sees only the relevant correction clause, stripped permanently after a grant changes", async t => {
  const f = fixture(t);
  f.enqueue(tool("ask_owner", { need: "times", options, parts: [life(original), life(other)] }));
  await f.send("提醒我取胶片和寄包裹。");
  f.enqueue(tool("ask_owner", { need: "time", parts: [life(replacement)] }), finish());
  await f.send("> 引文留在手机\n\n第一件改成还相机，另外还有一条不相关的事。");
  f.enqueue(finish());
  await f.send("那件呢？");
  const system = f.requests.at(-1)!.system;
  assert.match(system, /第一件改成还相机/);
  assert.doesNotMatch(system, /引文留在手机|不相关的事/);
  f.revoke();
  grant(f.assistant, f.agent);
  f.enqueue(tool("search_work"), finish());
  await f.send("刚才的改动呢？");
  const after = JSON.stringify(f.requests.at(-1));
  assert.doesNotMatch(after, /第一件改成|引文留在手机|不相关的事/);
  assert.match(after, /还相机/);
  assert.deepEqual([f.sends, f.reads], [[], []]);
});

test("lookup of an exact unresolved excerpt recovers only its surrounding owner sentence", async t => {
  const f = fixture(t);
  const incident = "第一件，改成还相机，时间是后天晚上七点。";
  f.enqueue(tool("ask_owner", { need: "times", options, parts: [life(original), life(other)] }));
  await f.send("提醒我取胶片和寄包裹。");
  f.enqueue(tool("ask_owner", { need: "time", parts: [life(replacement)] }), finish());
  await f.send("> 手工引用：" + replacement + "\n\n前面的话跟改动无关。" + incident + "后一件是私人安排。");
  const request = async (query: string) => {
    f.enqueue(tool("search_work", { query }), finish());
    await f.send("看看刚才的原话。");
    const last = f.requests.at(-1)!;
    return { result: JSON.stringify(last.messages.at(-1)), system: last.system };
  };
  const broad = await request("相机");
  assert.doesNotMatch(broad.result + broad.system, /第一件，|后天晚上七点/);
  const exact = await request(replacement);
  assert.ok(exact.result.includes(incident));
  assert.doesNotMatch(exact.system, /第一件，|后天晚上七点/);
  assert.doesNotMatch(exact.result, /手工引用|前面的话|私人安排/);
  const earlier = f.assistant.state().items.find(x => x.role === "user" && x.text.includes(incident))!;
  const before = earlier.text;
  earlier.text = before.replace("后天晚上七点", "临时改为八点");
  const changed = await request(replacement);
  assert.doesNotMatch(changed.result, /临时改为八点|后天晚上七点/);
  earlier.text = before;
  f.revoke();
  grant(f.assistant, f.agent);
  const renewed = await request(replacement);
  assert.doesNotMatch(renewed.result, /第一件，|后天晚上七点/);
  assert.deepEqual([f.sends, f.reads], [[], []]);
});

for (const purpose of ["message", "instruction"] as const) {
  test("editing a settled appointment protects its owner span without creating work · " + purpose, t => {
    const f = work(t);
    const turn = f.open("把已有的提醒改成还相机。");
    const mixed = turn.select();
    mixed.quoteLife(replacement);
    mixed.claim(purpose, "相机", "a");
    assert.throws(mixed.check, /重叠/);
    assert.throws(mixed.begin, /重叠/);
    const edit = turn.select();
    for (const invalid of ["", "相机。今天", "那件旧事", "x".repeat(501)]) assert.throws(() => edit.quoteLife(invalid));
    edit.quoteLife(replacement);
    edit.check();
    assert.throws(() => edit.quoteLife(replacement));
    edit.begin();
    edit.check();
    edit.finish(false, []);
    assert.deepEqual(f.list(), []);
    const late = turn.select();
    late.claim(purpose, replacement, "a");
    assert.throws(late.begin, /重叠/);
    const add = turn.select();
    add.claim("life", replacement);
    assert.throws(add.begin, /处理记录/);
    const retryEdit = turn.select();
    retryEdit.quoteLife(replacement);
    retryEdit.begin();
    retryEdit.finish(true, ["existing-reminder"]);
    f.restart();
    assert.deepEqual(f.list(), []);
  });
}

test("an earlier message reservation fences an edit even after preflight, while two distinct occurrences work", t => {
  for (const repeat of [false, true]) {
    const f = work(t);
    const turn = f.open("告诉档案：还相机。" + (repeat ? "再把原来的提醒改成还相机。" : ""));
    const edit = turn.select();
    edit.quoteLife(replacement);
    edit.check();
    const draft = turn.select();
    const saved = draft.claim("message", replacement, "a");
    draft.begin();
    saved("draft");
    draft.finish(true, ["draft"]);
    if (!repeat) assert.throws(edit.begin, /重叠/);
    else {
      edit.begin();
      edit.finish(true, ["existing-reminder"]);
    }
    f.restart();
    assert.deepEqual(f.list().map(w => w.state), ["completed"]);
  }
});

test("a nonterminal correction resolves a disputed sibling and permits a same-turn receipt on the first job", t => {
  const f = work(t);
  const scarf = "去洗衣房取围巾", parcel = "替邻居收快递", tea = "给茶馆买桂花", umbrella = "替邻居带雨伞";
  const when = "今晚十九点二十三分", shared = "今晚见面前";
  f.open(shared + "，" + [scarf, parcel, tea].join("、")).ask({ need: "defer", mode: "new",
    parts: [scarf, parcel, tea].map(text => ({ ...life(text), conditions: [shared] })) }, question);
  const originalParcel = f.current(parcel);
  const turn = f.open("第二件，改成替邻居带雨伞，时间还是没定。最后那件先暂停。围巾想好啦，" + when + "。");
  assert.throws(() => turn.ask({ need: "defer", parts: [life(umbrella)] }, question), WorkChoiceRequired);
  turn.control({ ...f.current(tea), op: "pause" });
  const blocked = turn.select();
  const old = f.current(scarf);
  blocked.claim("life", scarf, undefined, old);
  assert.throws(blocked.check, WorkChoiceRequired);
  const proposal = [
    { ...life(umbrella), ...ownerTarget(turn, 2, parcel), conditions: ["时间还是没定"], retireConditions: [] },
    { ...life(scarf, old), conditions: [when], retireConditions: [] },
  ];
  const updated = turn.amend({ parts: proposal });
  assert.deepEqual(updated.changes, [
    { text: umbrella, previous: parcel, source: f.current(umbrella), created: false },
    { text: scarf, source: f.current(scarf), created: false },
  ]);
  assert.equal(updated.changes[0]!.source.id, originalParcel.id);
  assert.match(updated.detail, /「替邻居收快递」改为「替邻居带雨伞」/);
  assert.doesNotMatch(updated.detail, /[？?]|提醒已|已安排|已执行|已发送|已完成|时间还是没定/);
  assert.equal(turn.immediate.length + turn.effects.cards.length + turn.effects.appointments.length, 0);
  const fresh = turn.search()[0]!;
  assert.deepEqual(fresh.completed, []);
  assert.deepEqual(fresh.parts.map(p => [p.text, p.state]), [[scarf, "open"], [umbrella, "open"], [tea, "paused"]]);
  assert.deepEqual(fresh.parts.map(p => p.conditions.map(c => c.authored)), [[shared, when], [shared, "时间还是没定"], [shared]]);
  assert.ok(!fresh.reference && !fresh.parts.some(p => p.unresolved));
  assert.throws(() => turn.amend({ parts: proposal }));
  assert.throws(blocked.begin);
  const plan = turn.select();
  const save = plan.claim("life", scarf, undefined, updated.changes[1]!.source);
  plan.begin();
  save("scarf-receipt");
  plan.finish(true, ["scarf-receipt"]);
  f.restart();
  const remaining = f.open().visible[0]!;
  assert.deepEqual(remaining.completed, ["scarf-receipt"]);
  assert.deepEqual(remaining.parts.map(p => [p.text, p.state]), [[umbrella, "open"], [tea, "paused"]]);
  assert.doesNotMatch(JSON.stringify(remaining), /收快递|围巾|十九点|unresolved/);
});

test("a bare sibling source cannot replace the first displayed item or rotate unrelated work", t => {
  const f = work(t);
  const separate = "借画册";
  f.open("另记一件借画册。").amend({ parts: [life(separate, "new")] });
  f.begin(true);
  const turn = f.open("第一件改为还相机。另加一件收快递。");
  const order = turn.visible.find(g => g.order)?.order;
  const first = questionTarget(turn, order, 1, other);
  const second = questionTarget(turn, order, 2, original);
  const outside = turn.visible.flatMap(g => g.parts).find(p => p.text === separate)!;
  const before = f.list();
  const amend = (target: { source: typeof first.source; position?: unknown }) =>
    turn.amend({ parts: [{ ...life(replacement), ...target, conditions: [] }] });
  assert.throws(() => amend({ source: first.source, position: { ...first.position, item: outside.from.item } }),
    /已变化或失效/);
  assert.deepEqual(turn.search(), turn.visible);
  for (const wrong of [
    { source: second.source, position: first.position },
    { source: first.source, position: second.position },
  ]) {
    assert.throws(() => amend(wrong), WorkChoiceRequired);
    assert.deepEqual(f.list(), before);
    assert.deepEqual(turn.search().filter(g => !g.shared), turn.visible);
    assert.deepEqual(turn.search().flatMap(g => g.shared?.text ?? []), [replacement]);
  }
  let repair: typeof first | undefined;
  assert.throws(() => amend({ source: second.source }), (error: unknown) => {
    assert.ok(error instanceof WorkChoiceRequired);
    const [issue] = error.feedback.choices;
    assert.equal(issue?.canAdd, false);
    assert.equal(issue.options.length, 2);
    const chosen = issue.options.find(o => o.text === other)!;
    assert.equal(chosen.source.id, first.source.id);
    assert.deepEqual(chosen.positions, [first.position]);
    repair = { source: chosen.source, position: chosen.positions[0]! };
    return true;
  });
  assert.ok(repair);
  assert.deepEqual(f.current(separate), outside.source);
  assert.deepEqual(f.list().map(w => w.title).sort(), [original, other, separate].sort());
  assert.deepEqual(repair.source, first.source);
  const changed = amend(repair);
  assert.equal(changed.changes[0]!.source.id, first.source.id);
  f.restart();
  assert.equal(f.current(replacement).id, first.source.id);
  assert.equal(f.current(original).id, second.source.id);
  assert.deepEqual(f.current(separate), outside.source);
});

test("a matching owner position leaves its unedited sibling at the very same version", t => {
  const f = work(t);
  f.begin(false);
  const turn = f.open("按我一开始说的，第二件改成还相机。");
  const target = ownerTarget(turn, 2, other);
  const untouched = ownerTarget(turn, 1, original);
  const before = f.list();
  assert.throws(() => turn.amend({ parts: [{ ...life(replacement), ...target,
    position: { ...target.position, kind: "question" }, conditions: [] }] }), WorkChoiceRequired);
  assert.deepEqual(f.list(), before);
  turn.amend({ parts: [{ ...life(replacement), ...target, conditions: [] }] });
  f.restart();
  assert.deepEqual(f.current(original), untouched.source);
  assert.equal(f.current(replacement).id, target.source.id);
});

test("a source and a different live position cannot leave either prior body executable across restart", t => {
  const f = work(t);
  f.begin(false);
  const request = f.open("刚才你问的第一项改成还相机。");
  const target = questionTarget(request, request.visible[0]!.order, 1, other);
  const wrong = { ...life(replacement, f.current(original)), position: target.position, conditions: [] };
  assert.throws(() => request.amend({ parts: [wrong] }), WorkChoiceRequired);
  f.restart();
  for (const title of [original, other]) {
    const old = f.open().select();
    old.claim("life", title, undefined, f.current(title));
    assert.throws(old.begin, WorkChoiceRequired);
  }
  f.open("按刚才问的第一项改好。").amend({ parts: [{ ...wrong, ...target }] });
  assert.equal(f.current(replacement).id, target.source.id);
  assert.ok(!f.open().search().some(g => g.shared));
});

test("settling one of two amendments preserves the other choice without executing either", t => {
  const f = work(t);
  f.begin(false);
  const turn = f.open("你刚才问的第一件改为还相机，第二件改为收快递。");
  assert.throws(() => turn.amend({ parts: [life(replacement, "new"), life(another, "new")] }), WorkChoiceRequired);
  f.restart();
  const next = f.open("分开来，先改你问的第一件。");
  const display = next.visible[0]!.reference![0]!.order;
  const prior = questionTarget(next, display, 1, other);
  next.amend({ parts: [{ ...life(replacement), ...prior, conditions: [] }] });
  assert.equal(f.current(replacement).id, prior.source.id);
  f.restart();
  const later = f.open("我最先说的那件也改好。");
  const part = later.search().flatMap(g => g.parts).find(p => p.text === original)!;
  assert.deepEqual(part.unresolved?.map(a => a.text), [another]);
  const old = later.select();
  old.claim("life", original, undefined, part.source);
  assert.throws(old.begin, WorkChoiceRequired);
  later.amend({ parts: [{ ...life(another), ...ownerTarget(later, 1, original), conditions: [] }] });
  assert.equal(f.current(another).id, part.source.id);
  assert.equal(f.current(replacement).id, prior.source.id);
  assert.ok(!f.open().search().some(g => g.parts.some(p => p.unresolved)));
});

for (const kind of ["edit", "mixed", "ask", "add", "plan", "conditions", "claim"]) {
  test("a named sibling cannot release an unresolved indirect edit · " + kind, t => {
    const f = work(t);
    f.begin(false);
    const before = f.list();
    const input = "按你刚才问的，前一件改为还相机。取胶片保留。另加一件收快递。";
    const turn = f.open(input);
    const target = questionTarget(turn, turn.visible.find(g => g.order)?.order, 1, other);
    const change = life(replacement, kind === "add" ? "new" : undefined);
    if (kind === "ask") assert.throws(() => turn.ask({ parts: [change] }, question), WorkChoiceRequired);
    else if (kind === "conditions") assert.throws(() => turn.amend({ parts: [{ ...change, ...target }] }), /各项条件/);
    else if (kind === "claim" || kind === "plan") {
      const plan = turn.select();
      plan.claim("life", replacement, undefined, kind === "claim" ? target.source : "new");
      assert.throws(plan.begin, kind === "claim" ? /改动还没有核对/ : WorkChoiceRequired);
    } else {
      const parts = kind === "mixed" ? [{ ...change, ...target, conditions: [] }, life(another)] : [change];
      assert.throws(() => turn.amend({ parts }), WorkChoiceRequired);
    }
    assert.deepEqual(f.list().map(({ title, state }) => ({ title, state })), before.map(({ title, state }) => ({ title, state })));
    f.restart();
    const later = f.open("先核对旧事。");
    const attempt = later.select();
    attempt.claim("life", other, undefined, f.current(other));
    assert.throws(attempt.begin, WorkChoiceRequired);
    if (kind === "mixed") {
      const sibling = later.select();
      sibling.claim("life", original, undefined, f.current(original));
      assert.throws(sibling.begin, WorkChoiceRequired);
    }
    if (kind === "conditions" || kind === "claim") {
      const kept = f.current(original);
      later.amend({ parts: [{ ...change, ...target, conditions: [] }] });
      assert.equal(f.current(replacement).id, target.source.id);
      assert.deepEqual(f.current(original), kept);
      assert.ok(!f.list().some(j => j.title === other));
      assert.ok(!later.search({ query: replacement }).some(g => g.shared));
    }
  });
}

for (const sameTurn of [false, true]) {
  test("two identical edits retain two addresses through a restart · one batch=" + sameTurn, t => {
    const f = work(t);
    f.begin(false);
    const turn = f.open("两项都改成还相机。按你问的顺序，前一个下午三点、后一个下午四点。");
    const order = turn.visible[0]!.order;
    const edits = [other, original].map((key, i) =>
      ({ ...life(replacement), ...questionTarget(turn, order, i + 1, key) }));
    if (sameTurn) {
      const plan = turn.select();
      for (const edit of edits) plan.claim("life", replacement, undefined, edit.source);
      assert.throws(plan.begin, /改动还没有核对/);
    } else assert.throws(() => turn.amend({ parts: edits }), /各项条件/);
    f.restart();
    const later = f.open("仍是前一个下午三点、后一个下午四点。");
    const decisions = later.search({ query: replacement }).flatMap(g => g.shared ?? []);
    assert.deepEqual(new Set(decisions.map(d => d.boundTo)), new Set(edits.map(e => e.source.id)));
    for (const text of [other, original]) {
      const plan = later.select();
      plan.claim("life", text, undefined, f.current(text));
      assert.throws(plan.begin, WorkChoiceRequired);
    }
    const parts = edits.map((edit, i) => ({ ...edit, conditions: [i ? "下午四点" : "下午三点"] }));
    if (sameTurn) later.amend({ parts: parts.toReversed() });
    else {
      later.amend({ parts: [parts[0]] });
      f.restart();
      const final = f.open("后一个下午四点。");
      const plan = final.select();
      plan.claim("life", original, undefined, f.current(original));
      assert.throws(plan.begin, WorkChoiceRequired);
      assert.throws(() => final.amend({ parts: [{ ...parts[1], position: undefined }] }), WorkChoiceRequired);
      final.amend({ parts: [{ ...parts[1], ...ownerTarget(final, 1, original) }] });
    }
    assert.equal(f.list().length, 2);
    for (const { source, conditions } of parts) {
      const row = f.list().find(r => r.id === source.id)!;
      assert.equal(row.title, replacement);
      assert.deepEqual(row.details, conditions);
    }
    assert.ok(!f.open().search().some(g => g.shared));
  });
}

test("nonterminal updates require a nonempty, individually attributed, current batch", t => {
  const f = work(t);
  f.begin(true);
  const before = f.list();
  const input = "刚才问我的第二件改为还相机。另加一件收快递。";
  const turn = f.open(input);
  const prior = f.current(original);
  const one = { ...life(replacement), ...questionTarget(turn, turn.visible.find(g => g.order)?.order, 2, original) };
  assert.deepEqual(one.source, prior);
  const stale = life(another, { ...f.current(other), version: 100 });
  for (const bad of [
    {}, { parts: [] }, { need: "defer", parts: [one] }, { mode: "new", parts: [life(another, "new")] },
    { continuation: turn.visible[0]!.id, parts: [one] },
    { parts: [one, stale] }, { parts: [{ ...one, conditions: ["明天下午"] }] },
  ]) {
    assert.throws(() => turn.amend(bad));
    assert.deepEqual(f.list(), before);
  }
  const amend = (addition: unknown) => turn.amend({ parts: [{ ...one, conditions: [] }, life(another, addition)] });
  // The previous question named both jobs. The edit accounts for one,
  // the independent addition must explicitly preserve the other.
  let keep: unknown;
  assert.throws(() => amend("new"), (err: unknown) => {
    assert.ok(err instanceof WorkChoiceRequired);
    const [issue] = err.feedback.choices;
    assert.deepEqual(issue?.create?.new, [f.current(other)]);
    assert.equal(issue?.index, 1);
    keep = { ...issue.create, request: "另加一件收快递" };
    return true;
  });
  assert.deepEqual(f.current(original), prior);
  const edited = amend(keep);
  assert.deepEqual(edited.changes.map(c => c.text), [replacement, another]);
  assert.equal(f.current(replacement).id, prior.id);
  const after = f.list();
  assert.equal(after.length, 3);
  assert.ok(after.every(w => w.state === "open"));
  const later = f.open(input, f.secondOwner());
  assert.deepEqual(later.visible, []);
  assert.throws(() => later.amend({ parts: [life(another, f.current(replacement))] }));
  assert.deepEqual(f.list(), after);
});

test("a nonterminal change retires earlier plans, keeps literal times and never exposes a private quote to a draft", t => {
  const f = work(t);
  f.open(original).ask({ parts: [life(original)] }, question);
  const raw = "取胶片就今晚七点二十三分。";
  const turn = f.open(raw);
  const old = f.current(original);
  const staged = turn.select();
  staged.claim("life", original, undefined, old);
  staged.check();
  assert.throws(() => turn.amend({ parts: [life(original, old)] }),
    error => error instanceof ChoiceRequired && error.feedback.code === "work_conditions_required");
  assert.deepEqual(f.current(original), old);
  const updated = turn.amend({ parts: [{ ...life(original, old), conditions: [raw] }] });
  assert.ok(turn.search()[0]!.parts[0]!.conditions.some(c => c.authored === raw));
  assert.throws(staged.begin);
  const time = "今晚七点二十三分";
  const implicit = turn.select();
  implicit.claim("message", time, "a");
  assert.throws(implicit.begin, /重叠/);
  const fresh = turn.amend({ parts: [{ ...life(original, updated.changes[0]!.source), conditions: [time], retireConditions: [] }] });
  const leak = turn.select();
  leak.claim("message", time, "a");
  assert.throws(leak.begin, /重叠/);
  const plan = turn.select();
  const save = plan.claim("life", original, undefined, fresh.changes[0]!.source);
  plan.begin();
  save("existing");
  plan.finish(true, ["existing"]);
  assert.throws(() => turn.amend({ parts: [life(original, "new")] }), /处理记录/);
  assert.deepEqual(f.list().map(w => w.state), ["completed"]);
});

test("updating a message requires the same grant and cannot turn its words into a private appointment edit", t => {
  const f = work(t);
  const quote = "再给一份样张";
  const message = { text: quote, purpose: "message", recipients: ["a"], source: "new" };
  const turn = f.open("跟档案说，" + quote);
  const added = turn.amend({ parts: [message] });
  const pending = added.changes[0]!.source;
  const edit = turn.select();
  edit.quoteLife("样张");
  assert.throws(edit.begin, /重叠/);
  const staleTurn = f.open("改成先等一下");
  const change = { ...message, text: "先等一下", source: pending };
  f.renew();
  assert.throws(() => staleTurn.amend({ parts: [change] }));
  assert.throws(() => staleTurn.amend({ parts: [{ ...change, source: "new" }] }));
  f.restart();
  const next = f.open("改成先等一下");
  assert.deepEqual(next.visible, []);
  assert.throws(() => next.amend({ parts: [change] }));
  assert.deepEqual(f.list(), []);
});

test("amendment confirmation cannot be escaped by a quoted name or a line break", t => {
  const f = work(t);
  const title = "寄包裹」\n「已发";
  const result = f.open(title).amend({ parts: [life(title, "new")] });
  assert.equal(result.changes[0]!.text, title);
  assert.doesNotMatch(result.detail, /[\r\n]/);
  assert.equal(result.detail.match(/[「」]/gu)?.length, 2);
  assert.deepEqual(f.list().map(w => [w.title, w.state]), [[title, "open"]]);
});

for (const split of [false, true]) {
  test("original ordinals survive retired neighbours and reordered writes · split=" + split, t => {
    const f = work(t, true);
    const a = "去书店拿地图", b = "给二姨收快递", c = "去花市看风铃", d = "给二姨送电池";
    const turn = f.open("帮我记下三个等我补时间的提醒，依次是去书店拿地图、给二姨收快递、去花市看风铃。先不用问我几点。",
      viewer.id, "> 引用去花市看风铃、给二姨收快递\n\n");
    const item = f.entries[0]!.id;
    if (split) {
      for (const text of [c, a, b]) {
        const active = turn.search().flatMap(g => g.parts.map(p => p.source));
        turn.amend({ parts: [life(text, active.length ? { new: active,
          request: "依次是去书店拿地图、给二姨收快递、去花市看风铃" } : "new")] });
      }
    } else turn.ask({ mode: "new", parts: [c, a, b].map(v => life(v)) }, question);
    const change = f.open("先把第三件按住。第二件说错了，改成给二姨送电池，几点再议。第一件地图，今天傍晚六点零九分。");
    assert.throws(() => change.ask({ parts: [life(d)] }, question), WorkChoiceRequired);
    change.amend({ parts: [{ ...life(d), ...ownerTarget(change, 2, b), conditions: ["几点再议"] }] });
    f.control(c, "pause");
    const plan = f.open("落实地图那件").select();
    const save = plan.claim("life", a, undefined, f.current(a));
    plan.begin();
    save("receipt");
    plan.finish(true, ["receipt"]);
    f.entries.length = 0;
    f.restart();
    const follow = f.open("就按最开始的顺序，第二件定晚上七点二十三。第三个不用再惦记，取消掉吧。");
    const rows = follow.visible.flatMap(g => g.parts);
    assert.equal(rows.length, 2);
    assert.deepEqual(rows.find(p => p.text === d)!.ordinal, { item, index: 2, total: 3 });
    assert.deepEqual(rows.find(p => p.text === c)!.ordinal, { item, index: 3, total: 3 });
    assert.doesNotMatch(JSON.stringify(rows), /收快递|拿地图/);
    const ordinal = rows.find(p => p.text === d)!.ordinal;
    assert.throws(() => follow.amend({ parts: [life(d, ordinal)] }));
    const invalid = follow.select();
    assert.throws(() => {
      invalid.claim("life", d, undefined, ordinal as never);
      invalid.begin();
    });
    f.control(c, "cancel");
    f.restart();
    const found = f.open().search({ query: d });
    assert.equal(found.length, 1);
    assert.deepEqual(found[0]!.parts[0]!.ordinal, { item, index: 2, total: 3 });
    assert.doesNotMatch(JSON.stringify(found), /收快递|拿地图|风铃/);
  });
}

for (const [old, text] of [["买药盒", "买药"], ["取袖标", "取袖标夹"], ["买药盒", "药"]] as const)
  test("a contained title cannot erase the separately cited source · " + old + " → " + text, t => {
    const f = work(t, true);
    f.open("记下" + old).ask({ parts: [life(old, "new")] }, question);
    const turn = f.open(old + "改成" + text);
    const pending = () => f.list().filter(j => j.state !== "completed");
    assert.throws(() => turn.amend({ parts: [life(text, "new")] }), WorkChoiceRequired);
    assert.deepEqual(pending().map(j => j.title), [old]);
    const previous = f.current(old);
    turn.amend({ parts: [{ ...life(text, previous), conditions: [] }] });
    f.restart();
    assert.deepEqual(pending().map(j => [j.id, j.title]), [[previous.id, text]]);
  });

test("a title occurring only inside a different new body does not block an explicit addition", t => {
  const f = work(t, true);
  f.open("先记下买药").ask({ parts: [life("买药", "new")] }, question);
  f.open("另外买药盒").amend({ parts: [life("买药盒", { new: [f.current("买药")], request: "另外买药盒" })] });
  assert.deepEqual(f.list().map(j => j.title).sort(), ["买药", "买药盒"]);
});

test("a fresh source first processed by a business action retains its place outside the active group", t => {
  const f = work(t);
  const turn = f.open("取胶片、寄包裹、收快递");
  const plan = turn.select();
  const save = plan.claim("life", original, undefined, "new");
  plan.begin();
  save("receipt");
  plan.finish(true, ["receipt"]);
  turn.ask({ mode: "new", parts: [life(another), life(other)] }, question);
  f.restart();
  const found = f.open().search({ query: other })[0]!;
  assert.deepEqual(found.parts.map(p => p.ordinal?.index), [3, 2]);
  assert.ok(found.parts.every(p => p.ordinal?.total === 3));
});

test("one group can include newly accepted material from different owner utterances without mixing ranks", t => {
  const f = work(t, true);
  f.begin(false);
  f.hold();
  const lamp = "开台灯";
  const follow = f.open("那件也另记下来。再加收快递、开台灯。");
  const item = f.entries.at(-1)!.id;
  const preserve = { new: follow.visible.flatMap(g => g.parts.map(p => p.source)),
    request: "那件也另记下来。再加收快递、开台灯。" };
  follow.amend({ parts: [life(lamp, preserve), life(replacement, preserve), life(another, preserve)] });
  f.restart();
  const group = f.open().search({ query: lamp })[0]!;
  assert.deepEqual(group.parts.map(p => [p.text, p.ordinal]), [
    [lamp, { item, index: 2, total: 2 }], [replacement, undefined], [another, { item, index: 1, total: 2 }],
  ]);
});

test("the first nonterminal addition preserves unbound words for exact lookup, not as a condition", t => {
  const f = work(t, true);
  const raw = "取胶片就今晚七点。";
  f.open(raw).amend({ parts: [life(original, "new")] });
  f.restart();
  const turn = f.open();
  const group = turn.visible[0]!;
  assert.equal(group.parts[0]!.ordinal, undefined);
  assert.deepEqual(group.parts[0]!.conditions, []);
  assert.doesNotMatch(JSON.stringify(turn.visible), /七点/);
  const item = group.unassigned![0]!.item;
  assert.equal(turn.search({ query: item })[0]!.questions[0]!.authored, raw);
});

test("a later group in a split utterance cannot leave a pointer disclosing its retired wording", t => {
  const f = work(t, true);
  const turn = f.open("取胶片、寄包裹、收快递");
  const item = f.entries[0]!.id;
  for (const text of [original, other, another]) {
    const active = turn.search().flatMap(g => g.parts.map(p => p.source));
    turn.amend({ parts: [life(text, active.length ? { new: active, request: "取胶片、寄包裹、收快递" } : "new")] });
  }
  f.control(another, "cancel");
  f.restart();
  const follow = f.open();
  assert.doesNotMatch(JSON.stringify(follow.search({ query: item })), /收快递/);
  assert.deepEqual(follow.visible.flatMap(g => g.parts.map(p => p.ordinal?.index)), [1, 2]);
  assert.ok(follow.visible.every(g => g.parts.every(p => p.ordinal?.total === 3)));
});

for (const issue of ["repeated", "overlapping", "same-span"]) {
  test("an ambiguous original mention suppresses the whole ordinal proof · " + issue, t => {
    const f = work(t);
    const texts = [original, other, issue === "overlapping" ? "胶片" : issue === "same-span" ? original : another];
    const raw = "取胶片、寄包裹、收快递" + (issue === "repeated" ? "，记得收快递" : "");
    f.open(raw).ask({ mode: "new", parts: texts.map(s => life(s)) }, question);
    f.restart();
    const rows = f.open().visible.flatMap(g => g.parts);
    assert.equal(rows.length, 3);
    assert.ok(rows.every(p => !p.ordinal));
  });
}

test("revocation retains only the survivors' own numbers across groups with no renumbering on restart", t => {
  const f = work(t);
  const owner = f.open("转给档案一句等我，另外取胶片、寄包裹。");
  owner.amend({ parts: [{ purpose: "message", recipients: ["a"], source: "new", text: "等我" }] });
  owner.amend({ parts: [life(original, "new"), life(other, "new")] });
  const add = f.open("还相机、收快递");
  const preserve = { new: add.visible.flatMap(g => g.parts.filter(p => p.purpose === "life").map(p => p.source)),
    request: "还相机、收快递" };
  add.ask({ mode: "new", parts: [life(another, preserve), life(replacement, preserve)] }, question);
  const before = f.open().visible.flatMap(g => g.parts);
  assert.equal(before.find(p => p.text === original)?.ordinal?.index, 2);
  assert.equal(before.find(p => p.text === another)?.ordinal?.index, 2);
  const first = f.current(original);
  f.renew();
  f.restart();
  f.restart();
  const active = f.open().visible.flatMap(g => g.parts);
  assert.equal(active.length, 4);
  assert.deepEqual(first, f.current(original));
  for (const part of active) assert.deepEqual(part.ordinal, before.find(p => p.text === part.text)!.ordinal);
  assert.equal(active.find(p => p.text === another)?.ordinal?.index, 2);
  assert.doesNotMatch(JSON.stringify(active), /等我/);
});

for (const supplied of [false, true]) {
  test("a partial change across two groups cannot inherit the other group's time · explicit=" + supplied, t => {
    const f = work(t, true);
    const first = "去取围巾", old = "替邻居收快递", changed = "替邻居带雨伞";
    for (const text of [first, old]) f.open(text).ask({ parts: [life(text, "new")] }, question);
    const time = "今晚十九点二十三分";
    const raw = "第二件换成替邻居带雨伞而围巾是" + time + "。伞的时间还没定。";
    const turn = f.open(raw);
    turn.amend({ parts: [{ ...life(changed, f.current(old)), conditions: supplied ? ["伞的时间还没定"] : [] }] });
    if (supplied) turn.ask({ parts: [life(changed, f.current(changed))] }, question);
    f.restart();
    const follow = f.open("刚才的事呢？");
    assert.equal(follow.visible.length, 2);
    assert.ok(!JSON.stringify([follow.visible, f.list()]).includes(time));
    const [ref] = follow.visible.flatMap(g => g.unassigned ?? []);
    assert.ok(ref);
    assert.ok(follow.search({ query: ref.item }).some(g => g.questions.some(q => q.authored === raw && q.unassigned)));
    f.control(first, "cancel");
    f.restart();
    assert.deepEqual(f.open().search({ query: ref.item }), []);
  });
}

for (const loss of ["rename", "cancel", "renew", "prune", "tamper"]) {
  test("partial updates preserve the original list and a scoped, non-executable lookup after restart · " + loss, t => {
    const f = work(t, true);
    const first = "去取围巾", old = "替邻居收快递", last = "给茶馆买桂花", changed = "替邻居带雨伞";
    const titles = [first, old, last];
    f.open(titles.join("、")).ask({ parts: titles.toReversed().map(s => life(s)) }, question);
    const time = "今晚十九点二十三分";
    const raw = "第二件换成替邻居带雨伞而围巾是" + time + "。伞的时间还没定，最后一件暂停。";
    const turn = f.open(raw, viewer.id, "> 附带的引用\n\n");
    assert.throws(() => turn.ask({ parts: [life(changed)] }, question), WorkChoiceRequired);
    turn.control({ ...f.current(last), op: "pause" });
    turn.amend({ parts: [{ ...life(changed), ...ownerTarget(turn, 2, old), conditions: [] }] });
    turn.amend({ parts: [{ ...life(changed, f.current(changed)), conditions: ["伞的时间还没定"] }] });
    if (loss === "prune") turn.ask({ parts: [life(changed, f.current(changed))] }, question);
    f.restart();
    const next = f.open("按我一开始说的先后顺序。");
    const group = next.visible[0]!;
    const ordered = group.parts.map(p => ({ title: p.text, position: p.introduced ?? p.from }));
    assert.equal(new Set(ordered.map(o => o.position.item)).size, 1);
    assert.deepEqual(ordered.toSorted((a, b) => a.position.offset! - b.position.offset!).map(o => o.title),
      [first, changed, last]);
    assert.equal(group.unassigned!.length, 1);
    const { item } = group.unassigned![0]!;
    const selected = group.parts.find(p => p.text === changed)!;
    assert.deepEqual(selected.conditions.map(n => n.authored), ["伞的时间还没定"]);
    assert.ok(!JSON.stringify([group, f.list()]).includes(time));
    for (const query of [first, old, changed, "时间", time, item.slice(0, -1)])
      assert.ok(!JSON.stringify(next.search({ query })).includes(time));
    const detail = next.search({ query: item })[0]!;
    assert.ok(detail.questions.some(q => q.authored === raw && q.unassigned));
    assert.doesNotMatch(JSON.stringify(detail), /附带的引用/);
    assert.deepEqual(f.open("查一下", f.secondOwner()).search({ query: item }), []);
    const unauthorized = next.select();
    unauthorized.claim("life", time, undefined, selected.source);
    assert.throws(unauthorized.begin);
    assert.throws(() => next.amend({ parts: [{ ...life(first, f.current(first)), conditions: [time] }] }));
    if (loss === "rename") {
      const rename = f.open("第一件改成买面包");
      rename.amend({ parts: [{ ...life("买面包"), ...ownerTarget(rename, 1, first), conditions: [] }] });
    }
    if (loss === "cancel") f.control(last, "cancel");
    if (loss === "renew") f.renew();
    if (loss === "prune") f.entries.length = 0;
    if (loss === "tamper") f.entries.find(e => e.id === item)!.text = "伪造的文字";
    f.restart();
    const after = f.open("还有呢？");
    assert.deepEqual(after.search({ query: item }), []);
    assert.ok(!after.visible.flatMap(g => g.unassigned ?? []).some(ref => ref.item === item));
    assert.ok(!f.list().some(w => w.state === "completed"));
  });
}
