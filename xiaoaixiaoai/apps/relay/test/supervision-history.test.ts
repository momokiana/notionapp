import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { Supervision } from "@xiaoaixiaoai/protocol";
import { summarizeSupervision } from "../src/assistant/supervision-review.ts";
import { call, owner, start, text, workspace } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const minute = 60_000;
const goal = "核对展架尺寸和承重";
const review = { assessment: "尺寸已有记录，承重还没有实测。", next: "核对负载报告" };
const silent = (assessment?: typeof review) => text(JSON.stringify({ verdict: "skip", review: assessment }));

function delayRead() {
  let resolve!: () => void;
  const promise = new Promise<void>(done => { resolve = done; });
  return { promise, resolve };
}

async function watch(t: TestContext) {
  let step = 0;
  const f = workspace(t, async () => step++ === 0
    ? call("start_supervision", {
      agent: "pc/runtime:sample", goal, acceptance: "实测表齐备", hours: 1, check_minutes: 10,
    }) : call("finish_turn", {}));
  await f.bind();
  f.grant();
  f.assistant.say("替我留意一下展架的验收。", owner);
  await flush();
  const action = f.assistant.state().items.find(i => i.action?.kind === "supervise")!.action!;
  await f.assistant.decide(action.id, "confirm", owner.id);
  const id = action.supervisionDraft!.id;
  const record = () => f.assistant.state().supervisions!.find(s => s.id === id)!;
  const archived = () => f.assistant.state().supervisionHistory!.find(s => s.id === id)!;
  assert.equal(record().confirmedAt, f.now);
  const progress = (id: string, value: string) => {
    const meta = { session: f.a.sessionKey!, ts: f.now, turnId: "live" };
    f.a.canSend = false;
    f.a.observation = { source: "codexDesktop", turnId: "live", startedAt: start, at: f.now, phase: "running" };
    f.pages.get(f.a.key)!.push(
      { ...meta, id: "private-" + id, kind: "reasoning", text: "内部推理片段" },
      { ...meta, id, kind: "assistant_message", phase: "commentary", partial: true, text: value },
    );
  };
  const inspect = (assessment?: typeof review) => {
    let step = 0;
    f.hooks.script = async () => step++ % 2 === 0 ? call("read_agent", { agent: f.a.key }) : silent(assessment);
  };
  return { f, id, record, archived, progress, inspect };
}

test("a restart keeps the exact remaining schedule and excludes the expiry instant", async t => {
  const { f, progress, inspect, archived } = await watch(t);
  progress("size", "核查承重。");
  inspect(review);
  for (let pending = 4; pending >= 0; pending--) {
    if (pending === 1) f.restart();
    await f.advance(10 * minute);
    const request = String(f.history.at(-2)!.messages[0]!.content);
    const { facts } = JSON.parse(request.slice(request.lastIndexOf("\n") + 1));
    assert.equal(facts.remainingPolls, pending);
    assert.equal(facts.nextPollAt, pending ? f.now + 10 * minute : null);
  }
  await f.advance(10 * minute);
  assert.equal(archived().checks?.length, 5);
  assert.equal(f.reads.length, 5);
});

test("a silent direction review is distinct from a read, survives expiry and remains tied to its source", async t => {
  const { f, id, record, archived, progress, inspect } = await watch(t);
  progress("first-size", "高度正在复测。");
  inspect();
  await f.advance(10 * minute);
  assert.equal(record().checks?.[0]?.outcome, "read");
  assert.equal(record().lastCheckedAt, f.now);
  inspect(review);
  await f.advance(10 * minute);
  assert.equal(record().checks?.[1]?.changed, false);
  progress("second-size", "高度复测完毕。");
  f.restart();
  await f.advance(10 * minute);
  assert.equal(record().checks?.[2]?.changed, true);
  assert.match(JSON.stringify(f.history.at(-2)), /高度正在复测/);
  assert.doesNotMatch(JSON.stringify(f.history), /内部推理片段/);
  f.assistant.clear();
  await f.advance(30 * minute);
  f.restart();
  const s = summarizeSupervision(archived());
  assert.equal(record(), undefined);
  assert.equal(s.endReason, "expired");
  assert.equal(s.endedAt, start + 60 * minute);
  assert.equal(s.reads, 3);
  assert.equal(s.reviews, 2);
  assert.equal(s.missed, 2);
  assert.equal(s.failed, 0);
  assert.equal(s.latest?.kind, "progress");
  assert.equal(s.latest?.source?.event, "second-size");
  assert.equal(s.latest?.turnId, "live");
  assert.equal(s.latestReview?.next, review.next);
  assert.deepEqual([...f.notices, ...f.submissions], []);
  assert.deepEqual(f.reads, [f.a.key, f.a.key, f.a.key]);
  let step = 0;
  f.hooks.script = async req => step++ === 0 ? call("list_supervisions", { id })
    : call("finish_turn", { materials: listedMaterials(req).map(row => row.id) });
  f.assistant.say("怎么看的？", owner);
  await flush();
  const response = f.assistant.state().items.at(-1)!;
  assert.equal(response.supervisionId, id);
  assert.match(response.text, /有读取记录 3 轮，方向判断 2 轮，失败 0 轮，漏查 2 轮/);
  assert.match(response.text, /高度复测完毕/);
  assert.deepEqual(response.sources?.map(s => s.event), ["second-size"]);
  assert.doesNotMatch(JSON.stringify(s), /内部推理片段|pendingReceipt|requestId|nextPollAt/);
});

for (const changed of [false, true]) {
  test("a supervised notice rechecks a progress citation without turning it into completion · changed=" + changed, async t => {
    const { f, id, progress } = await watch(t);
    progress("size", "尺寸正在复测，承重未验证。");
    f.pages.get(f.a.key)!.unshift({ kind: "tool_result", id: "private", ts: f.now, call_id: "x",
      session: f.a.sessionKey!, output: "私有工具内容", is_error: false });
    f.hooks.script = async req => req.messages.length === 1 ? call("read_agent", { agent: f.a.key })
      : text(JSON.stringify({ verdict: "working", review }));
    f.hooks.review = async req => {
      const subject = JSON.parse(String(req.messages[0]!.content)).publication.subjects[0];
      assert.equal(subject.reply, undefined);
      assert.equal(subject.progress.text, "尺寸正在复测，承重未验证。");
      if (changed) f.pages.set(f.a.key, []);
      return call("audit_reply", { kind: "conversation", speech: "承重还缺实测。", citations: [subject.progress.id] });
    };
    await f.advance(10 * minute);
    assert.equal(f.audits.length, 1);
    assert.equal(f.notices.length, changed ? 0 : 1);
    assert.doesNotMatch(JSON.stringify([f.history, f.notices, f.audits]), /内部推理片段|私有工具内容/);
    if (!changed) {
      const item = f.assistant.state().items.at(-1)!;
      assert.equal(item.supervisionId, id);
      assert.equal(item.sources?.[0]?.event, "size");
      assert.equal(item.notice?.stage, "运行中");
      assert.equal(item.notice?.body, "承重还缺实测。");
      assert.match(item.notice!.details!, /公开进度/);
    }
    assert.deepEqual(f.submissions, []);
  });
}

test("a review without a matching public event cannot promote a failed or empty read", async t => {
  const { f, record, inspect } = await watch(t);
  inspect(review);
  f.hooks.onRead = async () => { throw new Error("私有错误细节"); };
  await f.advance(10 * minute);
  assert.equal(record().lastCheckedAt, undefined);
  assert.equal(record().checks?.[0]?.outcome, "failed");
  f.hooks.onRead = async page => { page.events = []; };
  await f.advance(10 * minute);
  assert.equal(record().checks?.[1]?.outcome, "read");
  f.hooks.script = async () => silent(review);
  await f.advance(10 * minute);
  const s = summarizeSupervision(record());
  assert.equal(s.reads, 1);
  assert.equal(s.failed, 2);
  assert.equal(s.reviews, 0);
  assert.equal(s.latest, undefined);
  assert.doesNotMatch(JSON.stringify(record()), /私有错误细节|负载报告/);
  assert.deepEqual([...f.notices, ...f.submissions], []);
});

test("restart interrupts an outstanding reservation without fabricating a read or replaying a past slot", async t => {
  const { f, record, inspect } = await watch(t);
  inspect(review);
  const gate = delayRead();
  f.hooks.onRead = () => gate.promise;
  await f.advance(10 * minute);
  assert.equal(record().checks?.[0]?.outcome, "running");
  assert.equal(record().lastCheckedAt, undefined);
  f.restart();
  gate.resolve();
  await f.advance(minute);
  assert.equal(record().checks?.[0]?.outcome, "failed");
  assert.match(record().checks![0]!.reason!, /重启/);
  assert.equal(record().lastCheckedAt, undefined);
  assert.deepEqual(f.reads, [f.a.key]);
  inspect(review);
  await f.advance(29 * minute);
  const s = summarizeSupervision(record());
  assert.equal(s.missed, 2);
  assert.equal(s.reviews, 1);
  assert.equal(s.reads, 1);
  assert.deepEqual(f.reads, [f.a.key, f.a.key]);
});

test("a manual stop survives stale asynchronous results and regrant cannot disclose it", async t => {
  const { f, id, archived } = await watch(t);
  const gate = delayRead();
  let step = 0;
  f.hooks.script = async () => {
    if (!step++) return call("read_agent", { agent: f.a.key });
    await gate.promise;
    return silent(review);
  };
  await f.advance(10 * minute);
  assert.ok(f.assistant.stopSupervision(id));
  gate.resolve();
  await flush();
  f.restart();
  assert.equal(archived().endReason, "stopped");
  assert.equal(archived().checks?.[0]?.outcome, "read");
  assert.equal(archived().checks?.[0]?.assessment, undefined);
  assert.equal(f.assistant.stopSupervision(id), false);
  f.assistant.clear();
  f.revoke();
  f.grant();
  f.restart();
  assert.equal(archived(), undefined);
  const before = f.history.length;
  let request = 0;
  f.hooks.script = async () => request++ ? call("finish_turn", {}) : call("list_supervisions", { id });
  f.assistant.say("原来交接了什么？", owner);
  await flush();
  assert.doesNotMatch(JSON.stringify(f.history.slice(before)), /展架尺寸和承重|sample 的原话|实测表齐备/);
  assert.equal(f.assistant.state().items.at(-1)?.supervisionId, undefined);
  assert.equal(f.store.listSupervisions<Supervision>()[0]?.endReason, "stopped");
});

test("quiet periods and an offline host record missed slots, never check an unrelated neighbor", async t => {
  const { f, record, inspect } = await watch(t);
  f.grant(f.b);
  f.b.title = f.a.title;
  inspect(review);
  await f.assistant.manage({ op: "quiet", until: f.now + 11 * minute });
  await f.advance(10 * minute);
  f.agents.shift();
  await f.advance(10 * minute);
  f.agents.unshift(f.a);
  await f.advance(10 * minute);
  assert.equal(summarizeSupervision(record()).missed, 2);
  assert.match(record().checks![0]!.reason!, /免打扰/);
  assert.match(record().checks![1]!.reason!, /离线/);
  assert.deepEqual(f.reads, [f.a.key]);
  assert.equal(record().checks?.[2]?.source?.agent, f.a.key);
});

async function revise(f: ReturnType<typeof workspace>) {
  let stage = 0;
  f.hooks.script = async () => stage++ ? call("finish_turn", {}) : call("start_supervision", {
    agent: f.a.key, goal: "先看承重", acceptance: "收到承重表",
  });
  f.assistant.say("等等，改成只看承重。", owner);
  await flush();
  return f.assistant.state().items.find(i => i.action?.kind === "supervise" && i.action.state === "pending")!.action!;
}

test("only confirming revised terms switches responsibility, retaining the previous evidence and deadline", async t => {
  const { f, id, record, archived, inspect } = await watch(t);
  inspect(review);
  await f.advance(10 * minute);
  const card = await revise(f);
  assert.equal(card.replacesSupervisionId, id);
  assert.equal(record().goal, goal);
  assert.equal(archived(), undefined);
  await f.advance(minute);
  assert.equal((await f.assistant.decide(card.id, "confirm", owner.id)).action?.state, "done");
  f.restart();
  const active = f.assistant.state().supervisions!;
  assert.equal(active.length, 1);
  assert.equal(active[0]?.goal, "先看承重");
  assert.equal(active[0]?.expiresAt, start + 60 * minute);
  assert.deepEqual(active[0]?.checks, []);
  assert.equal(archived().endReason, "replaced");
  assert.equal(archived().checks?.[0]?.assessment, review.assessment);
  assert.equal(f.store.listSupervisions<Supervision>().length, 2);
});

test("a stale replacement card cannot resurrect a stopped handoff", async t => {
  const { f, id, archived } = await watch(t);
  const card = await revise(f);
  f.assistant.stopSupervision(id);
  assert.equal(f.assistant.state().items.find(i => i.action?.id === card.id)?.action?.state, "expired");
  assert.notEqual((await f.assistant.decide(card.id, "confirm", owner.id)).action?.state, "done");
  f.restart();
  assert.equal(archived().endReason, "stopped");
  assert.deepEqual(f.assistant.state().supervisions, []);
});

test("a surviving legacy card proves the confirmation only, and never restarts supervision", async t => {
  const { f, id, archived } = await watch(t);
  f.store.deleteSupervision(id);
  f.restart();
  await f.advance(61 * minute);
  assert.deepEqual(f.assistant.state().supervisions, []);
  assert.equal(archived().legacyReceiptOnly, true);
  assert.equal(archived().confirmedAt, start);
  assert.equal(archived().endedAt, undefined);
  assert.equal(archived().endReason, undefined);
  assert.equal(archived().checks, undefined);
  assert.deepEqual([...f.reads, ...f.submissions, ...f.notices], []);
  assert.deepEqual(f.store.listSupervisions(), []);
  let step = 0;
  f.hooks.script = async req => step++ === 0 ? call("list_supervisions", { id })
    : call("finish_turn", { materials: listedMaterials(req).map(row => row.id) });
  f.assistant.say("之前接过班吗？", owner);
  await flush();
  const response = f.assistant.state().items.at(-1)!;
  assert.match(response.text, /旧版仅保留接班确认/);
  assert.doesNotMatch(response.text, /方向判断 0|漏查 0|读取记录 0/);
  f.revoke();
  f.grant();
  assert.equal(archived(), undefined);
});

test("phone history is bounded while the authorized tool can page to older records", async t => {
  const { f, id, record } = await watch(t);
  const base = record();
  f.assistant.stopSupervision(id);
  for (let i = 1; i <= 30; i++) {
    const value: Supervision = { ...base, id: "older-" + i, goal: "早期交接 " + i,
      createdAt: start - i * minute, endedAt: start, endReason: "stopped" };
    f.store.putSupervision(value.id, value);
  }
  f.restart();
  const history = f.assistant.state().supervisionHistory!;
  assert.equal(history.length, 24);
  assert.equal(history[0]?.id, id);
  assert.ok(Buffer.byteLength(JSON.stringify(history)) <= 1024 * 1024);
  let step = 0;
  f.hooks.script = async () => step++ === 0 ? call("list_supervisions", { offset: 24 }) : call("finish_turn", {});
  f.assistant.say("再看看之前的。", owner);
  await flush();
  assert.match(JSON.stringify(f.history.at(-1)!.messages.at(-1)), /早期交接 30/);
});
