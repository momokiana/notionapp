import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { latestAgentTurn, type BriefSource, type RpcResult } from "@xiaoaixiaoai/protocol";
import { currentProgress, progressRows } from "../src/assistant/public-progress.ts";
import { draftAnchor } from "../src/assistant/draft-controls.ts";
import { ProjectConsultation } from "../src/assistant/project-consultation.ts";
import { currentReply } from "../src/assistant/project-bindings.ts";
import { transcriptPage } from "../src/assistant/session-transcript.ts";
import { listedMaterials } from "./material-fixture.ts";
import { call, owner, start, text, workspace } from "./event-fixture.ts";

const running = (at: number) => ({ source: "codexDesktop", phase: "running", turnId: "assembly",
  startedAt: start - 10_000, at } as const);
const progress = (ts: number, index = 1) => ({
  kind: "assistant_message", phase: "commentary", partial: true, turnId: "assembly",
  id: "progress-" + index, session: "sample", ts, text: "已核对第 " + index + " 组尺寸，尚未完成验收。",
} as const);

test("all 47 scheduled reads see their actual update when the directory lags one second", async t => {
  let step = 0;
  const f = workspace(t, async () => step++ === 0 ? call("start_supervision", {
    agent: "pc/runtime:sample", goal: "留意装配方向", acceptance: "装配验收表已核实", hours: 8, check_minutes: 10,
  }) : call("finish_turn", {}));
  f.a.observation = running(start);
  f.a.canSend = false;
  f.b.title = f.a.title;
  await f.bind();
  f.grant();
  f.assistant.say("帮我看着装配情况。", owner);
  await flush();
  const action = f.assistant.state().items.find(i => i.action?.kind === "supervise")!.action!;
  await f.assistant.decide(action.id, "confirm", owner.id);
  const visible: number[] = [];
  f.hooks.script = async req => {
    if (req.messages.length === 1) return call("read_agent", { agent: f.a.key });
    const index = f.reads.length;
    if (JSON.stringify(req.messages.at(-1)).includes(progress(f.now, index).text)) visible.push(index);
    return text(JSON.stringify({ verdict: "skip", review: { assessment: "当前已核对尺寸，仍缺验收表。", next: "等验收表" } }));
  };
  f.hooks.onRead = async page => { page.observation = running(f.now); };
  const cadence = 10 * 60_000;
  for (let index = 1; index <= 47; index++) {
    const at = f.now + cadence;
    f.a.observation = running(at - 1000);
    f.a.updatedAt = at - 1000;
    f.pages.set(f.a.key, [progress(at, index)]);
    await f.advance(cadence);
  }
  await f.advance(cadence);
  f.restart();
  const history = f.assistant.state().supervisionHistory![0]!;
  assert.equal(history.endReason, "expired");
  assert.equal(f.reads.length, 47);
  assert.equal(visible.length, 47);
  assert.deepEqual(history.checks?.map(c => [c.kind, c.source?.event, c.source?.agent, c.outcome]),
    visible.map(index => ["progress", progress(start, index).id, f.a.key, "reviewed"]));
  assert.deepEqual([...f.notices, ...f.submissions, ...f.receipts], []);
});

test("project consultation quotes current public progress without granting a reply or a revision anchor", async t => {
  const { a } = workspace(t);
  a.observation = { source: "codexDesktop", phase: "running", turnId: "active", startedAt: start - 100, at: start };
  const line = { kind: "assistant_message", phase: "commentary", partial: true, turnId: "active",
    id: "proof", session: a.sessionKey!, ts: start, text: "正在检查装订。" } as const;
  const page: RpcResult<"session.events"> = { sessionKey: line.session, observation: a.observation, more: false,
    events: [{ kind: "reasoning", text: "不可见", id: "private", session: line.session, ts: start }, line] };
  const review = new ProjectConsultation({
    view: { agents: () => [a], devices: () => [], links: () => [], affairs: () => [], read: async () => page },
    now: () => start, check: () => {}, versions: new Map([[a.key, 1]]), facts: { precedesDraft: () => false },
  });
  const result = JSON.parse(await review.review(a.key));
  assert.equal(result.sources[0].kind, "progress");
  assert.equal(result.sources[0].turnId, "active");
  assert.equal(latestAgentTurn(page.events).reply, undefined);
  assert.equal(draftAnchor(page), undefined);
  const complete: typeof page = { ...page, events: [...page.events,
    { ...line, phase: "final_answer", id: "last", text: "检查结束。", partial: false }] };
  assert.deepEqual([...progressRows(a, complete, start)], [line]);
  assert.equal(currentProgress(a, complete, start), undefined);
  assert.equal(latestAgentTurn(complete.events).reply?.id, "last");
  const sources: BriefSource[] = [];
  const { records } = review.finish(sources, true);
  assert.match(records, /公开进度.*正在检查装订/);
  assert.doesNotMatch(records, /不可见|原会话回复/);
  assert.equal(sources[0]?.event, line.id);
  for (const events of [[line, line], [{ ...line, truncated: true }], [{ ...line, turnId: "other" }],
    [{ ...line, ts: start + 1 }], [{ ...line, ts: start - 101 }]]) {
    assert.equal(currentProgress(a, { ...page, events }, start), undefined);
  }
  a.observation = { ...a.observation, at: start + 1 };
  assert.equal(currentProgress(a, page, start), undefined);
  assert.throws(() => review.finish([], true, [1]), /有效来源/);
});

test("only one running turn and a monotone directory can cover the original update", t => {
  const { a, b } = workspace(t);
  b.title = a.title;
  a.observation = running(start - 1000);
  const page: RpcResult<"session.events"> = { sessionKey: a.sessionKey!, observation: running(start),
    events: [progress(start)], more: false };
  const live = { ...a, observation: running(start - 250) };
  assert.equal(progressRows(a, page, start, live).size, 1);
  assert.equal(currentReply(a, page, "assembly"), false);
  assert.equal(currentProgress(a, page, start)?.id, "progress-1");
  for (const other of [b, { ...live, sessionKey: b.sessionKey }, { ...live, deviceId: "other" },
    { ...live, localId: b.localId }, { ...live, turn: 2 }, { ...live, observation: running(start + 1) },
    { ...live, observation: running(start - 1001) }, { ...live, observation: undefined }])
    assert.equal(progressRows(a, page, start + 10, other).size, 0);
  for (const observation of [running(start - 1001), running(start + 1), { ...running(start), startedAt: start - 5000 },
    { ...running(start), turnId: "different" }, undefined,
    ...(["unknown", "completed", "interrupted", "waiting"] as const).map(phase => ({ ...running(start), phase }))]) {
    assert.equal(progressRows(a, { ...page, observation }, start, live).size, 0);
    assert.equal(progressRows(a, page, start, { ...live, observation }).size, 0);
  }
  const line = progress(start);
  for (const events of [[progress(start - 500)], [line, { ...line, id: "other", truncated: true }],
    [line, { ...line, id: "other", session: b.sessionKey! }], [line, { ...line, kind: "turn_end" as const, id: "end" }],
    [line, { ...line, kind: "reasoning" as const }], [{ ...line, id: "id\n" }], [{ ...line, text: " " }]])
    assert.equal(currentProgress(a, { ...page, events }, start), undefined);
});

test("a project source follows directory catch-up only as far as the read timestamp", async t => {
  const { a, b } = workspace(t);
  b.title = a.title;
  a.observation = running(start - 1000);
  const review = new ProjectConsultation({
    view: { agents: () => [b, a], devices: () => [], links: () => [], affairs: () => [], read: async () => {
      a.observation = running(start - 200);
      a.updatedAt = start - 200;
      return { sessionKey: a.sessionKey!, observation: running(start), events: [progress(start)], more: false };
    } },
    now: () => start + 1000, check: () => {}, versions: new Map([[a.key, 1], [b.key, 2]]),
    facts: { precedesDraft: () => false },
  });
  const result = JSON.parse(await review.review(a.key));
  assert.equal(result.sources[0].agent, a.key);
  assert.equal(result.sources[0].kind, "progress");
  assert.match(result.sources[0].line, /会话 2/);
  a.observation = running(start);
  const citations: BriefSource[] = [];
  review.finish(citations, true, [1]);
  assert.equal(citations[0]?.event, "progress-1");
  a.observation = running(start + 1);
  assert.throws(() => review.finish([], true, [1]), /有效来源/);
});

test("a foreground read can cite the advancing source without unlocking the identical neighbor", async t => {
  let step = 0;
  const f = workspace(t, async req => {
    if (!step++) return call("read_agent", { agent: "pc/runtime:sample" });
    f.a.observation = running(start);
    return call("finish_turn", { materials: listedMaterials(req).map(m => m.id) });
  });
  f.a.observation = running(start - 1000);
  f.b.title = f.a.title;
  f.grant();
  f.grant(f.b);
  f.pages.set(f.a.key, [progress(start)]);
  f.hooks.onRead = async page => {
    f.a.observation = running(start - 500);
    page.observation = running(start);
    page.canSend = true;
  };
  f.assistant.say("装配到哪了？", owner);
  await flush();
  const item = f.assistant.state().items.at(-1)!;
  assert.ok(item.text.includes(progress(start).text), item.text);
  assert.ok(item.sources?.some(s => s.event === "progress-1" && s.agent === f.a.key));
  assert.match(JSON.stringify(f.history[1]?.messages.at(-1)?.content), /canSend\\?":false/);
  assert.deepEqual(f.reads, [f.a.key]);
  assert.deepEqual(f.submissions, []);
});

for (const phase of ["commentary", "final_answer"] as const) {
  test("pasted labels and repeated text cannot cite an off-page " + phase, async t => {
    let step = 0;
    const f = workspace(t, async () => !step++ ?
      call("read_agent", { agent: "pc/runtime:sample", offset: 0, max_chars: 1000 }) : text("我先看了前一段。"));
    f.a.observation = { ...running(start), phase: phase === "commentary" ? "running" : "completed" };
    f.grant();
    const line = { ...progress(start), phase, partial: phase === "commentary" };
    const label = phase === "commentary" ? "公开进度" : "本轮答复";
    const literal = "[" + label + " " + line.ts + "] " + line.text;
    const user = { kind: "user_message" as const, turnId: line.turnId, id: "input", session: line.session,
      ts: start - 100, text: literal + "𠮷".repeat(1100) };
    f.pages.set(f.a.key, [user, line]);
    f.assistant.say("查一下原话。", owner);
    await flush();
    assert.ok(JSON.stringify(f.history[1]?.messages.at(-1)).includes(literal));
    assert.equal(listedMaterials(f.history[1]!).length, 1);
    assert.ok(!listedMaterials(f.history[1]!)[0]?.text.includes(line.text));
    const full = transcriptPage([user, line], true, {});
    const offset = Array.from(full.body).length - Array.from(literal).length;
    assert.ok(transcriptPage([user, line], true, { offset }).visible.has(line));
    assert.equal(transcriptPage([user, line], true, { offset: offset + 1 }).visible.size, 0);
    assert.equal(transcriptPage([user, line], true, { offset: 0, maxChars: offset + literal.length - 1 }).visible.size, 0);
  });
}

for (const drift of ["catch-up", "superseded", "replacement"] as const) {
  test("a notice rechecks the same running update after the directory moves · " + drift, async t => {
    let step = 0;
    const f = workspace(t, async () => !step++ ? call("start_supervision", {
      agent: "pc/runtime:sample", goal: "留意装配方向", acceptance: "装配验收表已核实", check_minutes: 10,
    }) : call("finish_turn", {}));
    f.a.observation = running(start);
    f.grant();
    f.assistant.say("帮我看着装配情况。", owner);
    await flush();
    const action = f.assistant.state().items.find(i => i.action?.kind === "supervise")!.action!;
    await f.assistant.decide(action.id, "confirm", owner.id);
    f.hooks.script = async req => req.messages.length === 1 ? call("read_agent", { agent: f.a.key }) :
      text(JSON.stringify({ verdict: "working", review: { assessment: "仍缺验收表。" } }));
    f.hooks.onRead = async page => {
      const ts = f.now - 100;
      page.observation = running(ts);
      page.events = [progress(ts)];
      f.a.observation = running(ts - 50);
      if (f.reads.length > 1) {
        f.a.observation = running(drift === "superseded" ? f.now : ts);
        if (drift === "replacement") page.events = [{ ...progress(ts), text: "同编号的另一条消息。" }];
      }
    };
    f.hooks.review = async req => {
      const subject = JSON.parse(String(req.messages[0]!.content)).publication.subjects[0];
      return call("audit_reply", { kind: "conversation", speech: "还没有验收表。", citations: [subject.progress.id] });
    };
    await f.advance(600_000);
    assert.equal(f.reads.length, 2);
    assert.equal(f.notices.length, drift === "catch-up" ? 1 : 0);
    if (drift === "catch-up") assert.equal(f.assistant.state().items.at(-1)?.sources?.[0]?.event, "progress-1");
    assert.deepEqual(f.submissions, []);
  });
}
