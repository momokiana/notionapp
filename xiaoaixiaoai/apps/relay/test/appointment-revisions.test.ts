import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { StoredAffair } from "../src/assistant/agenda.ts";
import { owner, workspace } from "./event-fixture.ts";
import { commit, executionRef, finish, plan, showExecution, tool } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

type Step = LlmResult | ((req: LlmRequest) => LlmResult | Promise<LlmResult>);
const first = "去修车铺取锁", second = "寄出锡茶罐";
const today = "2026-04-01", tomorrow = "2026-04-02";
const day = (date: string) => tool("list_reminders", { date });
const history = (input: Record<string, unknown>) => tool("read_appointment_history", input);
const show = (id: string) => tool("finish_turn", { materials: [id] });
const select = (req: LlmRequest) => show(listedMaterials(req)[0]!.id);
function result(req: LlmRequest, failed = false) {
  const blocks = req.messages.at(-1)!.content;
  assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result");
  assert.equal(!!blocks[0].is_error, failed, blocks[0].content);
  return blocks[0].content;
}
function setup(t: TestContext) {
  const steps: Step[] = [];
  const failures: unknown[] = [];
  const f = workspace(t, async req => {
    try {
      const step = steps.shift();
      assert.ok(step, "unexpected model call");
      return typeof step === "function" ? await step(req) : step;
    } catch (error) { failures.push(error); throw error; }
  });
  const say = async (text: string, sequence: Step[], actor = owner) => {
    await f.advance(1);
    steps.push(...sequence);
    f.assistant.say(text, actor);
    await setImmediate();
    if (failures.length) throw failures.shift();
    const answer = f.assistant.state().items.at(-1)!;
    assert.equal(steps.length, 0, answer.text);
    assert.equal(answer.role, "assistant");
    return answer;
  };
  const row = () => f.assistant.state().affairs![0]!;
  const ref = () => ({ target: row().id, version: row().version! });
  const revise = async (goal: string, at: string, text?: string) => {
    const item = ref();
    await say(goal, [tool("read_execution", item),
      plan({ life: [{ ...item, op: text ? "edit" : "reschedule", ...(text && { text }), at, basis: [{ authored: "五点" }] }] }),
      commit(), finish()]);
    assert.deepEqual(ref(), { target: item.target, version: item.version + 1 });
  };
  const start = async () => {
    await say("今天下午三点提醒我" + first + "。另外一句不要带出去。", [
      plan({ life: [{ op: "reminder", text: first, at: today + "T15:00" }] }), commit(), finish(),
    ]);
    await revise("改成" + second + "，时间换成五点。", today + "T17:00", second);
  };
  return { f, say, row, ref, revise, start };
}

const topic = "上面一条", via = "context";
const question = "先核对上面一条是不是已经办了，之前几点会响？";
const noInstructions = /subject|list_reminders|read_execution|via|target|topic|nextOffset|version|未能完成/;

test("an explicitly reread owner reference separates a withdrawn pre-save condition from the sole saved alarm", async t => {
  const { f, say, ref } = setup(t);
  const source = () => {
    const { id, version } = f.assistant.state(owner.id).works!.find(w => w.state === "open")!;
    return { id, version };
  };
  const purpose = "life", text = "寄出搪瓷杯";
  const at = today + "T16:00";
  const update = (part: Record<string, unknown>) => tool("update_work", { parts: [{ purpose, ...part }] });
  await say("取修好的钟下午三点，地点东门。先记好。", [update({
    text: "取修好的钟", source: "new", conditions: ["下午三点", "地点东门"],
    schedule: { at: today + "T15:00", basis: [{ authored: "下午三点" }] },
  }), finish()]);
  await say("此前三点作废，取修好的钟改成寄出搪瓷杯，下午四点。先放着。", [
    update({ text, source: source(), conditions: [], retireConditions: [] }), finish(),
  ]);
  const [prior, change] = f.assistant.state().items.filter(i => i.role === "user").map(i => i.id);
  await f.advance(45 * 60_000);
  f.restart();
  const inspect = () => tool("search_work", { query: change });
  await say("只核对，不要办。这件事现在有哪几个条件？", [
    plan({ life: [{ op: "reminder", text, source: source(), at: today + "T15:00" }] }),
    inspect(), tool("search_work", { inventory: "pending" }), select,
  ]);
  assert.deepEqual(f.assistant.state().affairs ?? [], []);
  const resume = "按新的时间办。";
  await say(resume, [inspect(), update({ text, source: source(), conditions: [],
    retireConditions: [{ item: prior, authored: "下午三点", basis: "按新的时间办" }],
    schedule: { at, basis: [{ item: change, authored: "下午四点" }] },
  }), req => {
    result(req);
    return plan({ life: [{ op: "reminder", text, source: source(), at, resume }] });
  }, commit(), finish()]);
  const current = ref();
  assert.equal(current.version, 1);
  const check = tool("read_execution", { ...current, via, subject: text });
  const answer = await say(question, [tool("read_execution", current), check, req => {
    assert.equal(JSON.parse(result(req)).basis, "previous");
    return history({ ...current, via, topic });
  }, req => {
    const page = JSON.parse(result(req).split("\n")[0]!);
    assert.deepEqual(page.previous, []);
    assert.deepEqual(page.withdrawnBeforeSave, ["「下午三点」"]);
    assert.doesNotMatch(result(req), /地点|东门|取修好的钟|15:00|fingerprint/);
    return tool("finish_turn", { materials: [{ id: executionRef(req, current.target), via, topic }, listedMaterials(req)[0]!.id] });
  }]);
  assert.equal(answer.replyOrigin, "records", answer.text);
  assert.match(answer.text, /如果你说的「上面一条」.*寄出搪瓷杯.*16:00.*首次保存.*「下午三点」.*保存前已撤回/);
  assert.equal(answer.text.match(/16:00/g)?.length, 1);
  assert.doesNotMatch(answer.text, noInstructions);
  assert.doesNotMatch(answer.text, /已响|15:00|上次改动前|地点|东门|取修好的钟|未核实/);
  assert.deepEqual(f.assistant.state().affairs!.map(a => [a.id, a.version, a.dueAt]),
    [[current.target, 1, Date.parse(at + "+08:00")]]);
  f.restart();
  const recovered = await say(text + "之前说几点？", [history(current), select]);
  assert.match(recovered.text, /16:00.*下午三点.*保存前已撤回/);
  assert.deepEqual([f.reads, f.submissions, f.notices], [[], [], []]);
});

test("an immediate timer supplies its saved version but no invented previous alarm", async t => {
  const { say, ref } = setup(t);
  await say("一小时后提醒我去修车铺取锁。", [tool("set_reminder", { text: first, in_minutes: 60 }), finish()]);
  const current = ref();
  const answer = await say(question, [
    tool("read_execution", { ...current, via, subject: first }), history({ ...current, via, topic }), req => {
      assert.deepEqual(JSON.parse(result(req)).previous, []);
      assert.deepEqual(listedMaterials(req), []);
      return showExecution(current.target, { context: topic }, ["之前几点会响"])(req);
    },
  ]);
  assert.match(answer.text, /上面一条.*取锁.*09:00/);
  assert.match(answer.text, /之前几点会响.*不能确定/);
  assert.doesNotMatch(answer.text, noInstructions);
});

test("a checked pronoun can select a real prior schedule without selecting the status twice", async t => {
  const { say, ref, start } = setup(t);
  await start();
  const current = ref();
  const answer = await say(question, [
    tool("read_execution", { ...current, via, subject: second }), history({ ...current, via, topic }), req => {
      const page = JSON.parse(result(req).split("\n")[0]!);
      assert.deepEqual(page.previous, [{ version: 1, title: "「" + first + "」", dueAt: Date.parse(today + "T15:00+08:00") }]);
      assert.equal(page.withdrawnBeforeSave, undefined);
      return select(req);
    },
  ]);
  assert.match(answer.text, /如果你说的「上面一条」.*寄出锡茶罐.*17:00.*上次改动前是.*取锁.*15:00/);
  assert.equal(answer.text.match(/17:00/g)?.length, 1);
  assert.doesNotMatch(answer.text, /已响|撤回|另外一句/);
});

test("missing reference is actionable for the model but never becomes technical instructions to the owner", async t => {
  const { say, ref, start } = setup(t);
  await start();
  const current = ref();
  const answer = await say(question, [
    tool("read_execution", current), tool("read_execution", { ...current, via, subject: second }),
    history(current), req => {
      assert.match(result(req, true), /via=context.*topic/);
      return showExecution(current.target, { context: topic }, ["之前几点会响"])(req);
    },
  ]);
  assert.match(answer.text, /如果你说的「上面一条」.*17:00/);
  assert.match(answer.text, /之前几点会响.*不能确定/);
  assert.doesNotMatch(answer.text, noInstructions);
  assert.doesNotMatch(answer.text, /取锁|15:00|没改|没响|没有提醒/);
  const rejected = await say(question, [history({ ...current, offset: -1 }), finish()]);
  assert.match(rejected.text, /还没核实/);
  assert.doesNotMatch(rejected.text, noInstructions);
});

for (const reason of ["bare read", "no read", "quoted topic", "old name", "different name", "foreign",
    "restart", "regrant", "old version", "version advanced", "later change"] as const)
  test("appointment history cannot borrow a stale or unrelated reference · " + reason, async t => {
    const { f, say, ref, start } = setup(t);
    f.grant();
    await start();
    const before = ref();
    const other = "晾床单";
    if (reason === "different name") await f.assistant.manage({ op: "create", kind: "todo", text: other });
    if (reason === "restart") f.restart();
    if (reason === "regrant") { f.revoke(); f.grant(); }
    const invalidate = async () => {
      for (const op of ["pause", "resume"] as const) await f.assistant.manage({ op, id: before.target });
    };
    if (reason === "version advanced") await invalidate();
    const row = f.assistant.state().affairs!.find(a => a.id === before.target)!;
    const current = { target: row.id, version: row.version };
    const word = reason === "old name" ? first : reason === "different name" ? other : topic;
    const ask = reason === "quoted topic" ? "> 上面一条\n\n查一下时间。" : word + "改之前呢？";
    const calls: Step[] = [];
    if (reason !== "no read") calls.push(tool("read_execution", reason === "bare read" ? current :
      { ...current, via, subject: second }));
    calls.push(history({ ...current, via, topic: word, ...(reason === "old version" && { version: 1 }) }));
    if (reason === "later change") calls.push(async req => {
      const selected = select(req);
      await invalidate();
      return selected;
    });
    calls.push(req => {
      assert.doesNotMatch(result(req, true), /取锁|15:00/);
      return finish();
    });
    const actor = reason === "foreign" ? f.store.createDevice({ kind: "viewer", name: "phone" }).device : owner;
    const answer = await say(ask, calls, actor);
    assert.doesNotMatch(answer.text, /取锁|15:00|17:00|锡茶罐/);
    assert.doesNotMatch(answer.text, noInstructions);
  });

test("rename and redate, ask both counts, restart, recall the previous and original slots from the actual day", async t => {
  const { f, say, ref, revise, start } = setup(t);
  await start();
  let count = "", clock = "";
  const check = await say("还有几项未办理的委托？三点还会叫我吗？", [
    tool("search_work"), req => {
      assert.match(listedMaterials(req)[0]!.text, /未办结委托共 0 项/);
      count = listedMaterials(req)[0]!.id;
      return tool("list_reminders", { date: today, time: "15:00" });
    }, req => {
      clock = listedMaterials(req)[0]!.id;
      return day(today);
    }, req => {
      const summary = listedMaterials(req)[0]!;
      assert.ok("list" in summary);
      return tool("finish_turn", { materials: [count, clock, summary.list] });
    },
  ]);
  assert.match(check.text, /未办结委托共 0 项。\n.*15:00 .*生活提醒.*共 0 条。\n.*生活提醒共 1 条。\n.*寄出锡茶罐.*17:00/);
  assert.doesNotMatch(check.text, /取锁/);
  await revise("把寄出锡茶罐那一项改到明天五点。", tomorrow + "T17:00");
  const current = ref();
  assert.equal(current.version, 3);
  f.restart();
  const found = await say("明天提醒我的那一项，给我查查改动前的名字和时间。", [
    day(tomorrow), req => {
      assert.doesNotMatch(result(req), /取锁|15:00|另外一句/);
      const match = listedMaterials(req).find(row => row.text.includes(second))!;
      assert.ok("target" in match && "version" in match);
      assert.deepEqual({ target: match.target, version: match.version }, current);
      return history({ target: match.target, version: match.version });
    }, req => {
      const page = JSON.parse(result(req).split("\n")[0]!);
      assert.deepEqual(page.previous, [
        { version: 2, title: "「" + second + "」", dueAt: Date.parse(today + "T17:00+08:00") },
        { version: 1, title: "「" + first + "」", dueAt: Date.parse(today + "T15:00+08:00") },
      ]);
      assert.doesNotMatch(result(req), /另外一句|fingerprint|revisions/);
      return select(req);
    },
  ]);
  assert.equal(found.replyOrigin, "records", found.text);
  assert.match(found.text, /寄出锡茶罐.*4\/2 17:00.*上次改动前是「寄出锡茶罐」.*4\/1 17:00.*去修车铺取锁.*4\/1 15:00/);
  assert.doesNotMatch(JSON.stringify(f.assistant.state().affairs), /revisions|titles|取锁/);
  assert.doesNotMatch(JSON.stringify(f.store.getSetting("affairs")), /取锁|另外一句/);
  const pending = await say("现在还有没补完的事情吗？", [tool("search_work", { inventory: "pending" }), select]);
  assert.match(pending.text, /待补充.*共 0 项/);
  assert.deepEqual(ref(), current);
  assert.deepEqual([f.reads, f.submissions, f.notices], [[], [], []]);
});

test("only the exact day row or an owner title can open history, never by a stale id, a quote or a sibling", async t => {
  const { f, say, ref, start } = setup(t);
  await start();
  const current = ref();
  await f.assistant.manage({ op: "create", text: second, kind: "reminder", dueAt: Date.parse(tomorrow + "T17:00+08:00") });
  f.restart();
  for (const calls of [
    [day(tomorrow), history(current)], [day(today), history({ ...current, version: 1 })],
    [history({ ...current, subject: second })], [tool("list_reminders"), history(current)],
  ]) {
    const reply = await say("> 寄出锡茶罐\n\n明天那一项以前的安排？", [...calls, req => {
      assert.doesNotMatch(result(req, true), /取锁|15:00/);
      return finish();
    }]);
    assert.doesNotMatch(reply.text, /取锁|15:00/);
  }
  const reply = await say("锡茶罐那条改动前呢？", [
    history({ ...current, subject: "锡茶罐" }), select,
  ]);
  assert.match(reply.text, /寄出锡茶罐.*去修车铺取锁.*4\/1 15:00/);
  assert.doesNotMatch(reply.text, /4\/2/);
});

test("a version history is read-only and cannot outlive a change even if a pause is undone", async t => {
  const { f, say, row, ref, start } = setup(t);
  await start();
  const current = ref(), prior = row();
  const text = "再改成读说明书";
  await say(second + "还在吗？" + text, [
    history(current), plan({ life: [{ ...current, op: "edit", text: "读说明书" }] }), req => {
      assert.match(result(req, true), /appointment_read_required/);
      return finish();
    },
  ]);
  assert.deepEqual(row(), prior);
  const reply = await say(second + "的旧安排？", [
    history(current), async req => {
      const choice = select(req);
      for (const op of ["pause", "resume"] as const) await f.assistant.manage({ op, id: current.target });
      return choice;
    }, req => {
      assert.match(result(req, true), /资料已变化/);
      return finish();
    },
  ]);
  assert.doesNotMatch(reply.text, /取锁|15:00/);
  assert.equal(row().version, 4);
});

test("manual reschedules page by actual change versions across restarts, excluding controls, and stop at another device", async t => {
  const { f, say, ref, row, start } = setup(t);
  await start();
  const { target: id } = ref();
  await f.assistant.manage({ op: "pause", id });
  for (let minute = 1; minute <= 11; minute++) {
    await f.assistant.manage({ op: "reschedule", id, dueAt: Date.parse(today + "T17:00+08:00") + minute * 60000 }, owner.id);
  }
  f.restart();
  let nextOffset = 0;
  const firstPage = await say(second + "所有改动呢？", [history(ref()), req => {
    const page = JSON.parse(result(req).split("\n")[0]!);
    assert.deepEqual(page.previous.map((p: { version: number }) => p.version), [13,12,11,10,9,8,7,6]);
    nextOffset = page.nextOffset;
    return select(req);
  }]);
  assert.equal(nextOffset, 8);
  assert.match(firstPage.text, /已暂停.*17:11.*17:10/);
  assert.doesNotMatch(firstPage.text, /取锁/);
  const rest = await say(second + "还有更早的吗？", [history({ ...ref(), offset: nextOffset }), req => {
    const page = JSON.parse(result(req).split("\n")[0]!);
    assert.deepEqual(page.previous.map((p: { version: number }) => p.version), [5,4,3,1]);
    assert.equal(page.nextOffset, undefined);
    return select(req);
  }]);
  assert.match(rest.text, /17:02.*17:01.*17:00.*去修车铺取锁.*15:00/);
  const phone = f.store.createDevice({ kind: "viewer", name: "phone" }).device;
  const neither = (req: LlmRequest) => {
    assert.doesNotMatch(result(req), /取锁|15:00|17:10/);
    assert.deepEqual(listedMaterials(req), []);
    return finish();
  };
  await say(second + "呢？", [history(ref()), neither], phone);
  await f.assistant.manage({ op: "reschedule", id, dueAt: row().dueAt! + 60_000 }, phone.id);
  f.restart();
  await say(second + "呢？", [history(ref()), neither]);
  const other = await say(second + "呢？", [history(ref()), select], phone);
  assert.match(other.text, /17:12.*17:11/);
  assert.doesNotMatch(other.text, /17:10|取锁/);
  f.store.deleteDevice(phone.id);
  f.restart();
  await say(second + "呢？", [history(ref()), neither]);
});

test("an old agenda with title citations but no recorded clocks can prove the former name only", async t => {
  const { f, say, ref, start } = setup(t);
  await start();
  const entries = f.store.getSetting<StoredAffair[]>("affairs")!;
  delete entries[0]!.revisions;
  f.store.putSetting("affairs", entries);
  f.restart();
  const reply = await say(second + "改动前的时间和名字？", [history(ref()), select]);
  assert.match(reply.text, /旧称.*去修车铺取锁.*时间未核实/);
  assert.doesNotMatch(reply.text, /15:00/);
});

for (const missing of ["former citation", "current citation", "target"] as const)
  test("unverified inputs never restore a superseded slot · " + missing, async t => {
    const { f, say, ref, start } = setup(t);
    await start();
    if (missing === "target") {
      const entries = f.store.getSetting<StoredAffair[]>("affairs")!;
      entries[0]!.revisions!.target = "another";
      f.store.putSetting("affairs", entries);
    } else {
      const name = missing === "former citation" ? first : second;
      const item = f.assistant.state().items.find(item => item.role === "user" && item.text.includes(name))!;
      f.store.putAssistantItem(item.id, item.ts, { ...item, text: item.text + "已替换" });
    }
    f.restart();
    const reply = await say(second + "改之前呢？", [history(ref()), req => {
      assert.doesNotMatch(result(req), /取锁|15:00/);
      assert.deepEqual(listedMaterials(req), []);
      return tool("finish_turn", { unverified: ["改之前"] });
    }]);
    assert.match(reply.text, /改之前.*未核实/);
  });
