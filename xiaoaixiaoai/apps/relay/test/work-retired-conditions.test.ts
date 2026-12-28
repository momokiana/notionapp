import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { Group } from "../src/assistant/work-book.ts";
import { recordWorkHistory } from "../src/assistant/work-history.ts";
import { recordWithdrawals } from "../src/assistant/retired-conditions.ts";
import { commit, finish, plan, tool } from "./commitment-fixture.ts";
import { owner, workspace } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

type Step = LlmResult | ((req: LlmRequest) => LlmResult | Promise<LlmResult>);
const old = "取胶片", title = "还相机", original = "带底单", change = "底单也不用带了";
const when = "下午五点三十五分", appointment = "2026-04-02T17:35";
const history = (query: string, offset = 0) => tool("search_work", { query, offset, history: "retired" });
const quote = (topic?: string, phrase = original) => (req: LlmRequest) => {
  const ids = listedMaterials(req).filter(m => m.text.includes(phrase)).map(m => m.id);
  return tool("finish_turn", { materials: topic ? ids.map(id => ({ id, topic })) : ids });
};

function setup(t: TestContext) {
  const steps: Step[] = [];
  const f = workspace(t, async req => {
    const step = steps.shift();
    assert.ok(step, "unexpected model call");
    return typeof step === "function" ? step(req) : step;
  });
  const say = async (text: string, calls: Step[], actor = owner, interrupted = false) => {
    await f.advance(1);
    steps.push(...calls);
    f.assistant.say(text, actor);
    await setImmediate();
    const answer = f.assistant.state().items.at(-1)!;
    assert.equal(steps.length, 0, answer.text);
    assert.equal(answer.role, interrupted ? "user" : "assistant");
    return answer.text;
  };
  const source = (text = title) => {
    const { id, version } = f.assistant.state(owner.id).works!.find(w => w.title === text)!;
    return { id, version };
  };
  const group = () => f.store.listAssistantWork<Group>().find(g => g.jobs.some(j => j.body?.text === title))!;
  const menu = () => listedMaterials(f.history.at(-1)!);
  const revise = async (extra?: { text: string; conditions: string[] }) => {
    const more = extra ? "另留一件" + extra.text + "，" + extra.conditions.join("，") + "。" : "";
    await say("请帮我先留两件事，都是明天。一个取胶片，原计划下午三点，带底单。一个寄包裹，还没定时间。先都不办。" + more, [
      tool("ask_owner", { need: "defer", mode: "new", parts: [
        { purpose: "life", text: old, source: "new", conditions: ["明天", "下午三点", original],
          schedule: { at: "2026-04-02T15:00", basis: [{ authored: "明天" }, { authored: "下午三点" }] } },
        { purpose: "life", text: "寄包裹", source: "new", conditions: ["明天"] },
        ...extra ? [{ ...extra, purpose: "life", source: "new" }] : [],
      ] }),
    ]);
    const item = f.assistant.state().items.find(i => i.role === "user")!.id;
    await say("第一件改成还相机，别忘了下午三点已经作废，改到下午五点三十五分，底单也不用带了。后面那个不用动。", [
      tool("update_work", { parts: [{ purpose: "life", source: source(old),
        position: { kind: "owner", item, index: 1 }, text: title, conditions: [when, change],
        retireConditions: [{ item, authored: "下午三点", basis: "下午三点已经作废，改到下午五点三十五分" },
          { item, authored: original, basis: change }],
        schedule: { at: appointment, basis: [{ item, authored: "明天" }, { authored: when }] } }] }),
      finish(),
    ]);
    const job = group().jobs.find(j => j.body?.text === title)!;
    assert.deepEqual(job.conditions.map(c => c.authored), ["明天", when, change]);
    assert.equal(job.retired?.length, 2);
    assert.doesNotMatch(JSON.stringify(job.retired), /寄包裹|取胶片|带底单|不用带|下午/);
    return item;
  };
  const save = async () => {
    const resume = "只设刚改的那件，按后来定的钟点，别把旧的也排上。";
    await say(resume, [plan({ life: [{ op: "reminder", source: source(), text: title, at: appointment, resume }] }),
      commit(), finish()]);
    const rows = f.assistant.state().affairs!;
    assert.deepEqual(rows.map(a => a.text), [title]);
    return rows[0]!;
  };
  return { f, say, source, menu, group, revise, save };
}

test("owner can quote the retired requirement and the exact correction before and after handoff, rename and restart", async t => {
  const { f, say, revise, save, menu } = setup(t);
  await revise();
  const request = "原先说取胶片要带什么，后来又怎么改的？";
  const check = async (query: string, raw: string, topic?: string) => {
    const answer = await say(raw, [history(query), quote(topic)]);
    assert.match(answer, /说过「带底单」。这条旧条件已撤回，改口时.*你说「底单也不用带了」/);
    assert.doesNotMatch(answer, /未核实|下午三点|后面那个|等你补充|已保存|寄包裹|已安排/);
    assert.doesNotMatch(JSON.stringify(f.history.at(-1)!.messages.at(-1)), /寄包裹|后面那个|source|pending|target|version/);
  };
  f.restart();
  await check(old, request);
  assert.equal(menu().length, 2);
  await check("底单", "底单的事怎么改的？", "底单");
  assert.equal(menu().length, 1);
  await check(change, "我有说底单也不用带了吗？");
  assert.equal(menu().length, 1);
  const { id: target, version } = await save();
  await say("还相机推迟到下午五点四十五分。", [
    tool("read_execution", { target, version }),
    plan({ life: [{ op: "reschedule", target, version, at: "2026-04-02T17:45", basis: [{ authored: "下午五点四十五分" }] }] }),
    commit(), finish(),
  ]);
  const row = f.assistant.state().affairs![0]!;
  assert.equal(row.version, 2);
  f.restart();
  await check(old, request);
  await say("把还相机改成还镜头。", [tool("read_execution", { target, version: row.version }),
    plan({ life: [{ op: "edit", target, version: row.version, text: "还镜头" }] }), commit(), finish()]);
  assert.equal(f.assistant.state().affairs![0]!.version, 3);
  f.restart();
  for (const name of [old, title, "还镜头", original]) await check(name, name + "那件事，以前怎么改的？");
  assert.equal(f.assistant.state().affairs!.length, 1);
  assert.deepEqual([f.reads, f.submissions], [[], []]);
});

test("retired conditions never enter pending work, the current quote menu, appointment evidence, or dispatch", async t => {
  const { f, say, source, revise, menu, save } = setup(t);
  f.grant();
  const item = await revise();
  const initial = f.assistant.state(owner.id).works;
  await say("还相机有哪些条件？", [tool("search_work", { query: title }), finish()]);
  assert.doesNotMatch(JSON.stringify(f.history.at(-1)!.messages.at(-1)) + JSON.stringify(initial), /带底单|下午三点/);
  const ask = "取胶片还记得吗？";
  await say(ask, [history(old),
    tool("update_work", { parts: [{ purpose: "life", source: source(), text: title, conditions: [original], retireConditions: [] }] }),
    plan({ life: [{ op: "reminder", source: source(), text: title, at: "2026-04-02T15:00",
      basis: [{ item, authored: "下午三点" }] }] }), commit(), finish()]);
  assert.deepEqual(f.assistant.state(owner.id).works, initial);
  assert.equal(f.assistant.state().affairs?.length ?? 0, 0);
  const { id: target, version } = await save();
  f.restart();
  await say(ask, [tool("search_work", { query: old }), finish()]);
  assert.doesNotMatch(JSON.stringify(menu()), /带底单|下午三点/);
  await say(ask, [history(old), plan({ life: [{ op: "cancel", target, version }] }), commit(), finish()]);
  await say(ask, [history(old), plan({ work: { ref: f.a.key, message: original } }), commit(), finish()]);
  assert.equal(f.assistant.state().affairs![0]!.state, "waiting");
  assert.ok(!f.assistant.state().items.some(i => i.action?.kind === "send"));
  assert.deepEqual([f.reads, f.submissions], [[], []]);
});

test("only an explicit owner query can cite the original; unrelated grant churn keeps independent conditions", async t => {
  const { f, revise, menu, say } = setup(t);
  f.grant();
  await revise();
  const phone = f.store.createDevice({ name: "phone", kind: "viewer" }).device;
  f.revoke();
  f.grant();
  f.restart();
  for (const [raw, lookup, actor] of [
    [old, history(old), phone],
    ["> " + old + "\n\n还记得吗？", history(old), owner],
    ["别的呢？", history(old), owner],
    [old, history(""), owner],
    [old, tool("search_work", { history: "retired", query: old, inventory: "pending" }), owner],
    [old, tool("search_execution", { history: "retired", query: old }), owner],
  ] as const) {
    const answer = await say(raw, [lookup, quote()], actor);
    assert.doesNotMatch(answer + JSON.stringify(menu()), /带底单/);
  }
  const mixed = await say("取胶片现在怎样？", [history(old), req =>
    tool("finish_turn", { materials: [listedMaterials(req).find(m => m.text.includes(original))!.id], unverified: [old] })]);
  assert.match(mixed, /说过「带底单」/);
  assert.match(mixed, /「取胶片」未核实/);
  const partial = await say("胶片还是寄包裹？", [history("胶片"), quote("寄包裹"), finish()]);
  assert.doesNotMatch(partial, /带底单/);
  assert.match(JSON.stringify(f.history.at(-1)!.messages.at(-1)), /topic/);
  assert.match(await say("胶片那件呢？", [history("胶片"), quote("胶片")]), /如果你说的「胶片」.*带底单/);
});

for (const handoff of [false, true]) {
  test("a concurrent status change invalidates the selected quotation · handoff=" + handoff, async t => {
    const { f, revise, save, source, say } = setup(t);
    await revise();
    const saved = handoff && await save();
    const answer = await say(old, [history(old), async req => {
      const selection = quote()(req);
      if (saved) {
        await f.assistant.manage({ op: "pause", id: saved.id });
        await f.assistant.manage({ op: "resume", id: saved.id });
      } else {
        f.assistant.controlWork(owner.id, { op: "pause", ...source() });
        f.assistant.controlWork(owner.id, { op: "resume", ...source() });
      }
      return selection;
    }, ...saved ? [finish()] : []], owner, !saved);
    assert.doesNotMatch(answer, /带底单/);
    if (saved) assert.match(JSON.stringify(f.history.at(-1)!.messages.at(-1)), /所选资料已变化/);
    assert.match(await say(old, [history(old), quote()]), /带底单/);
  });
}

test("a work control inside a turn also invalidates the original historical choice", async t => {
  const { revise, source, say, f } = setup(t);
  await revise();
  let chosen: LlmResult;
  const answer = await say(old + "改口的事，还相机先暂停。", [history(old), req => {
    chosen = quote()(req);
    return tool("control_work", { op: "pause", ...source() });
  }, () => chosen, finish()]);
  assert.doesNotMatch(answer, /带底单/);
  assert.match(JSON.stringify(f.history.at(-1)!.messages.at(-1)), /所选资料已变化/);
  f.restart();
  assert.match(await say(old, [history(old), quote()]), /带底单/);
});

for (const gap of ["pruned", "original edited", "correction edited", "foreign owner", "missing title",
  "wrong version", "private source", "wrong job", "missing receipt", "same-name receipt", "no history"] as const) {
  test("never infer or borrow a missing withdrawal witness on restart · " + gap, async t => {
    const { f, revise, save, menu, say, group } = setup(t);
    await revise();
    await save();
    const initial = group();
    const job = initial.jobs.find(j => j.body?.text === title)!;
    const evidence = job.retired![1]!;
    if (gap === "pruned") f.store.pruneAssistantItems(1);
    if (gap === "original edited" || gap === "correction edited") {
      const ref = gap === "original edited" ? evidence.prior : evidence.change;
      const item = f.assistant.state().items.find(i => i.id === ref.item)!;
      f.store.putAssistantItem(item.id, item.ts, { ...item, text: item.text + "改过" });
    }
    const reader = gap === "foreign owner" ? f.store.createDevice({ name: "phone", kind: "viewer" }).device : owner;
    initial.owner = reader.id;
    if (gap === "wrong version") evidence.prior.version++;
    if (gap === "missing title") job.names = [];
    if (gap === "private source") evidence.change.grants = [[f.a.key, 1]];
    if (gap === "wrong job") job.source.id = "other-job";
    if (gap === "missing receipt") job.receipts = [];
    if (gap === "same-name receipt") {
      await f.assistant.manage({ op: "create", kind: "reminder", text: title, dueAt: f.now + 7200000 });
      const other = f.assistant.state().affairs!.find(a => a.id !== job.receipts![0]!.id)!;
      job.receipts![0]!.id = other.id;
    }
    if (gap === "no history") delete job.retired;
    f.store.writeAssistantWork([{ id: initial.id, previous: initial.revision, value: initial }]);
    f.restart();
    const answer = await say("还相机的底单呢？", [history("底单"), quote("底单")], reader);
    assert.doesNotMatch(answer + JSON.stringify(menu()), /带底单|不用带了|寄包裹/);
  });
}

test("partial withdrawals keep only the selected span and preserve independent successive changes", async t => {
  const { f, say, menu, source } = setup(t);
  const full = "先打电话再带门卡再走北门", basis = "门卡不用带", later = "改走南门";
  await say("去还相机，先打电话再带门卡再走北门。", [tool("ask_owner", {
    need: "defer", parts: [{ purpose: "life", text: title, conditions: [full] }],
  })]);
  const item = f.assistant.state().items.find(i => i.role === "user")!.id;
  await say("这事门卡不用带，带钥匙。", [tool("update_work", { parts: [{ purpose: "life", text: title,
    source: source(), conditions: ["带钥匙"], retireConditions: [{ item, authored: full, basis, remove: "再带门卡" }] }] }), finish()]);
  f.restart();
  await say(later, [tool("update_work", { parts: [{ purpose: "life", text: title,
    source: source(), conditions: [later], retireConditions: [{ item, authored: "再走北门", basis: later }] }] }), finish()]);
  f.restart();
  assert.deepEqual(f.assistant.state(owner.id).works![0]!.details, ["先打电话", "带钥匙", later]);
  const result = await say(title, [history(title), req =>
    tool("finish_turn", { materials: listedMaterials(req).map(m => m.id) })]);
  assert.equal(menu().length, 2);
  assert.match(result, /说过「再带门卡」.*「门卡不用带」/);
  assert.match(result, /说过「再走北门」.*「改走南门」/);
  assert.doesNotMatch(result, /先打电话|带钥匙/);
});

test("a harmless-looking excerpt cannot surface from a credential-bearing original turn or a mobile quote", () => {
  for (const raw of ["还相机，带底单。还有验证码。", "> 带底单\n\n还相机。"]) {
    const origin = { id: "question", ts: 100, role: "user" as const, text: raw };
    const amendment = { id: "correction", ts: 101, role: "user" as const, text: change };
    const group: Group = { id: "group", revision: "1", owner: owner.id, origin: origin.id, jobs: [{
      source: { id: "job", version: 1 }, state: "open", body: { purpose: "life", text: title },
      from: { item: origin.id, at: origin.ts }, grants: [], updatedAt: origin.ts,
      conditions: [{ item: origin.id, at: origin.ts, authored: original, subjectSpans: [] }],
    }] };
    recordWorkHistory(undefined, group, [origin]);
    const prior = group.jobs[0]!;
    const next = { ...prior, source: { ...prior.source, version: 2 }, conditions: [], updatedAt: amendment.ts };
    recordWithdrawals(owner.id, prior, next, { ...prior.body!, source: prior.source, conditions: [],
      retireConditions: [{ item: origin.id, authored: original, basis: change }] }, amendment, [origin, amendment]);
    assert.equal(next.retired, undefined);
  }
});

for (const invalid of ["changed in place", "missing fingerprint", "directory", "duplicated occurrence"] as const) {
  test("a loss of evidence before withdrawal cannot be repaired from nearby words · " + invalid, async t => {
    const { f, say, menu, source, group } = setup(t);
    const raw = invalid === "duplicated occurrence" ? "带底单，另外也得带底单。" : "带底单，临走前还得打电话。";
    await say("记着还相机。", [tool("ask_owner", { need: "defer",
      parts: [{ purpose: "life", text: title, conditions: [] }] })]);
    await say(raw, [tool("update_work", { parts: [{ purpose: "life", text: title, source: source(),
      conditions: [original] }] }), finish()]);
    const before = group();
    const condition = before.jobs[0]!.conditions[0]!;
    const item = f.assistant.state().items.find(i => i.id === condition.item)!;
    if (invalid === "changed in place") f.store.putAssistantItem(item.id, item.ts, { ...item, text: "不要带底单。" });
    if (invalid === "missing fingerprint") delete condition.originalFingerprint;
    if (invalid === "directory") condition.directory = [];
    f.store.writeAssistantWork([{ id: before.id, previous: before.revision, value: before }]);
    f.restart();
    await say(change, [tool("update_work", { parts: [{ purpose: "life", text: title, source: source(),
      conditions: [], retireConditions: [{ item: item.id, authored: original, basis: change }] }] }), finish()]);
    assert.equal(group().jobs[0]!.conditions.length, 0);
    assert.ok(!group().jobs[0]!.retired?.length);
    await say(title, [history(title), quote()]);
    assert.deepEqual(menu(), []);
  });
}

test("pending and completed withdrawals share a page without losing a previous selection", async t => {
  const { f, say, menu, source, revise, save } = setup(t);
  const text = "还礼服", values = Array.from({ length: 12 }, (_, i) => "要求" + String(i).padStart(2, "0"));
  const item = await revise({ text, conditions: values });
  await say("还礼服的条件全都撤回。", [tool("update_work", { parts: [{ purpose: "life", text, source: source(text),
    conditions: [], retireConditions: values.map(authored => ({ item, authored, basis: "条件全都撤回" })) }] }), finish()]);
  await save();
  f.restart();
  let first: string | undefined;
  const answer = await say("两件还东西的记录，撤回过什么？", [history("还"), req => {
    assert.equal(listedMaterials(req).length, 12);
    first = listedMaterials(req).find(r => r.text.includes("要求08"))?.id;
    return history("还", 12);
  }, req => tool("finish_turn", { materials: [{ id: first, topic: "还" },
    { id: listedMaterials(req).find(r => r.text.includes(original))?.id, topic: "还" }] })]);
  assert.equal(menu().length, 2);
  assert.match(answer, /要求08/);
  assert.match(answer, /带底单/);
  assert.doesNotMatch(answer, /下午三点|寄包裹/);
});
