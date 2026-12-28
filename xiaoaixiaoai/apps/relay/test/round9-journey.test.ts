import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { assistantPlaybackText, assistantReplyParts } from "@xiaoaixiaoai/protocol";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { commit, draftResponse, isDraftWriter, plan, tool } from "./commitment-fixture.ts";
import { message, owner, text, workspace } from "./event-fixture.ts";

function observation(request: LlmRequest) {
  const blocks = request.messages.at(-1)!.content;
  assert.ok(Array.isArray(blocks));
  const result = blocks.at(-1);
  assert.ok(result?.type === "tool_result" && !result.is_error);
  return JSON.parse(result.content);
}

// Only the model decisions, clock and computer are simulated. The next turn
// uses the actual conversation, card, receipt and event ids from this run.
test("discuss, choose, revise with a reminder, confirm once and follow up on the same original turn", async t => {
  const script: LlmResult[] = [];
  const f = workspace(t, async () => {
    const next = script.shift();
    if (!next) throw new Error("unexpected model call");
    return next;
  });
  f.a.title = "校样";
  f.a.status = "idle";
  const grant = f.grant();
  const session = f.a.sessionKey!;
  const page = f.pages.get(f.a.key)!;
  const card = () => f.assistant.state().items.findLast(i => i.action?.kind === "send")?.action;
  const follow = () => f.assistant.state().affairs?.find(a => a.kind === "follow");
  const ask = async (question: string, ...steps: LlmResult[]) => {
    const before = f.history.length;
    script.push(...steps);
    f.assistant.say(question, owner);
    await flush();
    const answer = f.assistant.state().items.at(-1)!;
    assert.equal(answer.role, "assistant");
    assert.equal(f.history.length - before, steps.length, answer.text);
    assert.equal(script.length, 0, answer.text);
    for (const [i, step] of steps.entries()) {
      const available = f.history[before + i]!.tools;
      for (const call of step.content) if (call.type === "tool_use")
        assert.ok(available.some(t => t.name === call.name), "tool missing from this step: " + call.name);
    }
    return answer;
  };

  const second = "保留彩色插图，先印两张校样";
  const choices = "1. 全部转成黑白\n2. " + second;
  const discussion = await ask("给我两个试印方案，先讨论，什么都别做。", text(choices));
  assert.equal(discussion.text, choices);
  assert.equal(discussion.replyOrigin, "conversation");
  assert.equal(card(), undefined);
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.deepEqual(f.reads, []);
  assert.equal(f.submissions.length, 0);

  f.restart();
  const instruction = "照你刚才的第二种继续，给校样拟一稿等我确认";
  const first = "请保留彩色插图，先印两张校样。";
  const reference = { id: discussion.id, index: 2 };
  const loadPlan = () => tool("load_tools", { names: ["plan_commitments"] });
  await ask(instruction, loadPlan(), plan({ work: { ref: f.a.key, instruction, reference } }),
    commit(), draftResponse(first), text("你看看这样写合适吗？"));
  const history = JSON.stringify(f.history[1]!.messages);
  assert.ok(history.includes(discussion.id) && history.includes(second));
  const writer = f.history.find(isDraftWriter)!;
  const input = JSON.parse(String(writer.messages[0]!.content));
  assert.equal(input.suggestion, second);
  assert.equal(input.suggestionIndex, 2);
  assert.doesNotMatch(JSON.stringify(input), /全部转成黑白/);
  const original = card()!;
  assert.equal(original.state, "pending");
  assert.equal(original.text, first);
  assert.equal(observation(f.history.at(-1)!).records.deliveries[0].target, original.id);
  assert.equal(f.submissions.length, 0);

  const body = "请保留彩色插图，改印一张校样。";
  const condition = "印完回信再告诉我";
  const reminder = { op: "reminder", text: "取围巾", at: "2026-04-01T19:00" };
  const comfort = "今天辛苦了。我陪你坐一会儿，慢慢歇口气。";
  const mixed = await ask("改成「" + body + "」" + condition + "，晚上七点提醒我取围巾。我好累，陪陪我吧。",
    loadPlan(), plan({ revision: { target: original.id, message: body, report: { when: "completion", condition } },
      life: [reminder] }), commit(), text(comfort));
  const applied = observation(f.history.at(-1)!);
  assert.equal(applied.status, "applied");
  const current = card()!;
  assert.equal(current.id, applied.records.deliveries[0].target);
  assert.notEqual(current.id, original.id);
  assert.notEqual(current.delivery?.requestId, original.delivery?.requestId);
  assert.equal(current.grantVersion, grant.version);
  assert.equal(current.state, "pending");
  assert.equal(current.text, body);
  assert.equal(current.onCompletion, true);
  assert.equal(follow(), undefined);
  const parts = assistantReplyParts(mixed)!;
  assert.match(parts.records, /取围巾/);
  assert.match(parts.records, /19:00/);
  assert.ok(parts.records.includes(condition));
  assert.ok(!parts.records.includes(comfort));
  assert.ok(!parts.separate);
  assert.equal(parts.passage, "我想说，" + comfort);
  assert.ok(mixed.text.includes(comfort));
  assert.equal(assistantPlaybackText(mixed), mixed.text);
  assert.deepEqual(f.assistant.state().affairs?.map(a => [a.kind, a.text, a.dueAt]),
    [["reminder", reminder.text, Date.parse("2026-04-01T19:00:00+08:00")]]);
  await assert.rejects(f.assistant.decide(original.id, "confirm", owner.id));
  assert.equal(f.submissions.length, 0);

  const accepted = await f.assistant.decide(current.id, "confirm", owner.id);
  await f.assistant.decide(current.id, "confirm", owner.id);
  assert.equal(accepted.action?.state, "done");
  const delivery = accepted.action!.delivery!;
  assert.equal(delivery.status, "accepted");
  assert.equal(delivery.originalId, undefined);
  assert.equal(delivery.replyId, undefined);
  assert.deepEqual(f.submissions, [{ agent: f.a.key, session, after: "sample-reply",
    requestId: current.delivery!.requestId, input: body }]);
  assert.equal(follow()?.actionId, current.id);
  assert.equal(follow()?.turnId, delivery.turnId);

  const turn = { session, turnId: delivery.turnId!, ts: f.now };
  page.push({ ...turn, kind: "user_message", id: "original", text: f.submissions[0]!.input });
  const read = tool("read_execution", { target: current.id, subject: f.a.title });
  const checked = await ask("帮我核对校样的原会话，收到原文了吗？", read, text("有新进展我再告诉你。"));
  const verified = assistantReplyParts(checked)!.records;
  assert.ok(verified.includes(body));
  assert.match(verified, /原会话已接收，电脑窗口显示未核实/);
  assert.match(verified, /原文已回读.*没有核实到完整的同轮回信/);
  assert.deepEqual(checked.sources?.map(s => [s.agent, s.session, s.event]), [[f.a.key, session, "original"]]);
  assert.equal(card()?.delivery?.originalId, "original");
  assert.equal(card()?.delivery?.replyId, undefined);
  assert.equal(f.notices.length, 0);

  f.restart();
  const reply = "彩色插图已保留，一张校样已印好。";
  page.push({ ...turn, kind: "assistant_message", id: "printed", text: reply });
  const beforeWake = f.history.length;
  script.push(message("不可当作原话的模型摘要", "ok"));
  f.publish({ updatedAt: f.now + 1 });
  await f.advance(2000);
  assert.equal(script.length, 0);
  const wake = JSON.stringify(f.history.at(-1)!.messages);
  assert.ok(wake.includes(condition) && wake.includes(body) && wake.includes(reply));
  assert.doesNotMatch(wake, /取围巾|我好累/);
  assert.equal(follow()?.state, "done");
  assert.equal(card()?.delivery?.replyId, "printed");
  assert.deepEqual(f.notices.map(n => n.eventId), ["printed"]);
  const notice = f.assistant.state().items.find(i => i.notice?.eventId === "printed")!;
  assert.ok(notice.notice!.body.includes(reply));
  assert.doesNotMatch(notice.notice!.body, /模型摘要/);
  assert.deepEqual(notice.sources?.map(s => s.event), ["original", "printed"]);
  f.publish();
  await f.advance(3000);
  assert.equal(f.history.length - beforeWake, 1);
  assert.equal(f.audits.length, 0);
  assert.equal(f.notices.length, 1);
  assert.equal(f.submissions.length, 1);

  // Permission to notify is not permission to send a second message.
  const next = "请把这张校样留到明天。";
  script.push(draftResponse(next));
  const handoff = await f.assistant.prepareReply({
    itemId: notice.id, replyId: notice.notice!.eventId!, instruction: "替我拟个回复，让她留到明天。",
  }, owner);
  assert.equal(handoff.action?.replyToEventId, "printed");
  assert.equal(handoff.action?.state, "pending");
  assert.equal(handoff.action?.text, next);
  assert.equal(f.submissions.length, 1);
  assert.ok(f.reads.every(agent => agent === f.a.key));
  assert.deepEqual(f.other, []);
});
