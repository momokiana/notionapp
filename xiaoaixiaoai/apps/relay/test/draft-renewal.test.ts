import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { RpcResult } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import { ACTION_TTL_MS } from "../src/assistant/assistant-format.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";
import { commit, finish, fixture, response, grant, plan, draftResponse, start, time, tool, viewer } from "./commitment-fixture.ts";

type Fixture = ReturnType<typeof fixture>;
const message = "请保留纸本和电子版";
const work = { ref: "档案", message };
const renew = (target: string) => tool("renew_draft", { target });

async function expire(f: Fixture) {
  const before = f.draft()!;
  assert.equal(before.state, "pending");
  f.advance(ACTION_TTL_MS + 1);
  const { action } = await f.assistant.decide(before.id, "confirm", viewer.id);
  assert.equal(action?.state, "expired");
  assert.deepEqual(f.sends, []);
  return before;
}

for (const kind of ["message", "instruction", "edited", "paused"] as const) {
  test("renewal reads the current original, creates a new confirmation, and never replays the old tap · " + kind, async t => {
    const f = fixture(t);
    if (kind === "instruction") {
      const instruction = "给档案拟回复，要求保留两个版本";
      f.enqueue(plan({ work: { ref: work.ref, instruction } }), commit(), draftResponse(message), finish());
      await f.send(instruction);
    } else {
      await f.schedule(message, { work });
      if (kind === "edited") f.assistant.editDraft(f.draft()!.id, "请只保留纸本");
    }
    if (kind === "paused") await f.control("先按住", "pause");
    const before = kind === "paused" ? f.draft()! : await expire(f);
    if (kind === "paused") {
      f.advance(ACTION_TTL_MS + 1);
      const old = await f.assistant.decide(before.id, "confirm", viewer.id);
      assert.equal(old.action?.state, "expired");
      assert.deepEqual(f.sends, []);
    }
    const id = f.assistant.state().items.find(it => it.action?.id === before.id)!.id;
    f.enqueue(renew(before.id), finish());
    const reply = await f.send("再给我一份待确认的草稿。");
    assert.match(reply.text, /重新确认/);
    const next = f.draft()!;
    assert.equal(next.state, "pending");
    assert.ok(next.createdAt > before.createdAt);
    assert.notEqual(next.id, before.id);
    assert.notEqual(next.delivery?.requestId, before.delivery?.requestId);
    assert.equal(next.text, before.text);
    assert.equal(f.assistant.state().items.find(it => it.action?.id === next.id)?.id, id);
    assert.match(JSON.stringify(f.requests.at(-1)!.messages), /pending/);
    assert.equal(f.reads.length, 2);
    await assert.rejects(f.assistant.decide(before.id, "confirm", viewer.id));
    assert.equal(f.sends.length, 0);
    await f.assistant.decide(next.id, "confirm", viewer.id);
    assert.deepEqual(f.sends.map(s => [s.input, s.requestId]), [[before.text, next.delivery?.requestId]]);
  });
}

for (const change of ["body", "question", "reply", "duplicate", "session", "origin", "grant", "inflight",
  "deadline", "newer", "viewer", "offline", "busy"] as const) {
  test("an expired card stays expired on " + change + " change", async t => {
    const f = fixture(t);
    const report = change === "deadline" ? { at: time(10), when: "report" } : undefined;
    await f.schedule(message, { work: { ...work, report } });
    const before = await expire(f);
    let actor = viewer;
    switch (change) {
      case "body": f.draft()!.text = "被替换的正文"; break;
      case "question":
      case "reply": {
        const original = f.events[change === "question" ? 0 : 1]!;
        assert.ok(original.kind === "assistant_message" || original.kind === "user_message");
        original.text = "同一编号下的新原文";
        break;
      }
      case "duplicate": f.events.push({ ...f.events[1]! }); break;
      case "session": f.agent.sessionKey = "replacement"; break;
      case "origin": f.agent.cwd = "/other"; break;
      case "grant": f.revoke(); grant(f.assistant, f.agent); break;
      case "inflight": f.onRead(() => { f.revoke(); grant(f.assistant, f.agent); }); break;
      case "deadline": f.advance(3600000); break;
      case "newer":
        await f.schedule("换个说法", { work: { ref: work.ref, message: "换个说法" } });
        await f.assistant.decide(f.draft()!.id, "cancel", viewer.id);
        break;
      case "viewer": actor = f.store.createDevice({ name: "second", kind: "viewer" }).device; break;
      case "offline": f.agents.length = 0; break;
      case "busy": f.agent.status = "working"; break;
    }
    f.enqueue(renew(before.id), finish());
    const result = await f.send("再给我确认一下", actor);
    const cards = f.assistant.state().items.flatMap(it => it.action ?? []);
    assert.equal(cards.find(a => a.id === before.id)?.state, "expired", result.text);
    assert.ok(!cards.some(a => a.state === "pending"));
    assert.deepEqual(f.sends, []);
    if (["question", "reply", "duplicate", "inflight"].includes(change)) assert.equal(f.reads.length, 2);
  });
}

for (const useReference of [false, true]) {
  test("a reopened relay can recall its suggestion without reviving approval · quoted " + useReference, async t => {
    const dir = mkdtempSync(join(tmpdir(), "relay-renewal-"));
    const path = join(dir, "local.db");
    const f = fixture(t, []);
    const requests: LlmRequest[] = [];
    const steps: LlmResult[] = [];
    const calls: string[] = [];
    let now = start;
    const open = () => {
      const store = new Store(path);
      const assistant = new Assistant({
        store, now: () => now, reminderTickMs: 60000,
        llm: async req => { requests.push(req); return steps.shift()!; },
        host: {
          agents: () => [f.agent], devices: () => [], log() {}, toViewers() {},
          async call(_, method) {
            calls.push(method);
            assert.equal(method, "session.events");
            return { sessionKey: "session", more: false, events: structuredClone(f.events) } as RpcResult<typeof method>;
          },
        },
      });
      return { assistant, close() { assistant.close(); store.close(); } };
    };
    let relay = open();
    t.after(() => { relay.close(); rmSync(dir, { recursive: true, force: true }); });
    grant(relay.assistant, f.agent);
    const quote = "星麦港";
    steps.push(response("1. 雨燕谷\n2. " + quote));
    relay.assistant.say("起两个地名", viewer);
    await flush();
    const reference = { id: relay.assistant.state().items.at(-1)!.id, index: 2 };
    const instruction = "照你刚说的第二个给档案拟一稿";
    if (useReference) steps.push(plan({ work: { ref: work.ref, instruction, reference } }), commit(), draftResponse(quote), finish());
    else steps.push(plan({ work }), commit(), finish());
    relay.assistant.say(useReference ? instruction : message, viewer);
    await flush();
    const old = relay.assistant.state().items.find(it => it.action)!.action!;
    assert.equal(old.state, "pending");
    relay.close();
    now += 7 * 86400000;
    relay = open();
    const a = relay.assistant;
    assert.equal(a.state().items.find(it => it.action)?.action?.state, "expired");
    await a.decide(old.id, "confirm", viewer.id);
    assert.deepEqual(calls, ["session.events"]);
    const index = requests.length;
    steps.push(tool("recall_conversation", { id:reference.id, index:2 }), renew(old.id), finish());
    a.say("第二个地名是什么？", viewer);
    await flush();
    const projected = JSON.stringify(requests[index]!.messages);
    assert.ok(projected.includes(reference.id) && projected.includes("optionCount") && projected.includes("星麦港"));
    assert.equal(a.state().items.at(-1)?.text, "我当时说的是「星麦港」。");
    a.say("给我重新确认那份草稿", viewer);
    await flush();
    const next = a.state().items.find(it => it.action)!.action!;
    assert.equal(next.state, useReference ? "expired" : "pending");
    assert.equal(next.id === old.id, useReference);
    assert.equal(calls.length, useReference ? 1 : 2);
    assert.ok(calls.every(method => method === "session.events"));
    assert.equal(steps.length, 0);
  });
}
