import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Group, Job } from "../src/assistant/work-book.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { finish, fixture, tool, viewer } from "./commitment-fixture.ts";
import { owner, workspace } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const count = (inventory = "all", query?: string) => tool("search_work", { inventory, query });
const show = (...materials: string[]) => tool("finish_turn", { materials });
function summary(req: LlmRequest) {
  const item = listedMaterials(req)[0]!;
  assert.match(item.text, /本端当前可查的.*共 \d+ 项/);
  return item;
}
function list(req: LlmRequest) {
  const row = summary(req);
  assert.ok("list" in row && typeof row.list === "string");
  return show(row.list);
}
function details(req: LlmRequest) {
  const row = summary(req);
  assert.ok("details" in row && typeof row.details === "string");
  return show(row.details);
}
const select = (req: LlmRequest) => show(summary(req).id);
const deferred = (title: string) => tool("ask_owner", { need: "defer", parts: [{ text: title, purpose: "life" }] });

test("work counts use live jobs, not the groups, conditions, broad search matches, receipts or scheduled reminders", async t => {
  const f = fixture(t, []);
  f.enqueue(tool("ask_owner", { need: "defer", parts: [
    { text: "去取围巾", purpose: "life", conditions: ["明天", "六点"] },
    { text: "取眼镜", purpose: "life" }, { text: "取手机", purpose: "life" }, { text: "寄钥匙", purpose: "life" },
  ] }));
  await f.send("明天六点去取围巾，取眼镜，取手机，寄钥匙。都先别办。");
  const tasks = f.assistant.state(viewer.id).works!;
  assert.equal(tasks.length, 4);
  for (const [title, op] of [["取眼镜", "pause"], ["取手机", "takeover"], ["寄钥匙", "cancel"]] as const) {
    const { id, version } = tasks.find(row => row.title === title)!;
    f.assistant.controlWork(viewer.id, { id, version, op });
  }
  const ids: string[] = [];
  f.enqueue(count(), req => {
    const total = summary(req);
    ids.push(total.id);
    return count("pending");
  }, req => {
    ids.push(summary(req).id);
    return count("pending", "六点");
  }, req => show(...ids, summary(req).id));
  const answer = await f.send("一共几项未办结？其中待补的呢，名字里带六点的待补项有几件？");
  assert.equal(answer.replyOrigin, "records", answer.text);
  assert.match(answer.text, /未办结委托共 3 项.*待补充 1 项.*已暂停 1 项.*已接手 1 项/);
  assert.match(answer.text, /待补充.*委托共 1 项。\n.*现标题含「六点」.*共 0 项。/);
  assert.doesNotMatch(answer.text, /眼镜|手机|围巾|钥匙|明天/);
  f.enqueue(count(), list);
  const all = await f.send("逐项说说。");
  assert.match(all.text, /围巾」还在等你补充/);
  assert.match(all.text, /眼镜」已暂停/);
  assert.match(all.text, /手机」已交由你接手/);
  assert.doesNotMatch(all.text, /钥匙|明天|六点/);
  f.enqueue(count("pending"), details);
  const known = await f.send("还没补完的事有哪些？各自已经定了什么、还缺什么？");
  assert.match(known.text, /待补充.*共 1 项。[\s\S]*去取围巾.*「明天」.*「六点」.*还没排定完整的提醒时间/);
  assert.doesNotMatch(known.text, /眼镜|手机|钥匙|提醒已记录/);
  f.enqueue(count("pending"), select);
  const speech = await f.assistant.speakTurn("还有几项没补完？", {
    call: { deviceId: viewer.id }, signal: AbortSignal.timeout(3000),
  });
  assert.match(speech, /待补充.*共 1 项/);
  assert.deepEqual(f.sends, []);
});

test("work details report only surviving conditions after rename, a new time and restart", async t => {
  type Step = LlmResult | ((req: LlmRequest) => LlmResult);
  const queue: Step[] = [];
  const f = workspace(t, async req => {
    const next = queue.shift()!;
    return typeof next === "function" ? next(req) : next;
  });
  const say = async (text: string, ...steps: Step[]) => {
    queue.push(...steps);
    f.assistant.say(text, owner);
    await setImmediate();
    assert.equal(queue.length, 0);
    return f.assistant.state().items.at(-1)!.text;
  };
  const title = "取纸鸢", next = "取棋盒", original = "下午三点", replacement = "下午五点", other = "门口等";
  const amend = (part: Record<string, unknown>) => tool("update_work", { parts: [{ purpose: "life", ...part }] });
  await say("先记下" + title + "，" + original + "，" + other, amend({ text: title, source: "new", conditions: [original, other],
    schedule: { at: "2026-04-01T15:00", basis: [{ authored: original }] } }), finish());
  const job = () => f.store.listAssistantWork<Group>()[0]!.jobs[0]!;
  const item = job().conditions[0]!.item;
  await say(title + "改成" + next + "，" + replacement + "，先别安排。", amend({ text: next,
    source: job().source, conditions: [replacement], retireConditions: [{ item, authored: original, basis: replacement }],
    schedule: { at: "2026-04-01T17:00", basis: [{ authored: replacement }] } }), finish());
  f.restart();
  assert.equal(job().body?.text, next);
  assert.deepEqual(job().conditions.map(c => c.authored), [other, replacement]);
  const report = await say("之前的委托现在定了什么？", count("pending"), details);
  assert.match(report, /取棋盒.*门口等.*下午五点.*暂定 2026-04-01 17:00，尚未安排/);
  assert.match(report, /条件已暂存 1 项/);
  assert.doesNotMatch(report, /纸鸢|三点|15:00|提醒已记录|还在等你补充/);
  assert.deepEqual(f.assistant.state().affairs, []);
});

for (const scenario of ["detail", "not-a-read", "list", "removed", "superseded"] as const)
  test("a pending clock can be quoted in an explicit report without becoming a schedule · " + scenario, async t => {
    const f = fixture(t);
    const title = "取修好的钟", next = "寄出搪瓷杯", old = "下午三点", later = "下午四点";
    const amend = (part: Record<string, unknown>) => tool("update_work", { parts: [{ purpose: "life", ...part }] });
    const job = () => f.store.listAssistantWork<Group>()[0]!.jobs[0]!;
    f.enqueue(amend({ text: title, source: "new", conditions: [old],
      schedule: { at: "2026-04-01T15:00", basis: [{ authored: old }] } }), finish());
    await f.send(title + "，" + old + "。先放着。");
    const prior = job().from.item;
    f.enqueue(amend({ text: next, source: job().source, conditions: [], retireConditions: [] }), finish());
    await f.send(old + "作废。" + title + "改成" + next + "，" + later + "。别提旁边小店的名字。");
    const held = job();
    if (scenario === "removed") f.store.clearAssistantItems();
    f.enqueue(count("pending"));
    if (scenario === "not-a-read") {
      const fresh = "按新时间。";
      f.enqueue(amend({ text: next, source: held.source, conditions: [],
        retireConditions: [{ item: prior, authored: old, basis: fresh }],
        schedule: { at: "2026-04-01T16:00", basis: [{ item: held.from.item, authored: later }] } }),
        req => { assert.match(JSON.stringify(req.messages.at(-1)), /work_schedule_required/); return finish(); });
      await f.send(fresh);
    } else {
      f.enqueue(req => {
        if (scenario === "superseded") f.store.clearAssistantItems();
        return scenario === "list" ? list(req) : details(req);
      });
      if (scenario === "superseded") f.enqueue(req => {
        assert.match(JSON.stringify(req.messages.at(-1)), /资料已变化/);
        return finish();
      });
      const result = await f.send("只核对现在的条件。");
      assert.doesNotMatch(result.text, /小店|三点|15:00|提醒已记录/);
      if (scenario === "detail") assert.match(result.text, /改口原话.*下午四点.*尚未核定/);
      else assert.doesNotMatch(result.text, /四点/);
    }
    assert.equal(f.pending(), 0);
    assert.deepEqual(job(), held);
    assert.deepEqual(f.assistant.state().affairs, []);
  });

test("a scoped empty count cannot survive a new job, or a count-preserving pause and resume", async t => {
  const f = fixture(t, []);
  const title = "给妈妈打电话";
  let stale = "";
  f.enqueue(count("pending", title), req => {
    stale = summary(req).id;
    return tool("update_work", { parts: [{ purpose: "life", source: "new", text: title, conditions: [] }] });
  }, () => show(stale), req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /资料已变化/);
    return count("pending", title);
  }, select);
  const answer = await f.send("给妈妈打电话，先记下。现在几项没补？");
  assert.match(answer.text, /现标题含「给妈妈打电话」.*共 1 项/);
  assert.doesNotMatch(answer.text, /共 0 项/);
  const change = (op: "pause" | "resume") => {
    const { id, version } = f.assistant.state(viewer.id).works![0]!;
    return tool("control_work", { id, version, op });
  };
  f.enqueue(count(), req => {
    stale = summary(req).id;
    return change("pause");
  }, () => change("resume"), () => show(stale), req => {
    assert.match(JSON.stringify(req.messages.at(-1)), /资料已变化/);
    return finish();
  });
  assert.doesNotMatch((await f.send("一共几件？暂停后恢复。")).text, /共 1 项/);
  assert.equal(f.pending(), 0);
});

test("a title count requires current owner wording and cannot turn a shorter shared verb into a match", async t => {
  const f = fixture(t, []);
  f.enqueue(deferred("给爸爸打电话"));
  await f.send("给爸爸打电话");
  for (const query of ["给爸爸打电话", "打电话", ""]) {
    f.enqueue(count("pending", query), req => {
      assert.match(JSON.stringify(req.messages.at(-1)), /"is_error":true/);
      return count("pending", "给妈妈打电话");
    }, select);
    const answer = await f.send("> 给爸爸打电话\n\n给妈妈打电话这件事还在待补里吗？");
    assert.match(answer.text, /现标题含「给妈妈打电话」.*共 0 项。/);
    assert.doesNotMatch(answer.text, /爸爸|未发送|已完成/);
  }
});

test("a restart retains every page of jobs, isolates other viewers, drops revoked sources and distinguishes uncertain results", async t => {
  const steps: Array<LlmResult | ((req: LlmRequest) => LlmResult)> = [];
  const f = workspace(t, async req => {
    const step = steps.shift()!;
    return typeof step === "function" ? step(req) : step;
  });
  f.grant();
  const version = f.assistant.permissions.snapshot("read").get(f.a.key)!;
  const phone = f.store.createDevice({ name: "other viewer", kind: "viewer" }).device;
  const make = (id: string, patch?: Partial<Job>): Job => ({
    source: { id, version: 1 }, state: "open", from: { item: id, at: f.now },
    body: { text: "待定行程" + id, purpose: "life" }, updatedAt: f.now, grants: [], conditions: [], ...patch,
  });
  const group = (id: string, jobs: Job[], actor = owner.id): Group => ({
    id, owner: actor, origin: id, revision: "revision-" + id, jobs,
  });
  const groups = [
    ...Array.from({ length: 14 }, (_, i) => group("g" + i, [make(String(i))])),
    group("g15", [
      make("interrupted", { processing: "interrupted" }),
      make("retry", { conditions: [{ item: "retry", at: f.now, authored: "", need: "retry" }] }),
      make("closed", { state: "completed" }), make("retired", { state: "cancelled" }),
      make("private", { grants: [[f.a.key, version]],
        body: { text: "不应出现在汇总中的正文", purpose: "message", recipients: [f.a.key] } }),
    ]),
    group("other", [make("other")], phone.id),
  ];
  f.store.writeAssistantWork(groups.map(value => ({ id: value.id, value })));
  f.restart();
  const say = async (script: typeof steps, actor = owner) => {
    steps.push(...script);
    f.assistant.say("清点未办事项。", actor);
    await setImmediate();
    assert.equal(steps.length, 0);
    return f.assistant.state().items.at(-1)!.text;
  };
  for (const offset of [0, 12, 24]) {
    const summaryOnly = await say([tool("search_work", { offset }), select]);
    assert.match(summaryOnly, /共 17 项.*待补充 15 项.*结果待核实 1 项.*待重试 1 项/);
    assert.doesNotMatch(summaryOnly, /待定行程|正文/);
  }
  const all = await say([count(), list]);
  assert.equal((all.match(/待定行程/g) ?? []).length, 16);
  assert.match(all, /捎话委托/);
  assert.doesNotMatch(all, /正文|other|closed|retired/);
  const expanded = await say([count(), details]);
  assert.match(expanded, /捎话委托/);
  assert.doesNotMatch(expanded, /正文|other|closed|retired/);
  assert.match(await say([count(), select], phone), /共 1 项/);
  f.revoke();
  f.grant();
  f.restart();
  assert.match(await say([count("pending"), select]), /共 14 项/);
  const latest = await say([count(), list]);
  assert.match(latest, /共 16 项/);
  assert.doesNotMatch(latest, /正文|捎话|other/);
  assert.deepEqual([f.reads, f.submissions, f.notices], [[], [], []]);
});
