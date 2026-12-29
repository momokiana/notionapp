import assert from "node:assert/strict";
import { createHash, randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { MEDIA_LIMITS, type ClientFrame, type RpcResult, type ServerFrame } from "@xiaoaixiaoai/protocol";
import { CodexDesktopRuntime } from "../src/codex-desktop.ts";
import { projectForCwd } from "../src/codex-local-runtime.ts";
import { RuntimeSessions, encodeRuntimeLocalId, encodeRuntimeSessionKey } from "../src/runtime-sessions.ts";
import { Host } from "../src/host.ts";
import { ImageArtifacts, type DesktopImages } from "../src/image-artifacts.ts";

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=", "base64");
const hash = (b: Buffer) => createHash("sha256").update(b).digest("hex");

function fixture(t: TestContext, share = true) {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "xa-images-"));
  const thread = randomUUID();
  const project = projectForCwd(home).id;
  const session = encodeRuntimeSessionKey("codex", project, thread);
  const localId = encodeRuntimeLocalId("codex", project, thread);
  const file = join(home, "sessions", "rollout-" + thread + ".jsonl");
  const root = join(home, "generated_images", thread);
  const outputs = join(home, "exports");
  for (const dir of [root, join(home, "sessions"), outputs]) mkdirSync(dir, { recursive: true });
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,rollout_path TEXT,cwd TEXT,archived INTEGER,thread_source TEXT)");
  db.prepare("INSERT INTO threads VALUES(?,?,'',?,?,0,'agent_created_thread')").run(thread, "画室", file, home);
  const adapter = new CodexDesktopRuntime(home, [{ id: thread, cwd: home, name: "画室", canSend: false }]);
  const runtime = new RuntimeSessions("phone", { codex: adapter }, join(home, "claims"), {
    publishAgents: true, allowAssistant: share, imageOutputDirs: [outputs],
  });
  const host = new Host({
    config: { server: "http://127.0.0.1:1", token: "test", deviceId: "pc", name: "test" },
    allow: ["phone", "assistant"], runtimeOnly: true, readOnly: true, runtimeSessions: runtime, log: () => {},
  });
  const agent = "pc/runtime:" + localId;
  host.devices.set("phone", { id: "phone", kind: "viewer", online: true, createdAt: 1, lastSeenAt: 1, name: "Test" });
  host.agents = [{ key: agent, source: "runtime", deviceId: "pc", localId, harness: "codex",
    title: "画室", sessionKey: session, isShell: false, status: "done", updatedAt: Date.now() }];
  t.after(() => { runtime.close(); db.close(); rmSync(home, { recursive: true, force: true }); });
  const wire = host as unknown as {
    send: (frame: ClientFrame) => void;
    handleRpc(frame: Extract<ServerFrame, { type: "rpc" }>): Promise<void>;
  };
  async function rpc(method: "session.events" | "artifact.get", params: unknown, from = "relay") {
    const responses: ClientFrame[] = [];
    wire.send = frame => { responses.push(frame); };
    await wire.handleRpc({ type: "rpc", from, method, params, id: "read" } as Extract<ServerFrame, { type: "rpc" }>);
    const frame = responses[0];
    assert.equal(frame?.type, "rpc_result");
    return frame;
  }
  let now = Date.now() - 100000;
  const write = (type: string, data: object) => {
    appendFileSync(file, JSON.stringify({ type: "event_msg", timestamp: new Date(++now).toISOString(), payload: { type, ...data } }) + "\n");
  };
  const start = (turn_id: string) => { write("task_started", { turn_id }); write("user_message", { message: "画一张图" }); };
  const end = (turn_id: string, last_agent_message?: string) => write("task_complete", { turn_id, last_agent_message });
  const generate = (turn_id: string, id: string, data: Buffer | undefined, extra = {}) =>
    write("item_completed", { thread_id: thread, turn_id, item: {
      type: "Extension", kind: "image_gen.generation", id, status: "completed", savedPath: join(root, id + ".png"),
      result: data?.toString("base64"), inputImages: ["PRIVATE_INPUT"], revisedPrompt: "PRIVATE_PROMPT", ...extra,
    }});
  const read = async (limit = 100, before?: string) => {
    const r = await rpc("session.events", { agent, limit, before }, "phone");
    assert.ok(!r.error, r.error?.message);
    return r.result as RpcResult<"session.events">;
  };
  const fetch = (event: string, artifact: string, extras: object = {}, from?: string) =>
    rpc("artifact.get", { agent, session, event, artifact, ...extras }, from);
  return { home, root, outputs, thread, write, start, end, generate, read, fetch, db };
}

test("Codex public generation is a pinned image-only reply even after pagination. Private tool contents never reach clients", async t => {
  const f = fixture(t);
  f.start("first");
  f.generate("first", "exec-one", png);
  f.generate("first", "exec-other", png, { status: "failed" });
  f.generate("first", "exec-view", png, { type: "ImageView" });
  f.end("first");
  f.start("second");
  f.end("second", "后来的一条回复");
  const latest = await f.read(2);
  assert.ok(latest.nextBefore);
  assert.ok(!latest.events.at(-1)?.artifacts);
  const old = await f.read(2, latest.nextBefore);
  const answer = old.events.at(-1)!;
  assert.equal(answer.kind, "assistant_message");
  assert.equal(answer.phase, "final_answer");
  assert.deepEqual(answer.artifacts, [{ name: "exec-one.png", id: hash(png), mime: "image/png", bytes: png.length }]);
  assert.ok(!JSON.stringify(old).includes(f.home));
  assert.ok(!JSON.stringify(old).includes("PRIVATE_"));
  const fetch = (...args: [object?, string?]) => f.fetch(answer.id, hash(png), ...args);
  assert.deepEqual((await fetch()).result, {
    name: "exec-one.png", bytes: png.length, mime: "image/png", data: png.toString("base64"),
  });
  assert.ok((await fetch({}, "phone")).error);
  for (const wrong of [{ session: "another" }, { agent: "another" }, { event: latest.events.at(-1)!.id },
      { artifact: hash(Buffer.from("other")) }, { offset: 1 }, { offset: -1 }, { path: join(f.home, "elsewhere") }])
    assert.ok((await fetch(wrong)).error);
  f.db.exec("UPDATE threads SET archived=1");
  assert.ok((await fetch()).error);
});

test("fetching one of several native outputs rechecks just those bytes and never reuses stale data", async () => {
  const messages = [{ id: "event", role: "assistant" as const, text: "成品" }];
  const store = new ImageArtifacts([]);
  const refs = ["first", "second"].map(id => ({ id, turn: "turn", ts: 1, offset: 0, length: 1 }));
  const calls: string[] = [];
  let second = Buffer.concat([png, Buffer.from("2")]);
  const context: DesktopImages = {
    base: tmpdir(), thread: "thread", generations: new Map([["event", refs]]),
    read: ({ id }) => {
      calls.push(id);
      return { id, name: id + ".png", data: id === "first" ? png : second };
    },
  };
  await store.annotate(messages, context);
  assert.deepEqual(calls, ["first", "second"]);
  const id = hash(second);
  const fetch = () => store.chunk(messages[0]!, context, id, 0);
  assert.equal((await fetch()).data, second.toString("base64"));
  second = Buffer.concat([png, Buffer.from("3")]);
  await assert.rejects(fetch());
  assert.deepEqual(calls, ["first", "second", "second", "second"]);
});

test("multi-megabyte generation chunks survive an interrupted turn without creating an accepted final reply", async t => {
  const f = fixture(t);
  const bytes = Buffer.concat([png, Buffer.alloc(MEDIA_LIMITS.fileBytes, 0x2c)]);
  f.start("case");
  f.generate("case", "exec-large", bytes);
  f.write("turn_aborted", { turn_id: "case" });
  const page = await f.read(1);
  assert.equal(page.observation?.phase, "interrupted");
  const m = page.events.at(-1)!;
  assert.equal(m.partial, true);
  assert.equal(m.artifacts?.[0]?.bytes, bytes.length);
  const chunk = async (offset: number) => {
    const r = await f.fetch(m.id, hash(bytes), { offset });
    assert.ok(!r.error);
    return r.result as RpcResult<"artifact.get">;
  };
  const first = await chunk(0);
  assert.equal(first.nextOffset, MEDIA_LIMITS.fileBytes);
  const last = await chunk(first.nextOffset);
  assert.equal(last.nextOffset, undefined);
  assert.ok(Buffer.concat([first, last].map(c => Buffer.from(c.data, "base64"))).equals(bytes));
});

test("only this session's generated files and named exports are eligible, never neighboring folders or replacements", async t => {
  const f = fixture(t);
  const local = join(f.root, "draft.png"), exported = join(f.outputs, "定稿 图.png");
  const sibling = join(f.root, "..", "someone"), escaped = join(f.outputs, "redirect");
  mkdirSync(sibling);
  writeFileSync(local, png);
  const other = Buffer.concat([png, Buffer.from([3])]);
  writeFileSync(exported, other);
  const denied = join(sibling, "output.png");
  writeFileSync(denied, Buffer.concat([png, Buffer.from("private")]));
  symlinkSync(sibling, escaped, process.platform === "win32" ? "junction" : "dir");
  f.start("case");
  f.end("case", ["![草稿](" + local + ")", exported, denied, join(escaped, "output.png"), "https://example.com/img.png"].join("\n"));
  const m = (await f.read()).events.at(-1)!;
  assert.deepEqual(m.artifacts?.map(a => a.name), ["draft.png", "定稿 图.png"]);
  assert.ok((await f.fetch(m.id, hash(other))).result);
  writeFileSync(exported, Buffer.concat([png, Buffer.from([4])]));
  assert.ok((await f.fetch(m.id, hash(other))).error);
});

test("the host never advertises generated files when sharing is off", async t => {
  const f = fixture(t, false);
  f.start("case"); f.generate("case", "exec-id", png); f.end("case", "成品");
  const m = (await f.read()).events.at(-1)!;
  assert.ok(!m.artifacts);
  assert.ok((await f.fetch(m.id, hash(png))).error);
});

test("other runtimes can only surface explicitly referenced exports, never a runtime-supplied artifact locator", async t => {
  const home = mkdtempSync(join(realpathSync(tmpdir()), "xa-exports-"));
  const root = join(home, "outputs");
  mkdirSync(root);
  const file = join(root, "成品 (样例).png");
  writeFileSync(file, png);
  const target = { runtime: "antigravity" as const, projectId: "studio", sessionId: "case" };
  const session = encodeRuntimeSessionKey(target.runtime, target.projectId, target.sessionId);
  const fake = [{ id: "fake", name: "not-authorized.png", mime: "image/png", bytes: 11 }];
  const rows = ["user", "tool", "assistant", "assistant"].map((role, i) => ({
    id: "row" + i, role: role as "user" | "tool" | "assistant",
    text: i < 3 ? "![版本](" + file.replaceAll(" ", "%20") + ")" : "说明", artifacts: fake,
  }));
  const runtime = new RuntimeSessions("viewer", { antigravity: {
    list: async () => [], send: async () => assert.fail("no sends"),
    detail: async () => ({ runtime: "antigravity", project: { id: target.projectId, title: "海报" },
      session: { id: target.sessionId, title: "画室", state: "idle", canSend: false },
      messages: rows, pendingQuestions: [] }),
  } }, join(home, "claims"), { publishAgents: true, allowAssistant: true, imageOutputDirs: [root] });
  t.after(() => { runtime.close(); rmSync(home, { recursive: true, force: true }); });
  const detail = await runtime.detail(target);
  assert.deepEqual(detail.messages.map(m => m.artifacts?.length), [undefined, undefined, 1, undefined]);
  const result = await runtime.imageChunk(session, "row2", hash(png), 0);
  assert.equal(result.name, "成品 (样例).png");
  assert.equal(result.data, png.toString("base64"));
  rows[2]!.text = "成品已移除";
  await assert.rejects(runtime.imageChunk(session, "row2", hash(png), 0));
});
