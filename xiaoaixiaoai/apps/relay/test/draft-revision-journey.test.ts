import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { ACTION_TTL_MS } from "../src/assistant/assistant-format.ts";
import { commit, finish, fixture, grant, plan, draftResponse, isDraftWriter, time, tool, viewer } from "./commitment-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const message = "请给旁白加伴奏。";
const instruction = "换成第二种，改好稿等我确认";
const changed = "请只录一版人声。";
const choices = "第一种加伴奏，第二种只录人声。";

function gate() {
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  return { blocked, release };
}

function readResult(req: LlmRequest) {
  const result = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(result) && result[0]?.type === "tool_result" && !result[0].is_error);
  return JSON.parse(result[0].content);
}

async function pause(f: Fixture) {
  const reply = f.events[1]!;
  assert.ok(reply.kind === "assistant_message");
  reply.text = choices;
  await f.schedule(message, { work: { ref: f.agent.key, message } });
  const original = f.draft()!;
  await f.control("等等，先别发。", "pause");
  const held = f.draft()!;
  assert.ok(held.held);
  return { held, original };
}

for (const resume of [false, true]) {
  test("a held rewrite exposes only its final approval · " + (resume ? "resume first" : "direct"), async t => {
    const f = fixture(t);
    const { held, original } = await pause(f);
    const writer = gate(), decision = gate();
    let target = held.id;
    let body: unknown, result: unknown;
    f.enqueue(tool("review_projects", { ref: f.agent.key }));
    if (resume) f.enqueue(tool("pause_draft", { target, op: "resume" }));
    f.enqueue(req => {
      if (resume) target = readResult(req).records.deliveries[0].target;
      return plan({ revision: { target, instruction, apart: ["顺便四点提醒我"] },
        life: [{ op: "reminder", text: "还样本", at: time(16) }] });
    }, commit(), async req => {
      body = JSON.parse(String(req.messages[0]!.content));
      await writer.blocked;
      return draftResponse(changed);
    }, async req => {
      result = readResult(req);
      await decision.blocked;
      return finish();
    });
    f.assistant.say(instruction + "，顺便四点提醒我还样本。", viewer);
    await flush();
    assert.deepEqual(body, { draft: message, instruction, reply: choices });
    assert.equal(f.draft()?.state, "cancelled");
    assert.equal(f.draft()?.held, true);
    if (resume) await assert.rejects(f.assistant.decide(target, "confirm", viewer.id), /正在核对/);
    else assert.equal((await f.assistant.decide(target, "confirm", viewer.id)).action?.state, "cancelled");
    writer.release();
    await flush();
    assert.match(JSON.stringify(result), /"status":"applied"/);
    assert.match(JSON.stringify(result), /只录一版人声/);
    const next = f.draft()!;
    assert.equal(next.text, changed);
    assert.equal(next.state, "pending");
    assert.notEqual(next.delivery?.requestId, original.delivery?.requestId);
    assert.equal(f.assistant.state().affairs?.[0]?.text, "还样本");
    await assert.rejects(f.assistant.decide(next.id, "confirm", viewer.id), /正在核对/);
    decision.release();
    await flush();
    assert.equal(f.pending(), 0);
    const answer = f.assistant.state().items.at(-1)!.text;
    assert.match(answer, /已更新正文/);
    assert.doesNotMatch(answer, /已恢复|记录又有变化/);
    for (const previous of new Set([original.id, held.id, target])) {
      await assert.rejects(f.assistant.decide(previous, "confirm", viewer.id));
      await assert.rejects(f.assistant.decide(previous, "cancel", viewer.id));
    }
    assert.equal(f.sends.length, 0);
    await f.assistant.decide(next.id, "confirm", viewer.id);
    await f.assistant.decide(next.id, "confirm", viewer.id);
    assert.deepEqual(f.sends.map(request => request.input), [changed]);
  });
}

for (const fault of ["writer", "cancel", "interrupt", "grant", "expiry", "original", "edit"] as const) {
  test("a superseded restoration cannot re-enable an obsolete body · " + fault, async t => {
    const f = fixture(t);
    const { held } = await pause(f);
    const writer = gate();
    let target = "";
    f.enqueue(tool("pause_draft", { target: held.id, op: "resume" }), req => {
      target = readResult(req).records.deliveries[0].target;
      return plan({ revision: { target, instruction } });
    }, commit(), async () => {
      await writer.blocked;
      if (fault === "writer") throw new Error("writer unavailable");
      return draftResponse(changed);
    }, finish());
    const question = f.assistant.say(instruction, viewer);
    await flush();
    assert.ok(target && target !== held.id);
    const reply = f.events[1]!;
    assert.ok(reply.kind === "assistant_message");
    switch (fault) {
      case "cancel": await f.assistant.decide(held.id, "cancel", viewer.id); break;
      case "interrupt": f.assistant.interrupt(viewer.id, question.id); break;
      case "grant": f.revoke(); grant(f.assistant, f.agent); break;
      case "expiry": f.advance(ACTION_TTL_MS + 1); break;
      case "original": reply.text = "相同编号的另一段回信"; break;
      case "edit": f.assistant.editDraft(target, "本人已改稿。"); break;
    }
    writer.release();
    await flush();
    const current = f.draft()!;
    assert.deepEqual(f.sends, []);
    assert.doesNotMatch(f.assistant.state().items.at(-1)!.text, /已恢复|已更新正文/);
    if (fault === "edit") {
      assert.equal(current.text, "本人已改稿。");
      assert.equal(current.state, "pending");
    } else {
      assert.equal(current.text, message);
      assert.notEqual(current.state, "pending");
      if (fault === "cancel") assert.equal(current.held, undefined);
      if (fault === "writer" || fault === "interrupt") assert.equal(current.held, true);
    }
    await Promise.allSettled([f.assistant.decide(target, "confirm", viewer.id)]);
    assert.deepEqual(f.sends, []);
  });
}

test("a changed original stops a held revision before exposing its material to a writer", async t => {
  const f = fixture(t);
  const { held } = await pause(f);
  const reply = f.events[1]!;
  assert.ok(reply.kind === "assistant_message");
  reply.text = "同一事件已被修改";
  f.enqueue(plan({ revision: { target: held.id, instruction } }), commit(), finish());
  const result = await f.send(instruction);
  assert.match(result.text, /原话已变化/);
  assert.equal(f.draft()?.held, true);
  assert.equal(f.requests.filter(isDraftWriter).length, 0);
  assert.deepEqual(f.sends, []);
});

test("a later manual edit retires the model's revision receipt", async t => {
  const f = fixture(t);
  const { held } = await pause(f);
  f.enqueue(plan({ revision: { target: held.id, message: changed } }), commit(), req => {
    const id = readResult(req).records.deliveries[0].target;
    f.assistant.editDraft(id, "本人已改稿。");
    return finish();
  });
  const result = await f.send(changed);
  assert.equal(f.draft()?.text, "本人已改稿。");
  assert.doesNotMatch(result.text, /已更新正文/);
  assert.deepEqual(f.sends, []);
});

test("new proposals are protected before Astra has received their outcome", async t => {
  const f = fixture(t);
  const decision = gate();
  f.enqueue(plan({ work: { ref: f.agent.key, message } }), commit(), async () => {
    await decision.blocked;
    return finish();
  });
  f.assistant.say(message, viewer);
  await flush();
  const draft = f.draft()!;
  await assert.rejects(f.assistant.decide(draft.id, "confirm", viewer.id), /正在核对/);
  decision.release();
  await flush();
  assert.equal(f.sends.length, 0);
  await f.assistant.decide(draft.id, "confirm", viewer.id);
  assert.deepEqual(f.sends.map(s => s.input), [message]);
});
