import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, toNamespacedPath } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test, { type TestContext } from "node:test";
import { CodexDesktopRuntime } from "../src/codex-desktop.ts";
import { projectForCwd } from "../src/codex-local-runtime.ts";

function fixture(t: TestContext) {
  const home = mkdtempSync(join(tmpdir(), "indexed-rollouts-"));
  const folder = join(home, "sessions");
  mkdirSync(folder);
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  const id = randomUUID(), name = "样稿", project = projectForCwd(home).id;
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,rollout_path TEXT,cwd TEXT,archived INTEGER,thread_source TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,'','',?,0,'user')").run(id, name, home);
  const desktop = new CodexDesktopRuntime(home, [{ id, cwd: home, name, canSend: true }], async () => {
    assert.fail("must not contact a real queue");
  });
  t.after(() => { desktop.close(); db.close(); rmSync(home, { recursive: true, force: true }); });
  function point(file: string) {
    db.prepare("UPDATE threads SET rollout_path=? WHERE id=?").run(toNamespacedPath(file), id);
  }
  function segment(start = 400, changes: Record<string, unknown> = {}, dir = folder, suffix = "_" + randomUUID()) {
    const file = join(dir, "rollout-2026-02-01T10-00-00-" + id + suffix + ".jsonl");
    const turn_id = "turn-" + start;
    const previous = { thread_id: id, end_ordinal_exclusive: start, end_byte_offset: 1024 };
    const payload = { id, session_id: id, cwd: home, history_mode: "paginated",
      ...(start && { history_base: previous }), ...changes };
    const rows = [
      { type: "session_meta", payload },
      { type: "event_msg", payload: { type: "task_started", turn_id } },
      { type: "event_msg", payload: { type: "item_completed", turn_id, thread_id: id,
        item: { type: "UserMessage", client_id: randomUUID(), content: [{ type: "text", text: "核对样稿" }] } } },
      { type: "event_msg", payload: { type: "task_complete", turn_id, last_agent_message: "本段 " + start } },
    ];
    const write = (gap = 0) => writeFileSync(file, rows.map((r, i) => JSON.stringify({ ...r,
      ordinal: start + i + (i === 3 ? gap : 0), timestamp: new Date(Date.UTC(2026, 1, 1) + start + i).toISOString(),
    })).join("\n") + "\n");
    write();
    return { file, write };
  }
  return { home, db, desktop, project, id, name, point, segment, read: () => desktop.detail(project, id) };
}

test("the indexed paginated segment is discoverable and later siblings cannot substitute for it", async t => {
  const f = fixture(t);
  const current = f.segment();
  const newer = f.segment(500);
  f.point(current.file);
  assert.equal((await f.desktop.list()).flatMap(p => p.sessions).length, 1);
  const page = await f.read();
  assert.equal(page.session.canSend, true);
  assert.deepEqual(page.messages.map(m => m.text), ["核对样稿", "本段 400"]);
  assert.equal((await f.read()).messages.at(-1)?.id, page.messages.at(-1)?.id);
  f.point(newer.file);
  const next = await f.read();
  assert.deepEqual(next.messages.map(m => m.text), ["核对样稿", "本段 500"]);
  f.point(current.file);
  await assert.rejects(f.read);
  assert.equal((await f.desktop.list()).length, 0);
});

test("an indexed segment requires the right owner, directory, base cursor, first record and unique name", async t => {
  const f = fixture(t);
  const base = { thread_id: f.id, end_ordinal_exclusive: 400, end_byte_offset: 1024 };
  for (const changes of [
    { id: randomUUID() }, { session_id: randomUUID() }, { cwd: tmpdir() },
    { history_base: undefined }, { history_base: { ...base, thread_id: randomUUID() } },
    { history_base: { ...base, end_ordinal_exclusive: 399 } }, { history_base: { ...base, end_byte_offset: -1 } },
  ]) {
    f.point(f.segment(400, changes).file);
    await assert.rejects(f.read);
  }
  f.point(f.segment(400, {}, f.home).file);
  await assert.rejects(f.read);
  f.point(f.segment(400, {}, undefined, "_unrelated").file);
  await assert.rejects(f.read);
  const empty = f.segment();
  writeFileSync(empty.file, "");
  f.point(empty.file);
  await assert.rejects(f.read);
  f.point(f.segment().file);
  f.db.prepare("INSERT INTO threads VALUES(?,?,'','',?,0,'user')").run(randomUUID(), f.name, f.home);
  await assert.rejects(f.read);
});

test("legacy names cannot bypass the embedded identity and ordinal gaps cannot prove an end", async t => {
  const f = fixture(t);
  f.point(f.segment(0, { id: randomUUID() }, undefined, "").file);
  await assert.rejects(f.read);
  const gapped = f.segment();
  gapped.write(1);
  f.point(gapped.file);
  const page = await f.read();
  assert.equal(page.session.observation?.phase, "unknown");
  assert.equal(page.session.canSend, false);
  assert.deepEqual(page.messages, []);
});

test("a clean plain file can advance into a new indexed page without inheriting its old answer", async t => {
  const f = fixture(t);
  const first = f.segment(0, {}, undefined, "");
  f.point(first.file);
  assert.equal((await f.read()).messages.at(-1)?.text, "本段 0");
  const base = { thread_id: f.id, end_ordinal_exclusive: 4, end_byte_offset: statSync(first.file).size };
  f.point(f.segment(4, { history_base: base }).file);
  assert.deepEqual((await f.read()).messages.map(m => m.text), ["核对样稿", "本段 4"]);
});
