import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import type { NoticeVerdict, RuntimeObservation } from "@xiaoaixiaoai/protocol";
import { call, message, start, workspace } from "./event-fixture.ts";

const turn = { source: "codexDesktop", turnId: "first", startedAt: start - 1000 } as const;
const running: RuntimeObservation = { ...turn, phase: "running", at: turn.startedAt };
const neutral = "请核对这一轮的具体结果。";
const sample = "已导出画面并核对尺寸，音轨还需要检查。";

function scenario(t: TestContext, verdict: NoticeVerdict, read = false) {
  const f = workspace(t, async req => read && req.messages.length === 1
    ? call("read_agent", { agent: "pc/runtime:sample" })
    : message("不应出现在任何一处的初判文案", verdict));
  f.grant();
  f.hooks.review = async () => call("audit_reply", { kind: "conversation", speech: neutral });
  f.pages.set(f.a.key, [{
    kind: "assistant_message", turnId: turn.turnId, text: sample, session: f.a.sessionKey!, id: "sample-report", ts: start - 50,
  }]);
  f.publish({ observation: running });
  return {
    ...f,
    async end(phase: "completed" | "interrupted") {
      f.publish({ status: "done", observation: { ...turn, phase, at: start } });
      await f.advance(100);
      assert.deepEqual([...f.submissions, ...f.other], []);
    },
  };
}

for (const [phase, verdict] of [["completed", "stopped"], ["interrupted", "ok"]] as const) {
  test(phase + " and an unsupported " + verdict + " cannot combine two judgements into a false headline", async t => {
    const f = scenario(t, verdict);
    await f.end(phase);
    assert.equal(f.notices.length, 1);
    const n = f.notices[0]!;
    assert.notEqual(n.verdict, verdict);
    assert.equal(n.observations?.[0]?.observation?.phase, phase);
    assert.equal(n.stage, phase === "completed" ? "本轮结束" : "本轮中断");
    assert.ok(n.title.endsWith(n.stage!));
    assert.doesNotMatch(JSON.stringify(n), /中途停下|已跑通|初判文案|已导出画面/);
    assert.equal(n.eventId, undefined);
    assert.equal(f.assistant.state().items.at(-1)?.sources, undefined);
  });
}

test("an interruption and a material result can both be true for the same turn", async t => {
  const f = scenario(t, "ok", true);
  await f.end("interrupted");
  const n = f.notices[0]!;
  assert.equal(n.stage, "本轮中断");
  assert.match(n.title, /本轮中断/);
  assert.ok(n.body.includes(sample));
  assert.doesNotMatch(JSON.stringify(n), /已跑通|初判文案/);
  assert.equal(n.eventId, "sample-report");
  assert.deepEqual(f.assistant.state().items.at(-1)?.sources?.map(s => [s.agent, s.event]),
    [[f.a.key, "sample-report"]]);
});

test("a stale read with the same id cannot authorize a quote or outcome", async t => {
  const f = scenario(t, "ok", true);
  f.hooks.onRead = async page => {
    const row = page.events[0];
    if (f.reads.length === 2 && row?.kind === "assistant_message") row.text = "同一编号下已更改的内容。";
  };
  await f.end("completed");
  assert.equal(f.reads.length, 2);
  assert.deepEqual(f.notices, []);
});

test("the reviewer selects a verified result while the original interruption stays visible", async t => {
  const f = scenario(t, "ok", true);
  const assessment = "音轨还要检查，画面和尺寸已经核对了。";
  f.hooks.review = async req => {
    const { publication } = JSON.parse(String(req.messages[0]!.content));
    const { id } = publication.subjects[0].reply;
    return call("audit_reply", { kind: "conversation", speech: assessment, citations: [id] });
  };
  await f.end("interrupted");
  const n = f.notices[0]!;
  const input = String(f.audits[0]?.messages[0]?.content);
  const { publication } = JSON.parse(input);
  assert.deepEqual([n.title, n.stage], [publication.title, publication.stage]);
  assert.equal(n.stage, "本轮中断");
  assert.equal(n.body, assessment);
  assert.ok(n.details?.includes(sample));
  assert.equal(n.eventId, "sample-report");
  assert.notEqual(n.verdict, "ok");
  assert.doesNotMatch(input, /初判文案|已跑通/);
});

for (const invalid of ["wrong turn", "unknown citation", "unsupported", "revoked", "stale timestamp"] as const) {
  test("an unauthorised business claim stays out of all notice surfaces · " + invalid, async t => {
    const f = scenario(t, "ok", true);
    if (invalid === "wrong turn") f.pages.get(f.a.key)![0]!.turnId = "before";
    if (invalid === "stale timestamp") f.pages.get(f.a.key)![0]!.ts = turn.startedAt - 1;
    f.hooks.review = async () => {
      if (invalid === "revoked") f.revoke();
      if (invalid === "unsupported") return call("audit_reply", { kind: "unsupported" });
      return call("audit_reply", { kind: "conversation", speech: "不要发布的判断",
        citations: [invalid === "unknown citation" ? "not-in-review" : "r1"] });
    };
    await f.end("completed");
    assert.deepEqual(f.notices, []);
    assert.deepEqual(f.assistant.noticesSince(0), []);
    assert.ok(!f.assistant.state().items.some(i => i.notice));
    assert.equal(f.assistant.lastReason(f.a.key), undefined);
  });
}

test("a status-only selection cannot publish invented speech or attach a nearby message", async t => {
  const f = scenario(t, "stopped", true);
  f.hooks.review = async () => call("audit_reply", {
    kind: "conversation", citations: [], speech: "已停机", details: "全部核验成功",
  });
  await f.end("completed");
  const n = f.notices[0]!;
  assert.equal(n.stage, "本轮结束");
  assert.doesNotMatch(JSON.stringify(n), /停机|全部核验成功|已导出画面|已跑通/);
  assert.equal(n.eventId, undefined);
  assert.equal(f.assistant.state().items.at(-1)?.sources, undefined);
});

test("a joint wake cites only the original chosen by Astra, with no shared outcome", async t => {
  const f = workspace(t, async req => {
    if (req.messages.length === 1) return call("read_agent", { agent: "pc/runtime:sample" });
    if (req.messages.length === 3) return call("read_agent", { agent: "pc/runtime:other" });
    return message("两个会话都已完成。", "ok");
  });
  for (const a of f.agents) {
    f.grant(a);
    a.observation = running;
    f.pages.set(a.key, [{
      kind: "assistant_message", turnId: turn.turnId, session: a.sessionKey!, ts: start - 10,
      id: "same-event-id", text: a === f.a ? "未选中的记录" : sample,
    }]);
  }
  f.hooks.review = async req => {
    const { subjects } = JSON.parse(String(req.messages[0]!.content)).publication;
    const ref = subjects.find((s: { agent: string }) => s.agent === f.b.key).reply.id;
    return call("audit_reply", { kind: "conversation", speech: "另一份的音轨还待检查。", citations: [ref] });
  };
  f.publish();
  f.b.observation = { ...turn, phase: "interrupted", at: start };
  f.b.status = "done";
  f.publish({ observation: { ...turn, phase: "completed", at: start }, status: "done" });
  await f.advance(100);
  const n = f.notices[0]!;
  assert.equal(n.stage, "会话动态");
  assert.equal(n.agent, undefined);
  assert.equal(n.eventId, undefined);
  assert.equal(n.verdict, undefined);
  assert.ok(n.details?.includes(sample));
  assert.doesNotMatch(JSON.stringify(n), /两个会话都已完成|未选中的记录/);
  assert.deepEqual(f.assistant.state().items.at(-1)?.sources?.map(s => [s.agent, s.session, s.event]),
    [[f.b.key, f.b.sessionKey, "same-event-id"]]);
});

test("chat and playback cannot revive an earlier report after withdrawal or a new grant", async t => {
  const f = scenario(t, "ok", true);
  await f.end("completed");
  const items = () => f.assistant.state("admin").items;
  const item = items().find(i => i.notice)!;
  assert.ok(item);
  assert.ok(f.assistant.playbackText(item.id));
  f.revoke();
  assert.ok(!items().some(i => i.id === item.id));
  assert.equal(f.assistant.playbackText(item.id), undefined);
  f.grant();
  assert.ok(!items().some(i => i.id === item.id));
  assert.equal(f.assistant.playbackText(item.id), undefined);
  assert.equal(f.assistant.speakItem(item.id, item.text), null);
});
