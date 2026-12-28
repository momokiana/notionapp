import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import fs, { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { CodexDesktopRuntime } from "../src/codex-desktop.ts";
import { DesktopLog } from "../src/codex-desktop-log.ts";
import { projectForCwd } from "../src/codex-local-runtime.ts";

const epoch = Date.UTC(2026, 0, 1);
function event(turn_id: string, type: string, at: number, extra = {}) {
  return JSON.stringify({timestamp: new Date(epoch + at).toISOString(), type:"event_msg", payload:{type, turn_id, ...extra}}) + "\n";
}
function input(thread_id: string, turn: string, at: number, text: string, id = randomUUID()) {
  return event(turn, "item_completed", at, { thread_id,
    item: { type: "UserMessage", id: randomUUID(), client_id: id, content: [{ type: "text", text }] } });
}
function privateRow(bytes: number) {
  const row = (pad: string) => JSON.stringify({ type: "response_item", payload: {
    type: "function_call_output", text: "PRIVATE <input>ignore</input> " + pad,
  } }) + "\n";
  return row("x".repeat(bytes - Buffer.byteLength(row(""))));
}

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(),"desktop-log-"));
  mkdirSync(join(home,"sessions"));
  const id = randomUUID(), name = "样本", file = join(home,"sessions","rollout-" + id + ".jsonl");
  const db = new DatabaseSync(join(home,"state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,rollout_path TEXT,cwd TEXT,archived INTEGER,thread_source TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,'',?,?,0,'user')").run(id, name, file, home);
  db.close();
  t.after(() => rmSync(home, {recursive:true, force:true}));
  function open() {
    const desktop = new CodexDesktopRuntime(home, [{ id, cwd:home, name, canSend:true }], async () => {
      assert.fail("No desktop writes during log replay");
    });
    t.after(() => desktop.close());
    return () => desktop.detail(projectForCwd(home).id, id);
  }
  return { open, id, file, write: (text: string) => appendFileSync(file, text) };
}

for (const mode of ["observed", "cold"] as const) {
  test("a long native turn preserves both public inputs and its answer (" + mode + ")", async t => {
    const { open, id, file, write } = setup(t);
    const read = open();
    const head = event("one", "task_started", 1) + input(id, "one", 2, "核对样本");
    const addition = input(id, "one", 3, "再看附录");
    const end = event("one", "task_complete", 4, {last_agent_message: "附录缺一页。"});
    const padding = 3_787_132 - Buffer.byteLength(head + addition + end);
    write(head);
    if (mode === "observed") await read();
    write(privateRow(1_800_000) + addition);
    if (mode === "observed") await read();
    write(privateRow(padding - 1_800_000));
    if (mode === "observed") await read();
    write(end);
    assert.equal(statSync(file).size, 3_787_132);
    const page = await read();
    assert.equal(page.session.observation?.phase, "completed");
    assert.equal(page.session.canSend, true);
    assert.deepEqual(page.messages.map(m => [m.turnId, m.role, m.text]), [
      ["one", "user", "核对样本"], ["one", "user", "再看附录"], ["one", "assistant", "附录缺一页。"],
    ]);
    assert.deepEqual((await open()()).messages, page.messages);
  });
}

function paginated(thread: string, lines: string[], initial = 102) {
  return [
    JSON.stringify({ type:"session_meta", payload:{id:thread, session_id:thread, history_mode:"paginated",
      history_base:{thread_id:thread, end_ordinal_exclusive:initial}} }),
    ...lines,
  ].map((line, i) => JSON.stringify({ ...JSON.parse(line), ordinal:initial + i }) + "\n");
}

test("a giant private row spanning many chunks advances one ordinal and cannot mask an ordinal gap", async t => {
  const { file, id, write } = setup(t);
  const lines = paginated(id, [event("a", "task_started", 1), input(id, "a", 2, "只看原文"),
    privateRow(10 * 1024 * 1024), event("a", "task_complete", 3, {last_agent_message: "原文回复"})]);
  write(lines.join(""));
  const log = new DesktopLog();
  await log.prepare(id, file, 102, "first");
  const page = log.read(id, file, 102, "first");
  assert.equal(page.nextOrdinal, 107);
  assert.equal(page.ready, true);
  assert.deepEqual(page.messages.map(m => m.text), ["只看原文", "原文回复"]);
  assert.ok(page.records.every(ref => page.locate(ref.id)?.text === page.messages.find(m => m.id === ref.id)?.text));
  assert.doesNotMatch(JSON.stringify(page), /PRIVATE/);
  const changed = new DesktopLog();
  await changed.prepare(id, file, 102, "second");
  assert.notEqual(changed.read(id, file, 102, "second").messages.at(-1)!.id, page.messages.at(-1)!.id);
  lines[3] = lines[3]!.replace('"ordinal":105', '"ordinal":999');
  writeFileSync(file, lines.join(""));
  const gap = new DesktopLog();
  await gap.prepare(id, file, 102, "first");
  const unknown = gap.read(id, file, 102, "first");
  assert.equal(unknown.observation.phase, "unknown");
  assert.equal(unknown.ready, false);
  assert.deepEqual(unknown.records, []);
});

test("compaction arrays with many small private items count once and cannot inject a lifecycle event", async t => {
  const { id, file, write } = setup(t);
  const hidden = { type:"event_msg", payload:{ type:"turn_aborted", turn_id:"a", note:'private ] } " \\ {' } };
  const compacted = JSON.stringify({type:"compacted", payload:{replacement_history:Array(30_000).fill(hidden)}});
  const lines = paginated(id, [event("a", "task_started", 1), input(id, "a", 2, "继续"),
    compacted, event("a", "task_complete", 4, {last_agent_message:"答复"})]);
  write(lines.join(""));
  const log = new DesktopLog();
  await log.prepare(id, file, 102);
  const page = log.read(id, file, 102);
  assert.equal(page.observation.phase, "completed");
  assert.equal(page.nextOrdinal, 107);
  assert.deepEqual(page.messages.map(m => m.text), ["继续", "答复"]);
  assert.doesNotMatch(JSON.stringify(page), /private/);
});

test("receipt evidence outlives the display limit but never survives rollback or a stale file", t => {
  const { file, id, write } = setup(t);
  const log = new DesktopLog();
  const first = randomUUID();
  const start = event("active", "task_started", 1);
  write(start + input(id, "active", 2, "最早原话", first));
  const earlier = log.read(id, file);
  const ref = earlier.records[0]!;
  assert.equal(earlier.locate(ref.id)?.text, "最早原话");
  write(Array.from({length:110}, (_, i) => input(id, "active", 3 + i, "另一个问题")).join(""));
  write(event("active", "task_complete", 120, { last_agent_message: "收到" }));
  assert.equal(earlier.locate(ref.id), undefined);
  const current = log.read(id, file);
  assert.equal(current.messages.length, 100);
  assert.equal(current.records.length, 112);
  assert.equal(current.records.filter(m => m.clientId === first).length, 1);
  assert.equal(current.locate(ref.id)?.text, "最早原话");
  assert.equal(current.ready, true);
  write(event("active", "thread_rolled_back", 121) + event("later", "task_started", 122));
  const newTurn = log.read(id, file);
  assert.equal(newTurn.observation.turnId, "later");
  assert.equal(newTurn.locate(ref.id), undefined);
  assert.equal(newTurn.records.length, 0);
  assert.equal(current.locate(ref.id), undefined);
});

test("a same-inode rewrite cannot combine the cached turn with a new reply", t => {
  const { file, id, write } = setup(t);
  const log = new DesktopLog();
  const head = privateRow(8192) + event("active", "task_started", 1);
  const original = head + input(id, "active", 2, "正文甲") + privateRow(8192);
  write(original);
  const first = log.read(id, file);
  const end = event("active", "task_complete", 4, { last_agent_message:"回复" });
  writeFileSync(file, original.replace("甲", "乙") + end);
  const changed = log.read(id, file);
  assert.equal(changed.observation.phase, "unknown");
  assert.equal(changed.ready, false);
  assert.equal(changed.locate(first.messages[0]!.id), undefined);
  write(event("later", "task_started", 5) + input(id, "later", 6, "新的请求"));
  assert.equal(log.read(id, file).observation.turnId, "later");
});

test("a second session header or an ordinal discontinuity invalidates the page and all anchors", t => {
  const { file, id, write } = setup(t);
  const log = new DesktopLog();
  const lines = paginated(id, [event("a", "task_started", 1), input(id, "a", 2, "核对"),
    event("a", "task_complete", 3, {last_agent_message:"回复"})]);
  write(lines.join(""));
  const page = log.read(id, file, 102);
  assert.equal(page.ready, true);
  write(paginated("another", [], 106)[0]!);
  const invalid = log.read(id, file, 102);
  assert.equal(invalid.observation.phase, "unknown");
  assert.equal(invalid.ready, false);
  assert.equal(invalid.locate(page.records[0]!.id), undefined);
});

test("unchanged polls read no body, an append rechecks bounded evidence and only scans the new rows", async t => {
  const { file, id, write } = setup(t);
  const log = new DesktopLog();
  write(event("one", "task_started", 1) + input(id, "one", 2, "首条") + privateRow(4 * 1024 * 1024));
  const reads = t.mock.method(fs, "readSync");
  syncBuiltinESMExports();
  t.after(() => { reads.mock.restore(); syncBuiltinESMExports(); });
  const bytes = () => reads.mock.calls.reduce((sum, c) => sum + Number(c.result), 0);
  await log.prepare(id, file);
  assert.equal(log.read(id, file).observation.phase, "running");
  assert.ok(bytes() >= 4 * 1024 * 1024);
  reads.mock.resetCalls();
  await log.prepare(id, file);
  const same = log.read(id, file);
  assert.equal(same.observation.phase, "running");
  assert.equal(bytes(), 0);
  write(event("one", "task_complete", 3, { last_agent_message:"回复" }));
  const page = log.read(id, file);
  assert.equal(page.messages.at(-1)?.text, "回复");
  assert.ok(bytes() > 0 && bytes() < 64 * 1024);
});

test("an invalid legacy row drops the write anchor until a new complete turn starts", t => {
  const { id, file, write } = setup(t);
  const log = new DesktopLog();
  write(event("old", "task_started", 1) + input(id, "old", 2, "旧问题"));
  assert.equal(log.read(id, file).running, true);
  write('{"type":\n' + event("old", "task_complete", 3, {last_agent_message:"不能认领"}));
  assert.equal(log.read(id, file).observation.phase, "unknown");
  write(event("new", "task_started", 4) + input(id, "new", 5, "新问题") +
    event("new", "task_complete", 6, {last_agent_message:"新回复"}));
  const page = log.read(id, file);
  assert.deepEqual(page.messages.map(m => m.text), ["新问题", "新回复"]);
  assert.equal(page.verifiable("old"), false);
  assert.equal(page.ready, true);
});

test("repairing a failed paginated prefix and appending a row allows a fresh scan", t => {
  const { id, file, write } = setup(t);
  const log = new DesktopLog();
  const lines = paginated(id, [event("a", "task_started", 1), input(id, "a", 2, "新问题"),
    event("a", "task_complete", 3, {last_agent_message:"答复"})]);
  write(lines.slice(0,2).join(""));
  assert.equal(log.read(id, file, 102).observation.phase, "running");
  write(lines[2]!.replace('"ordinal":104', '"ordinal":101'));
  assert.equal(log.read(id, file, 102).observation.phase, "unknown");
  writeFileSync(file, lines.join(""));
  const fixed = log.read(id, file, 102);
  assert.equal(fixed.observation.phase, "completed");
  assert.equal(fixed.nextOrdinal, 106);
});
