import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { Group } from "../src/assistant/work-book.ts";
import { commit, finish, plan, tool } from "./commitment-fixture.ts";
import { owner, workspace } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

type Step = LlmResult | ((req: LlmRequest) => LlmResult | Promise<LlmResult>);
const scarf = "去外婆家取围巾", keys = "去取钥匙", constraint = "当天往返";
const query = (query?: string, offset?: number) => tool("search_work", { query, offset });
const quote = (topic?: string, phrase = constraint) => (request: LlmRequest) => {
  const ids = listedMaterials(request).filter(r => r.text.includes(phrase)).map(r => r.id);
  return tool("finish_turn", { materials: topic ? ids.map(id => ({ id, topic })) : ids });
};

function setup(t: TestContext) {
  const steps: Step[] = [];
  const f = workspace(t, async req => {
    const step = steps.shift();
    assert.ok(step, "unexpected model call");
    return typeof step === "function" ? step(req) : step;
  });
  const say = async (text: string, script: Step[], actor = owner) => {
    await f.advance(1);
    steps.push(...script);
    f.assistant.say(text, actor);
    await setImmediate();
    const answer = f.assistant.state().items.at(-1)!;
    assert.equal(steps.length, 0, answer.text);
    assert.equal(answer.role, "assistant");
    return answer.text;
  };
  const source = (title = scarf) => {
    const { id, version } = f.assistant.state(owner.id).works!.find(w => w.title === title)!;
    return { id, version };
  };
  const menu = () => listedMaterials(f.history.at(-1)!);
  const row = (title = scarf) => f.assistant.state().affairs!.find(r => r.text === title)!;
  const defer = (text = scarf, conditions = [constraint]) =>
    say("暂存" + text + "，" + conditions.join("，") + "。时间另定。", [
      tool("ask_owner", { need: "defer", parts: [{ purpose: "life", text, conditions }] }),
    ]);
  const save = async (text = scarf, op = "reminder", bound = false) => {
    const item = { source: source(text), text, ...(bound && { resume: "就按前面的办。" }) };
    const when = bound || op === "todo" ? "" : op === "timer" ? "半小时后" : "今天下午五点";
    const basis = when ? [{ authored: when }] : undefined;
    await say("就按前面的办。" + when, op === "timer"
      ? [tool("set_reminder", { ...item, in_minutes: 30, basis }), finish()]
      : [plan({ life: [{ ...item, op, ...(op === "reminder" && { at: "2026-04-01T17:00", basis }) }] }), commit(), finish()]);
    assert.ok(row(text), JSON.stringify(f.history.at(-1)!.messages.at(-1)));
    return row(text);
  };
  return { f, menu, say, row, source, defer, save };
}

test("a completed appointment quotes only the surviving owner condition after rescheduling, long chat and restart", async t => {
  const { f, say, menu, source, row, save } = setup(t);
  await say("记一下去外婆家取围巾，晚上七点二十三分。当天往返，先放着，日期我晚点说。还有去取钥匙，要带门卡。", [
    tool("ask_owner", { need: "defer", parts: [
      { purpose: "life", text: scarf, conditions: ["晚上七点二十三分", constraint, "日期我晚点说"] },
      { purpose: "life", text: keys, conditions: ["要带门卡"] },
    ] }),
  ]);
  const item = f.assistant.state().items.find(i => i.role === "user")!.id;
  await say("围巾改到今天下午五点再去。", [tool("update_work", { parts: [{
    purpose: "life", text: scarf, source: source(), conditions: ["今天", "下午五点再去"],
    retireConditions: ["晚上七点二十三分", "日期我晚点说"].map(authored => ({ item, authored, basis: "改到今天下午五点再去" })),
    schedule: { at: "2026-04-01T17:00", basis: [{ authored: "今天" }, { authored: "下午五点再去" }] },
  }] }), finish()]);
  const { id: target, version } = await save(scarf, "reminder", true);
  await say("取围巾提醒挪到下午五点十分。", [tool("read_execution", { target, version }),
    plan({ life: [{ op: "reschedule", target, version, at: "2026-04-01T17:10", basis: [{ authored: "下午五点十分" }] }] }), commit(), finish()]);
  assert.equal(row().version, 2);
  for (let i = 0; i < 200; i++) {
    const id = "message" + i, ts = f.now + i;
    f.store.putAssistantItem(id, ts, { id, ts, role: "user", text: "聊别的" + i });
  }
  f.restart();
  const result = await say("之前说去外婆家那天，我还提过什么限制？原话能找回来吗？", [
    query("外婆家"), quote("去外婆家"),
  ]);
  assert.match(result, /说过「当天往返」。当前提醒「去外婆家取围巾」已保存.*17:10/);
  assert.doesNotMatch(result, /未核实|没找到/);
  assert.equal(menu().length, 1);
  assert.deepEqual(menu()[0], { id: menu()[0]!.id, text: menu()[0]!.text, requires: "topic", target, version: 2 });
  assert.doesNotMatch(JSON.stringify(menu()), /门卡|钥匙|七点|五点|日期|今天|17:00|19:23/);
  assert.deepEqual([f.reads, f.submissions], [[], []]);
});

for (const op of ["reminder", "timer", "todo"]) {
  test("a separate condition after a title change stays with the exact receipt · " + op, async t => {
    const { f, defer, say, source, save, menu } = setup(t);
    const old = "取包裹", current = "去外婆家送围巾";
    await defer(old, ["坐地铁"]);
    await say("改成去外婆家取围巾，记得当天往返。", [
      tool("update_work", { parts: [{ purpose: "life", source: source(old), text: scarf,
        conditions: [constraint], retireConditions: [] }] }), finish(),
    ]);
    const { id: target, version } = await save(scarf, op);
    await say("改成去外婆家送围巾", [tool("read_execution", { target, version }),
      plan({ life: [{ op: "edit", target, version, text: current }] }), commit(), finish()]);
    if (op === "reminder") await f.assistant.manage({ op: "create", kind: "reminder", text: old, dueAt: f.now + 7200000 });
    f.restart();
    for (const term of [old, scarf, current, constraint]) {
      const result = await say(term + "之前还说过什么？", [query(term), quote()]);
      assert.match(result, /说过「当天往返」。当前(提醒|待办)「去外婆家送围巾」已保存/);
      assert.doesNotMatch(result, /未核实|10:00|坐地铁/);
      if (op === "timer") assert.match(result, /08:30/);
      if (term === constraint) assert.equal(menu().length, 1);
      assert.ok(menu().every(hit => "target" in hit && hit.target === target));
    }
  });
}

test("only the requesting owner can cite an explicit search, independently of project grant churn", async t => {
  const { f, defer, say, save, menu } = setup(t);
  f.grant();
  await defer();
  await save();
  const phone = f.store.createDevice({ name: "phone", kind: "viewer" }).device;
  f.revoke();
  f.grant();
  f.restart();
  const request = scarf + "说过什么？";
  for (const [raw, step, actor] of [
    [request, query(scarf), phone],
    ["> " + scarf + "\n\n别的呢？", query(scarf), owner],
    [request, tool("search_execution", { query: scarf }), owner],
  ] as const) {
    const result = await say(raw, [step, quote()], actor);
    assert.deepEqual(menu(), []);
    assert.doesNotMatch(result, /当天往返/);
  }
  const broad = await say(request, [query(), quote()]);
  assert.deepEqual(menu().map(row => row.text), ["本端当前可查的未办结委托共 0 项。"]);
  assert.doesNotMatch(broad, /当天往返|未办结委托/);
  assert.match(await say(request, [query(scarf), quote()]), /说过「当天往返」/);
});

test("a topic must fit the owner question, even if the model searched a narrower slice", async t => {
  const { f, defer, say, save } = setup(t);
  await defer();
  await save();
  const result = await say("外婆家和钥匙分别还提过什么？", [query("外婆家"), quote("钥匙"), finish()]);
  assert.doesNotMatch(result, /当天往返/);
  assert.match(JSON.stringify(f.history.at(-1)!.messages.at(-1)), /topic/);
});

for (const state of ["open", "cancelled", "renamed", "completed"]) {
  test("a shared verb is neither an empty work scope nor evidence for a different person · " + state, async t => {
    const { f, defer, say, save, menu, source } = setup(t);
    const text = "给爸爸打电话", requested = "给妈妈打电话";
    await defer(text);
    if (state === "completed") await save(text);
    if (state === "cancelled") f.assistant.controlWork(owner.id, { op: "cancel", ...source(text) });
    if (state === "renamed") await say("改成取外套", [
      tool("update_work", { parts: [{ source: source(text), purpose: "life", text: "取外套", conditions: [] }] }), finish(),
    ]);
    f.restart();
    const answer = await say(requested + "的提醒呢？", [
      query("打电话"), tool("finish_turn", { unverified: [requested] }),
    ]);
    assert.deepEqual(menu(), []);
    assert.equal(answer, "「给妈妈打电话」未核实。");
  });
}

test("a historical quotation neither inspects the appointment nor reopens a completed source", async t => {
  const { f, defer, source, say, save } = setup(t);
  await defer();
  const { id: target, version } = await save();
  const before = f.assistant.state().affairs;
  await say(scarf + "的限制是什么？", [query(scarf),
    plan({ life: [{ op: "cancel", target, version }] }), commit(), finish()]);
  await say(scarf + "的限制是什么？", [query(scarf),
    tool("set_reminder", { text: scarf, in_minutes: 20, source: source() }), finish()]);
  assert.deepEqual(f.assistant.state().affairs, before);
  assert.deepEqual(f.assistant.state(owner.id).works!.map(w => w.state), ["completed"]);
});

test("a pause and resume after selecting a condition invalidate its current record and all quoted words", async t => {
  const { f, defer, say, save } = setup(t);
  await defer();
  const { id } = await save();
  const answer = await say(scarf + "有什么限制？", [query(scarf), async req => {
    const selected = quote()(req);
    await f.assistant.manage({ op: "pause", id });
    await f.assistant.manage({ op: "resume", id });
    return selected;
  }, finish()]);
  assert.doesNotMatch(answer, /当天往返|17:00/);
  assert.match(JSON.stringify(f.history.at(-1)!.messages.at(-1)), /所选资料已变化/);
  assert.match(await say(scarf + "再查一下。", [query(scarf), quote()]), /说过「当天往返」/);
});

for (const gap of ["pruned", "edited", "missing receipt", "foreign grant", "missing agenda", "withdrawn", "legacy"] as const) {
  test("source and receipt checks survive a cold restart · " + gap, async t => {
    const { f, defer, say, source, save, menu } = setup(t);
    await defer(scarf, ["坐地铁"]);
    await say("去外婆家取围巾要当天往返。还得留意别的事。", [
      tool("update_work", { parts: [{ purpose: "life", text: scarf, source: source(),
        conditions: [constraint], retireConditions: [] }] }), finish(),
    ]);
    await save();
    const group = f.store.listAssistantWork<Group>()[0]!;
    const job = group.jobs[0]!;
    const condition = job.conditions.find(c => c.authored === constraint)!;
    assert.ok(condition && job.citations);
    if (gap === "pruned") f.store.pruneAssistantItems(1);
    if (gap === "edited") {
      const item = f.assistant.state().items.find(i => i.id === condition.item)!;
      f.store.putAssistantItem(item.id, item.ts, { ...item, text: "取消当天往返。" });
    }
    if (gap === "missing agenda") f.store.putSetting("affairs", []);
    if (gap === "missing receipt") job.receipts = [];
    if (gap === "foreign grant") condition.directory = [[f.a.key, 9]];
    if (gap === "withdrawn") job.conditions = job.conditions.filter(c => c !== condition);
    if (gap === "legacy") delete job.citations;
    f.store.writeAssistantWork([{ id: group.id, previous: group.revision, value: group }]);
    f.restart();
    const answer = await say(scarf + "附带什么条件？", [query(scarf), quote()]);
    if (gap === "legacy") assert.match(answer, /说过「当天往返」/);
    else {
      assert.doesNotMatch(answer + JSON.stringify(menu()), /当天往返|别的事/);
      if (gap === "edited" || gap === "foreign grant" || gap === "withdrawn")
        assert.match(JSON.stringify(menu()), /坐地铁/);
      else assert.deepEqual(menu(), []);
    }
  });
}

test("old work conditions page independently, selecting two keeps only one current status", async t => {
  const { defer, say, save, menu, source } = setup(t);
  await defer(scarf, Array.from({ length: 12 }, (_, i) => "路线" + String(i).padStart(2, "0")));
  await say("去外婆家取围巾要当天往返。", [
    tool("update_work", { parts: [{ purpose: "life", text: scarf, source: source(),
      conditions: [constraint], retireConditions: [] }] }), finish(),
  ]);
  await save();
  let first: string | undefined;
  const result = await say(scarf + "曾提过哪些条件？", [query(scarf), req => {
    first = listedMaterials(req).find(n => n.text.includes("路线08"))?.id;
    return query(scarf, 12);
  }, req => tool("finish_turn", { materials: [first, listedMaterials(req)[0]?.id] })]);
  assert.equal(menu().length, 2);
  assert.match(menu()[0]!.text, /说过「当天往返」/);
  assert.match(menu()[1]!.text, /说过「今天下午五点」/);
  assert.match(result, /路线08/);
  assert.match(result, /当天往返/);
  assert.equal(result.match(/17:00/g)?.length, 1);
});
