import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { CodexDesktopRuntime } from "../src/codex-desktop.ts";
import { desktopOwnerHash, type DesktopDiscovery, type DesktopThread } from "../src/codex-desktop-directory.ts";
import { projectForCwd } from "../src/codex-local-runtime.ts";
import { RuntimeSessions } from "../src/runtime-sessions.ts";

function setup(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "desktop-discovery-"));
  const root = join(home, "sessions");
  mkdirSync(root);
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY, name TEXT,title TEXT,cwd TEXT,rollout_path TEXT," +
    "thread_source TEXT,archived INTEGER,creator_account_id TEXT,creator_user_id TEXT,agent_path TEXT,updated_at INTEGER)");
  t.after(() => { db.close(); rmSync(home, { recursive: true, force: true }); });
  let clock = Date.UTC(2026, 0, 1);
  const add = (name: string, source = "user", account = "owner") => {
    const id = randomUUID(), cwd = join(home, id), file = join(root, "rollout-" + id + ".jsonl");
    db.prepare("INSERT INTO threads VALUES(?,?,'private prompt',?,?,?,0,?,'user',NULL,?)")
      .run(id, name, cwd, file, source, account, ++clock);
    const write = (type: string, data: object = {}) => appendFileSync(file, JSON.stringify({
      type: "event_msg", timestamp: new Date(++clock).toISOString(), payload: { type, ...data },
    }) + "\n");
    const start = (turn_id = "turn") => {
      write("task_started", { turn_id });
      write("user_message", { message: "check" });
    };
    const finish = (turn_id = "turn") => write("task_complete", { turn_id, last_agent_message: "done" });
    return { id, cwd, file, project: projectForCwd(cwd).id, write, start, finish, name };
  };
  const connect = (access: DesktopDiscovery["access"], pins: DesktopThread[] = []) => {
    const desktop = new CodexDesktopRuntime(home, pins, async () => assert.fail("no real queue"),
      { ownerHash: desktopOwnerHash("owner", "user")!, access });
    const view = new RuntimeSessions("viewer", { codex: desktop }, join(home, "claims"));
    t.after(() => view.close());
    return { desktop, view, all: () => view.unifiedEntries().then(rows => rows.map(r => r.session)) };
  };
  return { add, db, connect };
}

test("an already running host discovers a new delegated window, observes new turns and removes archived rows", async t => {
  const { add, db, connect } = setup(t);
  const { all, desktop } = connect("control");
  assert.deepEqual(await all(), []);
  const job = add("First stage", "agent_created_thread");
  assert.equal((await all())[0]?.observation?.phase, "unknown");
  job.start();
  assert.equal((await all())[0]?.state, "running");
  assert.equal((await all())[0]?.canSend, false);
  job.finish();
  const result = (await all())[0]!;
  assert.equal(result.observation?.phase, "completed");
  assert.equal(result.canSend, true);
  db.prepare("UPDATE threads SET name='Renamed' WHERE id=?").run(job.id);
  await assert.rejects(desktop.detail(job.project, job.id));
  assert.equal((await all())[0]?.title, "Renamed");
  job.start("next");
  assert.equal((await all())[0]?.observation?.turnId, "next");
  job.write("turn_aborted", { turn_id: "next" });
  assert.equal((await all())[0]?.observation?.phase, "interrupted");
  db.exec("UPDATE threads SET archived=1");
  await assert.rejects(desktop.detail(job.project, job.id));
  assert.deepEqual(await all(), []);
  db.exec("UPDATE threads SET archived=0");
  assert.equal((await all())[0]?.id, job.id);
});

test("an owner boundary is checked at discovery and again before history or control", async t => {
  const { add, db, connect } = setup(t);
  add("Other account", "user", "other").start();
  add("Internal", "subagent").start();
  const nested = add("Nested");
  db.prepare("UPDATE threads SET agent_path='/root/worker' WHERE id=?").run(nested.id);
  const job = add("");
  job.start(); job.finish();
  const { all, desktop } = connect("control");
  const sessions = await all();
  assert.equal(sessions.length, 1);
  assert.equal(sessions[0]?.canSend, false);
  assert.ok(!JSON.stringify(sessions).includes("private prompt"));
  db.prepare("UPDATE threads SET creator_user_id='another' WHERE id=?").run(job.id);
  await assert.rejects(desktop.detail(job.project, job.id));
  assert.deepEqual(await all(), []);
});

test("a shared name does not hide two distinct IDs and never enables an ambiguous send", async t => {
  const { add, connect, db } = setup(t);
  const first = add("Same");
  first.start(); first.finish();
  const { all, desktop } = connect("control");
  const after = (await all())[0]!.canSend && (await desktop.detail(first.project, first.id)).messages.at(-1)!.id;
  assert.ok(after);
  const second = add("Same");
  second.start();
  await assert.rejects(desktop.enqueue({ runtime: "codex", projectId: first.project, sessionId: first.id,
    requestId: randomUUID(), text: "example" }, after));
  const both = await all();
  assert.equal(both.length, 2);
  assert.equal(both[0]?.id, second.id);
  assert.ok(both.every(s => !s.canSend));
  db.prepare("UPDATE threads SET rollout_path=? WHERE id=?").run(first.file, second.id);
  assert.ok((await all()).every(s => s.state === "unknown" && !s.canSend));
  await assert.rejects(desktop.detail(first.project, first.id));
});

test("status, public transcript and original-window control are independent", async t => {
  const { add, connect } = setup(t);
  const job = add("Independent");
  job.start(); job.finish();
  const status = connect("status");
  assert.equal((await status.all())[0]?.observation?.phase, "completed");
  await assert.rejects(status.desktop.detail(job.project, job.id), { code: "forbidden" });
  const read = connect("read");
  assert.equal((await read.all())[0]?.canSend, false);
  assert.equal((await read.desktop.detail(job.project, job.id)).messages.at(-1)?.text, "done");
  const excluded = connect("control", [{ ...job, canSend: false }]);
  assert.equal((await excluded.all())[0]?.canSend, false);
  assert.equal(excluded.desktop.originalWindow(job.project, job.id), false);
});

test("more than 100 sessions and 20 projects do not disappear together or truncate a read-only agent", async t => {
  const { add, connect } = setup(t);
  const { all, view } = connect("read");
  for (let i = 0; i < 105; i++) {
    const job = add("Window " + i);
    job.start();
    if (i) job.finish();
  }
  const rows = await all();
  assert.equal(rows.length, 105);
  assert.equal(rows[0]?.title, "Window 0");
  assert.equal((await view.list()).projects.length, 105);
});

test("a cold log is unknown until caught up, without delaying a different live window", async t => {
  const { add, connect } = setup(t);
  const { all } = connect("control");
  const large = add("Large");
  large.start(); large.finish();
  for (let i = 0; i < 80; i++) large.write("tool_output", { blob: "x".repeat(32_000) });
  large.start("running");
  const quick = add("Quick");
  quick.start();
  const first = await all();
  assert.equal(first.find(x => x.id === quick.id)?.state, "running");
  assert.equal(first.find(x => x.id === large.id)?.state, "unknown");
  await delay(60);
  const next = await all();
  assert.equal(next.find(x => x.id === large.id)?.observation?.turnId, "running");
});
