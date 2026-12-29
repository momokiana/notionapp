import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { latestAgentTurn, reconcileDelivery, type Agent, type ConvEvent } from "@xiaoaixiaoai/protocol";
import { CodexDesktopRuntime, desktopTranscript } from "../src/codex-desktop.ts";
import { DesktopLog } from "../src/codex-desktop-log.ts";
import { desktopOwnerHash } from "../src/codex-desktop-directory.ts";
import { Host } from "../src/host.ts";
import { RuntimeSessions } from "../src/runtime-sessions.ts";

const epoch = Date.UTC(2026, 0, 1, 21);
const turnId = "review";
const instruction = "核对样本和补充材料";
const line = (at: number, type: string, payload: object) =>
  JSON.stringify({ type, timestamp: new Date(epoch + at).toISOString(), payload });
const event = (at: number, type: string, data: object = {}) =>
  line(at, "event_msg", { type, turn_id: turnId, ...data });
const progress = (at: number, text: string, extra: object = {}) =>
  line(at, "response_item", { type: "message", role: "assistant", phase: "commentary",
    content: [{ type: "output_text", text }], ...extra });
const begin = [event(0, "task_started"), event(1, "user_message", { message: instruction })];

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "desktop-progress-"));
  mkdirSync(join(home, "sessions"));
  const id = randomUUID(), file = join(home, "sessions", "rollout-" + id + ".jsonl");
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, name TEXT,title TEXT,cwd TEXT,rollout_path TEXT," +
    "thread_source TEXT,archived INTEGER,creator_account_id TEXT,creator_user_id TEXT,agent_path TEXT,updated_at INTEGER)");
  db.prepare("INSERT INTO threads VALUES(?,'抽样复核','',?,?,'user',0,'owner','user',NULL,0)").run(id, home, file);
  const desktop = new CodexDesktopRuntime(home, [], async () => assert.fail("unexpected dispatch"),
    { access: "control", ownerHash: desktopOwnerHash("owner", "user")! });
  const view = new RuntimeSessions("viewer", { codex: desktop }, join(home, "ledger"),
    { publishAgents: true, allowAssistant: true });
  const host = new Host({ runtimeOnly: true, runtimeSessions: view,
    config: { server: "https://xiaoaixiaoai.example.com", token: "fixture", deviceId: "device", name: "test" } });
  const frames: Agent[] = [], streamed: ConvEvent[] = [];
  // Exercise the real catalog, stream, RPC and sanitization paths without a network or desktop connection.
  host["publish"] = () => host["publishNow"]();
  host["send"] = frame => {
    if (frame.type === "agents" && frame.agents.length) frames.push(frame.agents[0]!);
    if (frame.type === "stream_event") streamed.push((frame.event as { event: ConvEvent }).event);
  };
  t.after(() => { host.stop(); db.close(); rmSync(home, { recursive: true, force: true }); });
  return { id, file, host, view, frames, streamed,
    append: (...lines: string[]) => appendFileSync(file, lines.join("\n") + "\n"),
    read: (limit = 60, before?: string) =>
      host["handlers"]["session.events"]({ agent: host.agents[0]!.key, limit, before }, "relay"),
  };
}

test("an overnight read, stream and fresh index agree on public progress without implying a reply", async t => {
  const { host, id, file, view, frames, streamed, append, read } = fixture(t);
  append(...begin);
  await host.refreshRuntimeAgents();
  const initial = frames[0]!;
  assert.equal(initial.observation?.at, epoch);
  const updates = Array.from({ length: 140 }, (_, i) => progress((i + 1) * 120_000, "已核对第 " + (i + 1) + " 组"));
  const last = "抽样通过，仍缺签字";
  const elapsed = 6 * 3_600_000;
  append(...updates, progress(elapsed, last));
  await host.refreshRuntimeAgents();
  const live = frames[1]!;
  assert.equal(live.status, "working");
  assert.equal(live.statusSince, epoch);
  assert.equal(live.updatedAt, epoch + elapsed);
  assert.equal(live.turn, initial.turn);
  assert.equal(live.canSend, false);
  assert.deepEqual(live.observation, { source: "codexDesktop", phase: "running", turnId,
    startedAt: epoch, at: epoch + elapsed });
  assert.doesNotMatch(JSON.stringify(frames), /签字|样本/);
  const page = await read();
  assert.deepEqual(page.observation, live.observation);
  assert.equal(page.canSend, false);
  assert.equal(page.events.length, 60);
  assert.equal(latestAgentTurn(page.events).asked?.text, instruction);
  assert.equal(latestAgentTurn(page.events).reply, undefined);
  const update = page.events.at(-1)!;
  assert.equal(update.kind, "assistant_message");
  assert.equal(update.phase, "commentary");
  assert.equal(update.text, last);
  assert.equal(update.ts, epoch + elapsed);
  assert.equal(update.partial, true);
  const receipt = { status: "accepted" as const, turnId, requestId: randomUUID() };
  assert.equal(reconcileDelivery(receipt, page.sessionKey!, instruction, page.events).replyId, undefined);
  const noLegacyFlag = [page.events[0]!, { ...update, partial: undefined }];
  assert.equal(latestAgentTurn(noLegacyFlag).reply, undefined);
  assert.equal(reconcileDelivery(receipt, page.sessionKey!, instruction, noLegacyFlag).replyId, undefined);
  await host["handleStreamSubscribe"]({ type: "stream_subscribe", from: "relay", id: "live",
    stream: "session", params: { agent: live.key } });
  await setImmediate();
  host["stopStream"]("live");
  assert.deepEqual(streamed, page.events);
  const cold = new DesktopLog().read(id, file);
  assert.equal(cold.messages.at(-1)?.id, update.id);
  assert.equal(cold.locate(update.id), undefined);
  const status = new DesktopLog(true).read(id, file);
  assert.deepEqual(status.messages, []);
  assert.deepEqual(status.records, []);
  assert.equal(status.observation.at, epoch);
  append(line(elapsed + 1, "response_item", { type: "reasoning", text: "private" }));
  await host.refreshRuntimeAgents();
  assert.equal(frames.length, 2);
  assert.deepEqual(await read(), page);
  const request = { agent: live.key, session: page.sessionKey!, after: update.id, input: "继续", requestId: randomUUID() };
  assert.equal((await view.original(request, "relay", false)).status, "rejected");
  append(progress(elapsed + 2, last, { phase: "final_answer" }),
    event(elapsed + 3, "task_complete", { last_agent_message: last }));
  await host.refreshRuntimeAgents();
  const ended = await read(4);
  assert.equal(ended.canSend, true);
  assert.equal(ended.observation?.phase, "completed");
  const reply = latestAgentTurn(ended.events).reply!;
  assert.equal(reply.phase, "final_answer");
  assert.notEqual(reply.id, update.id);
  assert.equal(reconcileDelivery(receipt, page.sessionKey!, instruction, ended.events).replyId, reply.id);
  assert.equal((await view.original({ ...request, requestId: randomUUID() }, "relay", false)).status, "rejected");
});

test("old progress remains locatable after a restart and an append, while an invalid cursor cannot read another log", async t => {
  const f = fixture(t);
  const changes = Array.from({ length: 244 }, (_, i) => progress(i + 2, "抽样 " + i));
  f.append(...begin, ...changes.slice(0, 3));
  await f.host.refreshRuntimeAgents();
  const early = (await f.read()).events.at(-1)!;
  f.append(...changes.slice(3), event(300, "task_complete", { last_agent_message: "本轮结束" }));
  await f.host.refreshRuntimeAgents();
  const newest = await f.read(100);
  assert.equal(newest.canSend, true);
  assert.equal(newest.more, true);
  assert.ok(newest.nextBefore);
  assert.ok(!newest.events.some(e => e.id === early.id));
  assert.equal(newest.events.length, 100);
  const cold = new DesktopLog().read(f.id, f.file);
  const restored = cold.readPage(100, newest.nextBefore);
  assert.ok(restored.nextBefore);
  f.append(event(301, "task_started", { turn_id: "unrelated" }));
  const middle = await f.read(100, newest.nextBefore);
  assert.ok(middle.nextBefore);
  assert.equal(middle.canSend, false);
  assert.deepEqual(middle.events.map(e => e.id), restored.messages.map(m => m.id));
  const first = await f.read(100, middle.nextBefore);
  assert.equal(first.more, false);
  assert.equal(first.nextBefore, null);
  assert.deepEqual(first.events.find(e => e.id === early.id), early);
  const merged = new Map([...first.events, ...middle.events, ...newest.events].map(e => [e.id, e]));
  assert.deepEqual(Array.from(merged.values(), e => e.ts), [epoch + 1, ...changes.map((_, i) => epoch + 2 + i), epoch + 300]);
  assert.deepEqual(Array.from(merged.values(), e => e.pos), Array.from({ length: merged.size }, (_, i) => String(i + 1)));
  const other = fixture(t);
  other.append(...begin, ...changes);
  await other.host.refreshRuntimeAgents();
  await assert.rejects(other.read(100, newest.nextBefore), { code: "not_found" });
  await assert.rejects(f.read(100, newest.nextBefore + "x"), { code: "not_found" });
  f.append(event(302, "thread_rolled_back"));
  await assert.rejects(f.read(100, newest.nextBefore), { code: "not_found" });
});

test("only scoped public commentary advances time, with no duplicate copies or forged final answer", () => {
  const trace = [...begin, progress(2, "甲"),
    event(3, "agent_message", { phase: "commentary", message: "甲" }),
    event(4, "item_completed", { thread_id: "sample", item: { type: "AgentMessage", phase: "commentary",
      content: [{ type: "Text", text: "甲" }] } }),
    progress(5, "甲"), progress(6, "乙"), progress(4, "late")];
  for (const extra of [{ phase: null }, { phase: "analysis" }, { role: "developer" },
    { status: "in_progress" }, { turn_id: "other" }, { thread_id: "other" }, { channel: "analysis" },
    { recipient: "tool" }, { type: "reasoning" }, { content: [{ type: "input_text", text: "private" }] }])
    trace.push(progress(7, "private", extra));
  trace.push(event(8, "item_completed", { thread_id: "sample", item: {
    type: "FunctionCallOutput", phase: "commentary", output: "private" } }));
  const live = desktopTranscript("sample", trace);
  assert.equal(live.observation.at, epoch + 6);
  assert.deepEqual(live.messages.map(m => m.text), [instruction, "甲", "甲", "乙"]);
  assert.notEqual(live.messages[1]?.id, live.messages[2]?.id);
  for (const type of ["turn_aborted", "task_complete"]) {
    const end = desktopTranscript("sample", [...trace, event(9, type), progress(10, "late")]);
    assert.deepEqual(end.messages, live.messages);
    assert.equal(end.ready, false);
  }
});

test("a multi-block public row is read from the original bytes and carries no source metadata", async t => {
  const { file, id, append } = fixture(t);
  append(...begin, progress(2, "本轮进度", { metadata: "private".repeat(200_000) }));
  const log = new DesktopLog();
  await log.prepare(id, file);
  const live = log.read(id, file);
  assert.equal(live.messages.at(-1)?.text, "本轮进度");
  assert.doesNotMatch(JSON.stringify(live.messages), /private|progressRef|digest|offset/);
  append(progress(3, "测试".repeat(36_000)));
  const clipped = log.read(id, file).messages.at(-1)!;
  assert.equal(clipped.phase, "commentary");
  assert.equal(clipped.truncated, true);
  assert.equal(clipped.text.length, 64_000);
});
