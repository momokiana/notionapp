import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { ConvEvent } from "@xiaoaixiaoai/protocol";
import { call, start, text, workspace } from "./event-fixture.ts";
import { encodeRuntimeLocalId, encodeRuntimeSessionKey } from "../../../packages/protocol/src/runtime-target.ts";

const running = (at: number) => ({
  source: "codexDesktop", turnId: "first", startedAt: start - 10_000, phase: "running", at,
} as const);
const report = () => text('{"verdict":"report"}');
const later = () => text('{"verdict":"later","delayMinutes":1}');
const assessment = "装配的尺寸已核对，还在等验收表。";
const step = (ts: number, body = "完成尺寸检查，验收表未交。") => ({
  kind: "assistant_message", phase: "commentary", partial: true, id: "step-" + ts,
  session: "sample", turnId: "first", ts, text: body,
} as const);

function project(t: TestContext) {
  const f = workspace(t, async () => report());
  f.grant();
  f.hooks.review = async req => {
    const { publication } = JSON.parse(String(req.messages[0]!.content));
    const subject = publication.subjects[0];
    return call("audit_reply", {
      kind: "conversation", speech: assessment, citations: [(subject.progress ?? subject.reply).id],
    });
  };
  f.publish({ observation: running(start - 5000) });
  return Object.assign(f, {
    update(ts: number, row: ConvEvent = step(ts)) {
      f.pages.set(f.a.key, [row]);
      f.publish({ observation: running(ts) });
    },
    end() {
      f.pages.set(f.a.key, [{
        kind: "assistant_message", phase: "final_answer", ts: start, turnId: "first",
        id: "final", session: "sample", text: "尺寸核完了，还没有验收表。",
      }]);
      f.publish({ status: "done", observation: { ...running(start), phase: "completed" } });
    },
  });
}

test("an unassigned project coalesces new public steps into one cited chat report", async t => {
  const f = project(t);
  f.update(start - 1000, step(start - 1000, "较早的更新"));
  f.update(start);
  await f.advance(100);
  assert.equal(f.history.length, 1);
  assert.match(JSON.stringify(f.history[0]!.messages), /完成尺寸检查/);
  assert.doesNotMatch(JSON.stringify(f.history[0]!.messages), /较早的更新/);
  assert.deepEqual(f.notices.map(n => [n.kind, n.body, n.eventId]), [["progress", assessment, step(start).id]]);
  assert.equal(f.notices[0]?.verdict, undefined);
  const item = f.assistant.state().items.at(-1)!;
  assert.equal(item.role, "notice");
  assert.equal(item.notice?.projectReport, true);
  assert.equal(item.sources?.[0]?.event, step(start).id);
  assert.deepEqual(f.reads, [f.a.key, f.a.key]);
  f.publish();
  await f.advance(100);
  f.restart();
  f.publish();
  await f.advance(100);
  assert.equal(f.history.length, 1);
  assert.deepEqual([...f.submissions, ...f.other], []);
});

for (const mode of ["runtime", "manual", "already named"] as const) {
  test("project identity is visible in the audited chat heading · " + mode, async t => {
    const f = workspace(t, async () => report());
    const localId = encodeRuntimeLocalId("codex", "assembly", "sample");
    const session = encodeRuntimeSessionKey("codex", "assembly", "sample");
    Object.assign(f.a, {
      localId, sessionKey: session, key: "pc/runtime:" + localId,
      where: "装配", title: mode === "already named" ? "装配 · 核对尺寸" : "核对尺寸",
    });
    if (mode === "manual") await f.bind(f.a, "手动分工");
    f.grant();
    f.hooks.review = async () => call("audit_reply", { kind: "conversation", speech: assessment, citations: ["r1"] });
    f.pages.set(f.a.key, [{ ...step(start), session }]);
    f.publish({ observation: running(start - 1000) });
    f.publish({ observation: running(start) });
    await f.advance(100);
    const n = f.notices[0]!;
    assert.equal(n.title, JSON.parse(String(f.audits[0]!.messages[0]!.content)).publication.title);
    if (mode === "manual") assert.match(n.title, /^手动分工 · /);
    else assert.match(n.title, /^装配 · 核对尺寸 · /);
  });
}

test("the cited analysis can call out a decision without claiming the turn ended", async t => {
  const f = project(t);
  const question = "出图需要你定尺寸，用大图还是小图？";
  f.hooks.review = async () => call("audit_reply", {
    kind: "conversation", speech: question, needsDecision: true, citations: ["r1"],
  });
  f.update(start, step(start, "尺寸有大小两个选项，需要本人决定。"));
  await f.advance(100);
  const n = f.notices[0]!;
  assert.equal(n.verdict, "decide");
  assert.equal(n.body, question);
  assert.equal(n.observations?.[0]?.observation?.phase, "running");
});

test("a newer public event cancels a deferred one, even in the same running turn", async t => {
  const f = project(t);
  f.hooks.script = async () => f.history.length === 1 ? later() : report();
  f.update(start);
  await f.advance(100);
  f.update(f.now);
  await f.advance(100);
  await f.advance(60_000);
  assert.equal(f.history.length, 2);
  assert.deepEqual(f.notices.map(n => n.eventId), [step(start + 100).id]);
});

test("a directory catch-up during composition preserves precisely the cited progress", async t => {
  const f = project(t);
  f.hooks.onRead = async page => { page.observation = running(start); };
  f.hooks.review = async () => {
    f.publish({ observation: running(start) });
    return call("audit_reply", { kind: "conversation", speech: assessment, citations: ["r1"] });
  };
  f.update(start - 1000, step(start));
  await f.advance(100);
  await f.advance(100);
  assert.equal(f.history.length, 1);
  assert.deepEqual(f.notices.map(n => n.eventId), [step(start).id]);
});

test("a precise finish reminder keeps its own delivery instead of a stream of unsolicited progress", async t => {
  const f = workspace(t, async () => report());
  const grantVersion = f.grant().version;
  f.store.putReminder("finished", {
    id: "finished", createdAt: f.now, agent: f.a.key, text: "告诉我结果出来了", until: "finished", grantVersion,
  });
  f.restart();
  f.publish({ observation: running(start - 1000) });
  f.pages.set(f.a.key, [step(start)]);
  f.publish({ observation: running(start) });
  await f.advance(100);
  f.publish({ status: "done", observation: { ...running(f.now), phase: "completed" } });
  await f.advance(100);
  assert.deepEqual(f.history, []);
  assert.deepEqual(f.notices.map(n => n.kind), ["reminder"]);
});

for (const mode of ["skip", "report"] as const) {
  test("a lagging directory catching up cannot wake the same public step twice · " + mode, async t => {
    const f = project(t);
    f.hooks.script = async () => text(JSON.stringify({ verdict: mode }));
    f.hooks.onRead = async page => { page.observation = running(start); };
    f.update(start - 1000, step(start));
    await f.advance(100);
    f.publish({ observation: running(start) });
    await f.advance(100);
    assert.equal(f.history.length, 1);
    assert.equal(f.notices.length, mode === "skip" ? 0 : 1);
  });
}

for (const change of ["ended", "withdrawn", "same id changed", "not visible", "different turn", "uncited", "quiet"] as const) {
  test("a working update requires original visible evidence throughout · " + change, async t => {
    const f = project(t);
    if (change === "quiet") await f.assistant.manage({ op: "quiet", until: start + 1000 });
    if (change === "uncited") f.hooks.review = async () => call("audit_reply", { kind: "conversation", speech: "声称已验收" });
    f.hooks.onRead = async page => {
      if (change === "not visible") page.events = [];
      if (change === "different turn") page.events[0]!.turnId = "second";
      if (f.reads.length !== 2) return;
      if (change === "ended") page.observation = { ...running(start), phase: "completed" };
      if (change === "withdrawn") f.revoke();
      if (change === "same id changed") page.events = [step(start, "另一条消息")];
    };
    f.update(start);
    await f.advance(100);
    if (["not visible", "different turn", "quiet"].includes(change)) assert.deepEqual(f.history, []);
    if (change === "quiet") assert.deepEqual(f.reads, []);
    assert.deepEqual([...f.submissions, ...f.notices], []);
  });
}

test("Astra can defer without caching wording, then inspect the final reply and report once", async t => {
  const f = project(t);
  f.hooks.script = async req => {
    if (f.history.length === 1) return later();
    if (req.messages.length === 1) return call("read_agent", { agent: f.a.key });
    return report();
  };
  f.end();
  await f.advance(100);
  assert.deepEqual([...f.audits, ...f.notices], []);
  await f.advance(59_999);
  assert.equal(f.history.length, 1);
  await f.advance(1);
  assert.equal(f.history.length, 3);
  assert.deepEqual(f.notices.map(n => [n.body, n.eventId]), [[assessment, "final"]]);
  f.publish();
  await f.advance(60_000);
  assert.equal(f.notices.length, 1);
});

test("an old-style host cannot publish a project report after the original was replaced", async t => {
  const f = workspace(t, async req => req.messages.length === 1
    ? call("read_agent", { agent: "pc/runtime:sample" }) : report());
  f.grant();
  f.hooks.review = async () => call("audit_reply", { kind: "conversation", speech: assessment, citations: ["r1"] });
  f.hooks.onRead = async page => {
    if (f.reads.length === 2) page.events = [];
  };
  f.publish();
  f.publish({ status: "done" });
  await f.advance(100);
  assert.equal(f.reads.length, 2);
  assert.deepEqual(f.notices, []);
});

for (const change of ["quiet", "regrant", "new turn", "offline", "later again"] as const) {
  test("a requested review cannot outlive its boundaries or reschedule forever · " + change, async t => {
    const f = project(t);
    f.hooks.script = async () => later();
    f.end();
    await f.advance(100);
    if (change === "quiet") await f.assistant.manage({ op: "quiet", until: f.now + 100_000 });
    if (change === "regrant") { f.revoke(); f.grant(); }
    if (change === "offline") f.assistant.onHostOffline("pc");
    if (change === "new turn") f.publish({ status: "working", observation: {
      ...running(f.now), startedAt: f.now, turnId: "second",
    } });
    await f.advance(60_000);
    await f.advance(60_000);
    assert.equal(f.history.length, change === "later again" ? 2 : 1);
    assert.deepEqual([...f.notices, ...f.submissions, ...f.audits], []);
  });
}

test("only prior same-session reports from the current grant inform the timing decision", async t => {
  const f = project(t);
  f.update(start);
  await f.advance(100);
  f.hooks.script = async () => text('{"verdict":"skip"}');
  f.update(f.now);
  await f.advance(100);
  assert.ok(String(f.history.at(-1)!.messages[0]!.content).includes(assessment));
  f.revoke();
  f.grant();
  f.publish();
  f.update(f.now);
  await f.advance(100);
  assert.equal(f.history.length, 3);
  assert.ok(!String(f.history.at(-1)!.messages[0]!.content).includes(assessment));
  assert.equal(f.notices.length, 1);
});
