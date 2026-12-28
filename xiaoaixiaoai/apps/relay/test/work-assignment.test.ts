import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { grantTarget, type Agent, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { Store } from "../src/store.ts";
import { Permissions } from "../src/assistant/permissions.ts";
import { WorkContext, type WorkSession } from "../src/assistant/work-context.ts";
import { ownerQuestion } from "../src/assistant/work-question.ts";
import { ChoiceRequired } from "../src/assistant/tool-choice.ts";
import { commit, finish, fixture, plan, time, tool, viewer } from "./commitment-fixture.ts";

const first = "去外婆家取围巾", second = "去取钥匙", early = "下午三点", late = "下午五点再去";
const firstTurn = "去外婆家取围巾，下午三点。当天往返，日期晚点说。还有去取钥匙，先不排时间。";
const ambiguous = "她改时间了，下午五点再去。日期仍没定。";
const parts = [{ purpose: "life", text: first, conditions: [early, "当天往返"] },
  { purpose: "life", text: second, conditions: [] }];
const initial = { need: "defer", parts };
const inquiry = (continuation: string) => ({ need: "selection", continuation, focus: late, options: [first, second] });
const choice = (continuation: string) => ({
  need: "selection", continuation, focus: first, options: [early, "下午五点"],
});

function setup(t: TestContext) {
  const store = new Store(":memory:");
  t.after(() => store.close());
  let clock = 10_000;
  const owner = viewer.id;
  const agent: Agent = { key: "a", localId: "a", deviceId: "test", sessionKey: "a-session",
    source: "runtime", harness: "codex", status: "idle", isShell: false, title: "档案", updatedAt: clock };
  const permissions = new Permissions(store, () => [agent], () => clock);
  const entries: AssistantItem[] = [];
  const ports = { store, now: () => clock, permissions, items: () => entries, current: () => true, mark() {} };
  let context = new WorkContext(ports);
  const open = (text = "继续") => {
    const item: AssistantItem = { role: "user", id: "turn-" + ++clock, ts: clock, text };
    entries.push(item);
    return context.open(owner, item, text, permissions.snapshot("read"));
  };
  const ask = (text: string, input: Record<string, unknown>) =>
    open(text).ask(input, ownerQuestion(input, text, { agents: () => [], links: () => [] }, permissions.snapshot("read")));
  const read = () => open().visible[0]!;
  const part = (text: string) => read().parts.find(row => row.text === text)!;
  const ref = (text: string) => part(text).source;
  const restart = () => { entries.length = 0; clock += 86_400_000; context = new WorkContext(ports); };
  assert.match(ask(firstTurn, initial), /下午三点/);
  const before = read();
  const display = ask(ambiguous, inquiry(before.id));
  assert.ok(display.includes(first) && display.includes(second) && display.includes(late));
  const item = entries.at(-1)!.id;
  return { open, ask, read, part, ref, before, restart, item,
    list: () => context.list(owner),
    grant: () => permissions.change(owner, { op: "grant", target: grantTarget(agent), capabilities: ["read"],
      confirmed: true, previous: null, expiresAt: null }) };
}

function blocked(turn: WorkSession, text: string) {
  const row = turn.search().flatMap(g => g.parts).find(p => p.text === text)!;
  for (const source of [row.source, undefined]) {
    const sel = turn.select();
    sel.claim("life", text, undefined, source);
    assert.throws(sel.begin, (error: unknown) => {
      assert.ok(error instanceof ChoiceRequired);
      if (source) assert.equal(error.feedback.code, "work_assignment_required");
      return true;
    });
  }
}

for (const operation of ["cancel", "pause", "takeover", "complete", "grant"] as const) {
  test("an unanswered choice survives an independent sibling change, without its title · " + operation, t => {
    const f = setup(t);
    assert.deepEqual(f.read().order?.options, [first, second]);
    const ref = f.ref(first);
    if (operation === "grant") f.grant();
    else if (operation !== "complete") f.open().control({ ...f.ref(second), op: operation });
    else {
      const turn = f.open("钥匙不用改时间，先办它。");
      const before = f.ref(second);
      assert.throws(() => turn.control({ op: "keep", ...before, item: f.item }));
      assert.throws(() => turn.control({ op: "keep", ...before, item: f.item, basis: "我没说过" }));
      assert.match(turn.control({ op: "keep", ...before, item: f.item, basis: "钥匙不用改时间" }), /排除/);
      const sel = turn.select();
      const done = sel.claim("life", second, undefined, f.ref(second));
      sel.begin();
      done("receipt");
    }
    f.restart();
    const current = f.part(first);
    assert.deepEqual(current.source, ref);
    assert.ok(!JSON.stringify(current).includes(second));
    assert.deepEqual(current.unresolved?.map(a => [a.item, a.unassigned, a.conditions]), [[f.item, true, [late]]]);
    assert.deepEqual(current.conditions.map(c => c.authored), [early, "当天往返"]);
    assert.ok(f.list().find(w => w.title === first)!.details?.some(d => d.includes(late) && d.includes("还没确定")));
    const details = f.open("现在分别定了什么？").lookup({}).material!.rows;
    assert.ok(details.some(row => row.text.includes(early) && row.text.includes(late) && row.text.includes("还没确定")));
    blocked(f.open("按刚才说的办"), first);
    const q = f.ask("外婆那个呢？", choice(f.read().id));
    assert.ok(q.includes(first) && q.includes(early) && q.includes("下午五点"));
    assert.ok(!q.includes(second));
    f.restart();
    blocked(f.open("先别动"), first);
  });
}

test("supplying the date is independent of allocating a prior condition, and adoption needs fresh evidence", t => {
  const f = setup(t);
  const raw = "围巾明天，钥匙明天中午，先别设。";
  f.open(raw).amend({ parts: [
    { purpose: "life", text: first, source: f.ref(first), conditions: ["明天"], retireConditions: [] },
    { purpose: "life", text: second, source: f.ref(second), conditions: ["明天中午"] },
  ] });
  f.restart();
  const prior = f.part(first);
  assert.deepEqual(prior.conditions.map(c => c.authored), [early, "当天往返", "明天"]);
  assert.ok(!prior.conditions.some(c => c.authored === late));
  blocked(f.open("照刚才定的时间办"), first);
  const basis = "五点是围巾，三点作废";
  const turn = f.open(basis);
  const edit = { purpose: "life", text: first, source: prior.source, conditions: [],
    retireConditions: [{ item: prior.conditions[0]!.item, authored: early, basis }] };
  for (const resolves of [{ item: f.item }, { item: f.item, basis: "并没有" }, { item: "wrong", basis }])
    assert.throws(() => turn.amend({ parts: [{ ...edit, resolves }] }));
  const result = turn.amend({ parts: [{ ...edit, resolves: { item: f.item, basis } }] });
  assert.ok(result.detail.includes(late));
  f.restart();
  const after = f.part(first);
  assert.equal(after.unresolved, undefined);
  assert.ok(after.conditions.some(c => c.authored === late && c.item === f.item));
  assert.ok(!after.conditions.some(c => c.authored === early));
  assert.ok(f.part(second).unresolved?.some(a => a.item === f.item));
  blocked(f.open(), second);
  assert.throws(() => f.ask("刚才的选择呢", choice(f.read().id)));
});

test("an old question cannot select a withdrawn, fabricated or cross-subject condition", t => {
  const f = setup(t);
  const row = f.read();
  for (const options of [[early, "下午八点"], ["当天往返", "她改时间了"], ["定了", early]])
    assert.throws(() => f.ask("现在呢", { ...choice(row.id), focus: second, options }));
  assert.equal(f.read().id, row.id);
  const old = f.before.parts[0]!.source;
  assert.throws(() => f.open("不用改").control({ ...old, item: f.item, op: "keep", basis: "不用改" }));
});

test("live tools report the unresolved evidence, no action from stale values, offer only the two known alternatives", async t => {
  const f = fixture(t, []);
  f.enqueue(tool("ask_owner", initial));
  await f.send(firstTurn);
  const group = () => f.store.listAssistantWork<{ revision: string }>()[0]!.revision;
  f.enqueue(tool("ask_owner", inquiry(group())));
  await f.send(ambiguous);
  f.enqueue(tool("search_work"), request => {
    const content = request.messages.at(-1)!.content;
    if (typeof content === "string") throw new Error("missing work results");
    const block = content.find(c => c.type === "tool_result");
    if (!block || block.type !== "tool_result" || block.is_error) throw new Error("missing work material");
    const rows = JSON.parse(block.content.split("finish_turn.materials）")[1]!) as Array<{ id: string }>;
    return tool("finish_turn", { materials: rows.map(r => r.id) });
  });
  const report = await f.send("现在两件事各定了什么？");
  assert.ok(report.text.includes(late) && report.text.includes(early) && report.text.includes("还没确定"), report.text);
  const { id, version } = f.assistant.state(viewer.id).works!.find(w => w.title === first)!;
  f.enqueue(plan({ life: [{ op: "reminder", text: first, source: { id, version }, at: time(15) }] }),
    tool("ask_owner", choice(group())));
  const reply = await f.send("围巾今天，定好。");
  assert.ok(reply.text.includes(early) && reply.text.includes("下午五点"), reply.text);
  f.enqueue(plan({ life: [{ op: "reminder", text: first, at: time(15) }] }), commit(), finish());
  await f.send("按说好的最新时间办。");
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.deepEqual(f.sends, []);
});
