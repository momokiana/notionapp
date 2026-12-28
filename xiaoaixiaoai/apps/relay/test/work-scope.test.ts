import assert from "node:assert/strict";
import test from "node:test";
import type { Agent } from "@xiaoaixiaoai/protocol";
import type { LlmRequest } from "../src/assistant/llm.ts";
import type { WorkSession } from "../src/assistant/work-context.ts";
import { fixture, commit, finish, grant, plan, time, tool, viewer } from "./commitment-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const personal = "取回缝纫机";
const message = "把校对单装进纸袋";
const withdrawn = "另存一份封面小样";
const life = [{ op: "reminder", text: personal, at: time(16) }];
function fourOClock(req: LlmRequest) {
  const groups: WorkSession["visible"] = JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
  const matches = groups.flatMap(g => g.parts).filter(p => p.text === personal && p.purpose === "life");
  assert.equal(matches.length, 1);
  return [{ ...life[0]!, source: matches[0]!.source, basis: [{ authored: "下午四点" }] }];
}
const privatePart = { purpose: "life", text: personal };
const note = (agent: Agent, text: string) => ({ purpose: "message", text, recipients: [agent.key] });

function neighbor(f: Fixture) {
  const other = { ...f.agent, key: "demo/runtime:next", localId: "next", sessionKey: "other", title: "印刷" };
  f.agents.push(other);
  return other;
}

function revoke(f: Fixture, agent: Agent) {
  const previous = f.assistant.permissions.list().find(g => g.target.agent === agent.key)!.version;
  f.assistant.permissions.change(viewer.id, {
    op: "revoke", confirmed: true, agent: agent.key, session: agent.sessionKey!, previous,
  });
}

async function ask(f: Fixture, parts: { text: string }[], focus?: string) {
  f.enqueue(tool("ask_owner", { need: "details", focus, parts }));
  await f.send("待办和传话分别是" + parts.map(p => p.text).join("，"));
  assert.equal(f.assistant.state().items[0]!.clarification?.state, "open");
}

function disconnect(f: Fixture) {
  const old = f.agents.splice(0);
  f.assistant.onHostOffline(f.agent.deviceId);
  f.agents.push(...old);
  f.assistant.onAgents(f.agent.deviceId, f.agents);
}

for (const change of ["add", "revoke", "renew"]) {
  test("a private reminder survives an unrelated read grant change · " + change, async t => {
    const f = fixture(t, change === "add" ? [] : ["read"]);
    await ask(f, [privatePart]);
    if (change === "revoke") revoke(f, f.agent);
    else grant(f.assistant, f.agent, ["read"]);
    assert.equal(f.assistant.state().items[0]!.clarification?.state, "open");
    f.enqueue(req => plan({ life: fourOClock(req) }), commit(), finish());
    await f.send("下午四点");
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.text), [personal]);
    assert.deepEqual([f.reads, f.sends], [[], []]);
  });

  test("a pending message ignores a neighboring session's grant change · " + change, async t => {
    const f = fixture(t);
    const other = neighbor(f);
    if (change !== "add") grant(f.assistant, other, ["read"]);
    await ask(f, [note(f.agent, message)]);
    if (change === "revoke") revoke(f, other);
    else grant(f.assistant, other, ["read"]);
    f.enqueue(plan({ work: { ref: f.agent.key, message } }), commit(), finish());
    await f.assistant.speakTurn("给档案", { call: { deviceId: viewer.id }, signal: AbortSignal.timeout(3000) });
    assert.equal(f.draft()?.text, message);
    assert.deepEqual([f.reads, f.sends], [[f.agent.key], []]);
  });
}

for (const loss of ["revoke and regrant", "renew", "session swap", "bind and unbind"]) {
  test("only the affected fragment and its context retire permanently · " + loss, async t => {
    const f = fixture(t);
    const other = neighbor(f);
    grant(f.assistant, other);
    const question = "「" + withdrawn + "」，你想怎么安排？";
    await ask(f, [privatePart, note(f.agent, message), note(other, withdrawn)], withdrawn);
    if (loss === "session swap") {
      f.agents[1] = { ...other, sessionKey: "replacement" };
      f.assistant.onAgents(other.deviceId, f.agents);
      f.agents[1] = other;
      f.assistant.onAgents(other.deviceId, f.agents);
    } else if (loss === "bind and unbind") {
      const target = { agent: other.key, session: other.sessionKey };
      await f.assistant.manage({ op: "bind", ...target, project: "画册", role: "排版", goal: "核对" });
      const previous = f.assistant.state().projects!.find(p => p.agent === other.key)!.updatedAt;
      await f.assistant.manage({ op: "unbind", ...target, previous });
      assert.ok(!f.assistant.permissions.snapshot("read").has(other.key));
      grant(f.assistant, other);
    } else {
      if (loss === "revoke and regrant") revoke(f, other);
      grant(f.assistant, other);
    }
    assert.ok(f.assistant.permissions.snapshot("read").has(other.key));
    const index = f.requests.length;
    await f.schedule("还有什么？", { work: { ref: other.key, message: withdrawn } });
    const input = JSON.stringify(f.requests[index]);
    assert.ok(!input.includes(withdrawn) && !input.includes(question));
    assert.ok(input.includes(personal) && input.includes(message));
    assert.deepEqual(f.reads, []);
    f.enqueue(req => plan({ life: fourOClock(req), work: { ref: f.agent.key, message } }), commit(), finish());
    await f.send("下午四点，另一条给档案");
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.text), [personal]);
    assert.equal(f.draft()?.text, message);
    assert.deepEqual([f.reads, f.sends], [[f.agent.key], []]);
  });
}

test("a host replacement retires all its sessions without erasing the personal fragment", async t => {
  const f = fixture(t);
  const other = neighbor(f);
  grant(f.assistant, other);
  await ask(f, [note(f.agent, message), privatePart, note(other, withdrawn)]);
  disconnect(f);
  const index = f.requests.length;
  f.enqueue(req => plan({ life: fourOClock(req) }), commit(), finish());
  await f.send("下午四点");
  const input = JSON.stringify(f.requests[index]);
  assert.ok(!input.includes(message) && !input.includes(withdrawn));
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.text), [personal]);
  assert.deepEqual([f.reads, f.sends], [[], []]);
});

test("a clarification without any identified fragments stays bound to the full directory", async t => {
  const f = fixture(t);
  const question = "「上次的样张」，是哪天？";
  const original = "帮我接着核对上次的样张";
  f.enqueue(tool("ask_owner", { need:"date", focus:"上次的样张", parts: [] }));
  await f.send(original);
  assert.equal(f.assistant.state().items[0]!.clarification?.state, "open");
  grant(f.assistant, neighbor(f));
  assert.equal(f.assistant.state().items[0]!.clarification?.state, "expired");
  const index = f.requests.length;
  f.enqueue(finish());
  await f.send("上个月");
  const input = JSON.stringify(f.requests[index]);
  assert.ok(!input.includes(original) && !input.includes(question));
  assert.deepEqual([f.reads, f.sends], [[], []]);
});

test("revocation strips a project quotation from the question while keeping the owner's private words", async t => {
  const f = fixture(t);
  const reply = f.events[1]!;
  assert.equal(reply.kind, "assistant_message");
  reply.text = "封套里有三份签样。";
  f.enqueue(tool("read_agent", { agent: f.agent.key }),
    tool("ask_owner", { need: "time", focus: reply.text, parts: [privatePart] }),
    tool("ask_owner", { need: "time", focus: personal, parts: [privatePart] }));
  const result = await f.send("查查档案那边，顺便提醒我" + personal);
  assert.ok(!result.text.includes(reply.text) && result.text.includes(personal));
  assert.ok(JSON.stringify(f.requests[1]!.messages).includes(reply.text));
  assert.equal(f.assistant.state().items[0]!.clarification?.state, "open");
  revoke(f, f.agent);
  const index = f.requests.length;
  f.enqueue(req => plan({ life: fourOClock(req) }), commit(), finish());
  await f.send("下午四点");
  const input = JSON.stringify(f.requests[index]);
  assert.ok(input.includes(personal) && !input.includes(reply.text) && !input.includes("查查档案那边"));
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.text), [personal]);
  assert.deepEqual([f.reads, f.sends], [[f.agent.key], []]);
});

test("a replacement during execution still fences the full turn, then a fresh answer can resume private work", async t => {
  const f = fixture(t);
  await ask(f, [privatePart]);
  let staged = false;
  f.enqueue(req => plan({ life: fourOClock(req) }), req => {
    staged = JSON.stringify(req.messages.at(-1)).includes("暂存");
    disconnect(f);
    return commit();
  });
  await f.send("下午四点");
  assert.ok(staged);
  assert.deepEqual(f.assistant.state().affairs, []);
  f.enqueue(req => plan({ life: fourOClock(req) }), commit(), finish());
  await f.send("还是下午四点");
  assert.deepEqual(f.assistant.state().affairs!.map(a => a.text), [personal]);
});

for (const initial of [false, true]) {
  test("returning to the original privacy setting cannot restore a staged plan · " + initial, async t => {
    const f = fixture(t);
    f.assistant.setProfile({ autoMemory: initial }, viewer.id);
    f.enqueue(plan({ life }), () => {
      f.assistant.setProfile({ autoMemory: !initial }, viewer.id);
      f.assistant.setProfile({ autoMemory: initial }, viewer.id);
      return commit();
    });
    await f.send("下午四点提醒我" + personal);
    assert.deepEqual(f.assistant.state().affairs, []);
    await f.schedule("下午四点提醒我" + personal, { life });
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.text), [personal]);
  });
}

for (const boundary of ["clear", "privacy", "external memory edit", "other phone"]) {
  test("a private fragment still respects " + boundary, async t => {
    const f = fixture(t);
    await ask(f, [privatePart]);
    const { id, version } = f.assistant.state(viewer.id).works![0]!;
    if (boundary === "clear") f.assistant.clear();
    if (boundary === "privacy") {
      f.assistant.setProfile({ autoMemory: false }, viewer.id);
      f.assistant.setProfile({ autoMemory: true }, viewer.id);
    }
    if (boundary === "external memory edit") f.assistant.notifyMemoriesChanged();
    const actor = boundary === "other phone" ? f.store.createDevice({ kind: "viewer", name: "second" }).device : viewer;
    const index = f.requests.length;
    const retained = boundary === "privacy" || boundary === "external memory edit";
    // Try the actual former owner's version even when it is no longer visible.
    f.enqueue(req => plan({ life: retained ? fourOClock(req) :
      [{ ...life[0]!, source: { id, version }, basis: [{ authored: "下午四点" }] }] }), commit(), finish());
    await f.send("下午四点", actor);
    assert.equal(JSON.stringify(f.requests[index]).includes(personal), retained);
    assert.deepEqual(f.assistant.state().affairs!.map(a => a.text), retained ? [personal] : []);
    if (boundary === "other phone") {
      f.enqueue(req => plan({ life: fourOClock(req) }), commit(), finish());
      await f.send("下午四点");
      assert.deepEqual(f.assistant.state().affairs!.map(a => a.text), [personal]);
    }
  });
}
