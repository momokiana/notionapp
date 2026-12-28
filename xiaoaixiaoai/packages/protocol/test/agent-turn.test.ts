import { test } from "node:test";
import assert from "node:assert/strict";
import { canReplyToAgent, latestAgentTurn, matchesSentMessage, type Agent, type AssistantAction, type ConvEvent } from "../src/index.ts";

const base = { session: "s", ts: 10 };
const asked: ConvEvent = { ...base, id: "q", kind: "user_message", text: "选哪个？" };
const said: ConvEvent = { ...base, id: "a", kind: "assistant_message", text: "第二个。" };

test("an earlier reply never answers the next request, even with synthetic messages", () => {
  const input: ConvEvent[] = [said, asked, { ...asked, id: "hidden", synthetic: true }];
  assert.equal(latestAgentTurn(input).asked, asked);
  assert.equal(latestAgentTurn(input).reply, undefined);
  assert.equal(latestAgentTurn([...input, said]).reply, said);
  assert.equal(latestAgentTurn([said]).reply, said);
  assert.equal(latestAgentTurn([asked, said, { ...said, id: "partial", partial: true }]).reply, undefined);
});

test("the last real request cuts off every earlier tool and answer", () => {
  for (let i = 0; i < 128; i++) {
    const noise: ConvEvent[] = Array.from({ length: i }, (_, j) =>
      j % 2 ? { ...base, id: String(j), kind: "reasoning", text: "private" } : { ...said, id: String(j) });
    const frozen = Object.freeze([...noise, asked]);
    const turn = latestAgentTurn(frozen);
    assert.deepEqual(turn.events, [asked]);
    assert.equal(turn.reply, undefined);
  }
});

test("an old or unrelated turn must not be presented as the reply to a send card", () => {
  const action: AssistantAction = { id: "send", kind: "send", text: asked.text, summary: "转达", state: "done", createdAt: 10 };
  assert.equal(matchesSentMessage(action, asked), false);
  action.delivery = { requestId: "demo", status: "accepted", turnId: "new" };
  assert.equal(matchesSentMessage(action, { ...asked, turnId: "old" }), false);
  assert.equal(matchesSentMessage(action, { ...asked, turnId: "new" }), true);
  assert.equal(matchesSentMessage(action, undefined), false);
  assert.equal(matchesSentMessage(action, { ...asked, ts: 9 }), false);
  assert.equal(matchesSentMessage(action, { ...asked, text: "另外一件事" }), false);
});

test("draft replies require an idle, writable, non-shell target with an empty queue", () => {
  const agent: Agent = { key: "d/hc:1", deviceId: "d", localId: "1", source: "hc", status: "done", harness: "codex", isShell: false, updatedAt: 1 };
  assert.equal(canReplyToAgent(agent), true);
  assert.equal(canReplyToAgent({ ...agent, status: "idle" }), true);
  for (const change of [{ isShell: true }, { canSend: false }, { queued: 1 }, { subagentsWorking: 1 },
    { status: "working" }, { status: "blocked" }, { status: "unknown" }] as const) {
    assert.equal(canReplyToAgent({ ...agent, ...change }), false);
  }
});
