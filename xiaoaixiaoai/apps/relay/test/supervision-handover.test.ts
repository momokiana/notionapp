import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { workspace, call, owner, text } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const minute = 60000;
const summary = "值守到点了，样本只查过一组。";
async function fixture(t: TestContext) {
  let n = 0;
  const f = workspace(t, async () => n++ ? call("finish_turn", {}) :
    call("start_supervision", { agent: "pc/runtime:sample", goal: "核对两组样本", acceptance: "两组齐全", report_when: "等我睡醒再说", hours: 1, check_minutes: 20 }));
  await f.bind();
  f.grant();
  f.assistant.say("帮我看着复测。", owner);
  await flush();
  const action = f.assistant.state().items.find(i => i.action?.kind === "supervise")!.action!;
  assert.match(action.summary, /预计 2 次定时巡查/);
  await f.assistant.decide(action.id, "confirm", owner.id);
  const id = action.supervisionDraft!.id;
  const archived = () => f.assistant.state().supervisionHistory!.find(s => s.id === id)!;
  f.hooks.script = async () => n++ % 2 === 0 ? call("read_agent", { agent: f.a.key }) :
    text(JSON.stringify({ verdict: "skip", review: { assessment: "第二组缺结果" } }));
  await f.advance(20 * minute);
  await f.assistant.manage({ op: "quiet", until: f.now + 42 * minute });
  await f.advance(40 * minute);
  assert.equal(archived().handover?.state, "pending");
  assert.equal(f.notices.length, 0);
  return { f, archived, id };
}

for (const disposition of ["decide", "silent", "notify"]) test("handover with a restart and quiet time · " + disposition, async t => {
  const { f, id, archived } = await fixture(t);
  let count = 0;
  f.hooks.script = async req => {
    count++;
    assert.deepEqual(req.tools.map(t => t.name), ["hand_over"]);
    const event = JSON.parse(String(req.messages[0]!.content));
    assert.equal(event.reads, 1);
    assert.equal(event.reviews, 1);
    assert.equal(event.missed, 1);
    assert.equal(event.latestReview.assessment, "第二组缺结果");
    assert.equal(event.endReason, "expired");
    assert.equal(event.handoff.reportWhen, "等我睡醒再说");
    return call("hand_over", { disposition, summary, next: "要安排补测吗？" });
  };
  f.restart();
  await f.advance(minute);
  assert.equal(count, 0);
  await f.advance(2 * minute);
  assert.equal(archived().handover?.state, disposition);
  f.restart();
  await f.advance(6 * minute);
  assert.equal(count, 1);
  assert.equal(f.notices.length, disposition === "silent" ? 0 : 1);
  if (disposition !== "silent") {
    assert.equal(f.notices[0]!.supervisionId, id);
    assert.equal(f.notices[0]!.body, summary);
    assert.equal(f.notices[0]!.verdict, disposition === "decide" ? "decide" : "review");
  }
  assert.deepEqual(f.reads, [f.a.key]);
  assert.deepEqual(f.submissions, []);
});

test("a deferred handover cannot use an unregistered host or outlive a regrant", async t => {
  const { f, archived } = await fixture(t);
  let n = 0, release!: () => void;
  const gate = new Promise<void>(resolve => release = resolve);
  f.hooks.script = async () => {
    if (++n === 1) return call("hand_over", { disposition: "later", delayMinutes: 20, summary });
    await gate;
    return call("hand_over", { disposition: "notify", summary });
  };
  await f.advance(3 * minute);
  assert.equal(archived().handover?.state, "pending");
  assert.equal(n, 1);
  f.restart();
  await f.advance(19 * minute);
  assert.equal(n, 1);
  f.agents.shift();
  await f.advance(2 * minute);
  assert.equal(n, 1);
  f.agents.unshift(f.a);
  await f.advance(minute);
  assert.equal(n, 2);
  f.grant();
  release();
  await flush();
  assert.deepEqual(f.notices, []);
  assert.equal(archived(), undefined);
});

test("ill-formed decisions can never invent a summary or restart an expired watch", async t => {
  const { f, archived } = await fixture(t);
  f.hooks.script = async () => call("hand_over", { disposition: "notify", summary, fake: true });
  for (const ms of [3, 6, 11]) await f.advance(ms * minute);
  assert.equal(archived().handover?.state, "unavailable");
  assert.deepEqual(f.notices, []);
  assert.deepEqual(f.assistant.state().supervisions, []);
});
for (const issued of [false, true]) for (const decision of ["resolved", "open"])
test("owner evidence revises a " + (issued ? "published" : "deferred") + " handover across restart · " + decision, async t => {
  const { f, archived, id } = await fixture(t);
  f.hooks.script = async () => call("hand_over", issued
    ? { disposition: "decide", summary, next: "需要重做第二组吗？" }
    : { disposition: "later", delayMinutes: 20, summary });
  await f.advance(3 * minute);
  const original = f.assistant.state().items.find(i => i.notice?.handover);
  assert.equal(!!original, issued);
  if (original) {
    f.store.putAssistantItem("separate", f.now, { ...original, id: "separate",
      notice: { ...original.notice, id: "other", handover: undefined, body: "另一组样本要重新编号吗？" } });
    f.restart();
  }
  assert.equal(f.assistant.noticesSince(0).length, Number(issued));
  await f.advance(minute);
  const latest = decision === "resolved" ? "补齐第二组，已通过。" : "第二组未通过，是否重做？";
  f.pages.get(f.a.key)!.push({ kind: "assistant_message", id: "update", session: f.a.sessionKey!,
    ts: f.now, turnId: "morning", text: latest });
  const selected: string[] = [];
  let rounds = 0;
  f.hooks.script = async req => {
    if (++rounds === 1) return call("list_supervisions", { id });
    selected.push(...listedMaterials(req).map(row => row.id));
    if (rounds === 2) return call("read_agent", { agent: f.a.key });
    return call("finish_turn", { text: "查过了。" + latest, materials: selected });
  };
  f.assistant.say("早，怎么样了？还有一件无关私事。", owner);
  await flush();
  const answer = f.assistant.state().items.at(-1)!;
  assert.equal(answer.supervisionId, id);
  assert.ok(answer.sources?.some(source => source.event === "update" && source.line?.includes(latest)));
  f.restart();
  if (issued && decision === "open") {
    f.hooks.script = async () => call("hand_over", { disposition: "silent", decision: "resolved", basedOn: "unrelated", summary });
    await f.advance(minute);
    assert.equal(archived().handover?.state, "decide");
    const requests = f.history.length;
    f.restart();
    await f.advance(minute);
    assert.equal(f.history.length, requests, "retry backoff must survive restart");
    assert.equal(archived().handover?.state, "decide");
  }
  let handover;
  f.hooks.script = async req => {
    handover = String(req.messages[0]?.content);
    return call("hand_over", { disposition: "silent", decision, basedOn: "update", summary: latest,
      ...(issued && { replaces: [] }),
      ...(decision === "open" && { next: "重做第二组吗？" }) });
  };
  await f.advance(20 * minute);
  const updated = archived().handover;
  assert.equal(updated?.state, "silent");
  assert.equal(updated.decision, decision);
  assert.equal(updated.followUp?.event, "update");
  assert.doesNotMatch(handover!, /无关私事/);
  const event = JSON.parse(handover!);
  assert.equal(event.alreadyAnswered, true);
  assert.equal(event.followUp.event, "update");
  assert.equal(event.previousDecision?.next, original?.notice?.details);
  assert.deepEqual(event.choices.map((choice: { id: string }) => choice.id), issued ? ["separate"] : []);
  assert.deepEqual(updated.replaces, original ? [original.id] : undefined);
  assert.ok(event.timeZone && event.localTime);
  f.restart();
  const before = f.history.length;
  await f.advance(minute);
  assert.equal(f.history.length, before, "the same source may not trigger another decision");
  assert.equal(f.notices.length, Number(issued));
  assert.equal(f.assistant.noticesSince(0).length, 0);
  const historyItem = f.assistant.state().items.find(i => i.notice?.handover);
  assert.equal(historyItem?.id, original?.id);
  assert.equal(historyItem?.notice?.body, original?.notice?.body);
  assert.equal(historyItem?.notice?.details, original?.notice?.details);
  let lookup = false;
  f.hooks.script = async req => {
    if (!lookup) { lookup = true; return call("list_supervisions", { id }); }
    return call("finish_turn", { materials: listedMaterials(req).map(row => row.id) });
  };
  f.assistant.say("最后交班说了什么？", owner);
  await flush();
  const recap = f.assistant.state().items.at(-1)!;
  assert.match(recap.text, /交班总结/);
  assert.ok(recap.text.includes(latest));
  assert.ok(recap.sources?.some(s => s.event === "update"));
  const seen = f.history.length;
  await f.advance(minute);
  assert.equal(f.history.length, seen, "reading the updated report cannot renew its own evidence");
  if (issued) {
    f.grant();
    assert.equal(archived(), undefined);
    assert.equal(f.assistant.state().items.some(i => i.notice?.handover), false);
  }
  assert.deepEqual(f.reads, [f.a.key, f.a.key]);
});
