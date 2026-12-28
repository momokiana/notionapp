import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import type { Agent, Delivery, OriginalRequest, RpcResult } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";
import { commit, finish, grant, plan, draftResponse, isDraftWriter, viewer } from "./commitment-fixture.ts";

const now = Date.parse("2026-01-05T09:00:00+08:00");
const body = "请继续核对。";
function fixture(t: TestContext, initial: Delivery["status"]) {
  const db = new Store(":memory:");
  const agent: Agent = {
    key: "d/runtime:test",
    deviceId: "d",
    source: "runtime",
    harness: "codex",
    localId: "test",
    sessionKey: "one",
    title: "重构",
    cwd: "/fixture",
    isShell: false,
    status: "done",
    canSend: true,
    originalWindow: true,
    updatedAt: now,
  };
  let status = initial;
  let head = "a".repeat(64);
  let writable = true;
  const sends: OriginalRequest[] = [];
  const assistant = new Assistant({
    store: db,
    now: () => now,
    reminderTickMs: 60000,
    promptEpoch: 1,
    llm: async ({ tools, messages }) => isDraftWriter({ tools }) ? draftResponse(body) :
      messages.length > 3 ? finish() : messages.length > 1 ? commit() : plan({ work: { ref: "重构", message: body } }),
    host: {
      devices: () => [],
      agents: () => [{ ...agent }],
      log() {},
      toViewers() {},
      async call(_, method, params) {
        if (method === "session.events")
          return {
            sessionKey: agent.sessionKey,
            more: false,
            canSend: writable,
            events: [
              {
                id: head,
                session: agent.sessionKey!,
                text: "请告知下一步。",
                kind: "assistant_message",
                turnId: "old",
                ts: now - 10000,
              },
            ],
          } as RpcResult<typeof method>;
        const p = params as OriginalRequest;
        if (method === "runtimeSessions.submit") sends.push(p);
        else assert.equal(method, "runtimeSessions.receipt");
        return { requestId: p.requestId, status, turnId: status === "accepted" ? "new" : undefined } as RpcResult<
          typeof method
        >;
      },
    },
  });
  t.after(() => {
    assistant.close();
    db.close();
  });
  grant(assistant, agent);
  const compose = () => assistant.compose(agent.key, agent.sessionKey!, head, body, viewer);
  const pending = () => assistant.state().items.flatMap((it) => (it.action?.state === "pending" ? [it.action.id] : []));
  const confirm = (id: string) => assistant.decide(id, "confirm", "admin");
  return {
    assistant,
    compose,
    pending,
    confirm,
    sends,
    accept() {
      status = "accepted";
    },
    nextMessage() {
      head = "b".repeat(64);
    },
    nextSession() {
      agent.sessionKey = "two";
      grant(assistant, agent);
    },
    readOnly() {
      writable = false;
    },
  };
}

for (const status of ["queued", "unknown", "accepted"] as const) {
  test("cancelling the follow and clearing chat do not revoke a prior " + status + " submission", async (t) => {
    const f = fixture(t, status);
    const original = await f.compose();
    assert.equal((await f.confirm(original.action!.id)).action?.delivery?.status, status);
    const follow = f.assistant.state().affairs?.[0];
    assert.ok(follow);
    await f.assistant.manage({ op: "cancel", id: follow.id });
    f.assistant.clear();
    const next = await f.compose();
    assert.equal(next.action?.state, "pending");
    await f.confirm(next.action!.id);
    assert.equal(f.sends.length, 1);
    assert.deepEqual(
      f.assistant.state().affairs?.map((f) => f.state),
      ["cancelled"],
    );
  });

  test("clearing chat preserves the same-content dispatch fence in the " + status + " follow-up", async (t) => {
    const f = fixture(t, status);
    const original = await f.compose();
    assert.equal((await f.confirm(original.action!.id)).action?.delivery?.status, status);
    f.assistant.clear();
    assert.equal(f.assistant.state().items.length, 0);
    assert.equal(f.assistant.state().affairs?.length, 1);
    // An ordinary question uses "after", while the initial reply uses
    // "replyToEventId". Both refer to the same conversation head.
    f.assistant.say("原样转发给重构：" + body, viewer);
    await setImmediate();
    const [newDraft] = f.pending();
    assert.ok(newDraft);
    assert.notEqual(newDraft, original.action!.id);
    await f.confirm(newDraft);
    assert.deepEqual(
      f.sends.map((p) => p.input),
      [body],
    );
    assert.equal(f.assistant.state().affairs?.length, 1);
  });

  test("two drafts for the same original cannot dispatch twice after " + status, async (t) => {
    const f = fixture(t, status);
    await Promise.allSettled([f.compose(), f.compose()]);
    const [first, ...remaining] = f.pending();
    assert.ok(first);
    const sent = await f.confirm(first);
    assert.equal(sent.action?.delivery?.status, status);
    // A phone can still show an older card or try drafting again before
    // the remote window catches up. These checks span different action IDs.
    await Promise.allSettled(remaining.map((id) => f.confirm(id)));
    await Promise.allSettled([f.compose()]);
    await Promise.allSettled(f.pending().map((id) => f.confirm(id)));
    assert.deepEqual(
      f.sends.map((p) => p.input),
      [body],
    );
  });
}

for (const change of ["rejection", "message", "session"] as const) {
  test("a new reply is allowed after a definitive " + change + " change", async (t) => {
    const f = fixture(t, change === "rejection" ? "rejected" : "accepted");
    const first = await f.compose();
    const result = await f.confirm(first.action!.id);
    assert.equal(result.action?.state, change === "rejection" ? "failed" : "done");
    if (change === "rejection") f.accept();
    if (change === "message") f.nextMessage();
    if (change === "session") f.nextSession();
    const next = await f.compose();
    assert.equal((await f.confirm(next.action!.id)).action?.state, "done");
    assert.equal(f.sends.length, 2);
    assert.notEqual(f.sends[0]?.requestId, f.sends[1]?.requestId);
    if (change === "message") assert.notEqual(f.sends[0]?.after, f.sends[1]?.after);
    if (change === "session") assert.notEqual(f.sends[0]?.session, f.sends[1]?.session);
  });
}

test("a newly read-only page takes precedence over an earlier writable agent snapshot when confirming an ordinary draft", async (t) => {
  const f = fixture(t, "accepted");
  f.assistant.setModelRuntime(async ({ messages }) => {
    const finish = messages.some((message) => message.role === "assistant");
    return {
      model: "controlled",
      stopReason: "tool_use",
      content: [
        {
          type: "tool_use",
          id: finish ? "finish" : "question",
          name: messages.length > 3 ? "finish_turn" : finish ? "commit_plan" : "plan_commitments",
          input: finish ? {} : { work: { ref: "重构", message: "存档的问题修好了吗？" } },
        },
      ],
    };
  });
  f.assistant.say("帮我问问重构那边，存档的问题修好了吗？", viewer);
  await setImmediate();
  const [draft] = f.pending();
  assert.ok(draft);
  f.readOnly();
  const result = await f.confirm(draft);
  assert.equal(f.sends.length, 0);
  assert.ok(["failed", "expired"].includes(result.action!.state));
});
