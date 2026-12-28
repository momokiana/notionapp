import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { AntigravityRuntime } from "../src/antigravity-runtime.ts";
import { Host } from "../src/host.ts";
import { RuntimeError, RuntimeSessions } from "../src/runtime-sessions.ts";

const desktop = process.platform === "win32" ? test.skip : test;

async function fixture(t: TestContext) {
  const root = mkdtempSync(join(tmpdir(), "ames-sidecar-"));
  const brainDir = join(root, "brain");
  const id = randomUUID();
  const logs = join(brainDir, id, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const transcript = join(logs, "transcript.jsonl");
  const db = new DatabaseSync(join(root, "conversation_summaries.db"));
  const prev = process.env.ANTIGRAVITY_LS_ADDRESS;
  t.after(() => {
    if (prev === undefined) delete process.env.ANTIGRAVITY_LS_ADDRESS;
    else process.env.ANTIGRAVITY_LS_ADDRESS = prev;
    db.close();
    rmSync(root, { recursive: true, force: true });
  });
  db.exec(`CREATE TABLE conversation_summaries (
    conversation_id TEXT PRIMARY KEY, title TEXT, workspace_uris TEXT, status TEXT,
    parent_conversation_id TEXT, nesting_depth INTEGER, not_fully_idle INTEGER, killed INTEGER)`);
  const insert = db.prepare("INSERT INTO conversation_summaries VALUES (?,?,?,?,'',0,0,0)");
  insert.run(id, "测试", "[]", "CASCADE_RUN_STATUS_IDLE");
  insert.run(randomUUID(), "不共享", "[]", "CASCADE_RUN_STATUS_IDLE");
  writeFileSync(transcript, [
    { type: "USER_INPUT", step_index: 1, content: "<USER_REQUEST>\n上次提问\n</USER_REQUEST>" },
    { type: "PLANNER_RESPONSE", step_index: 2, status: "DONE", content: "等你回复" },
  ].map(m => JSON.stringify(m)).join("\n") + "\n");
  const sent = join(root, "sent");
  const mode = join(root, "mode");
  const agentApiBin = join(root, "language_server");
  writeFileSync(agentApiBin, `#!/usr/bin/env node
const fs = require("node:fs");
const [cmd, verb, ...args] = process.argv.slice(2);
const mode = fs.existsSync(${JSON.stringify(mode)}) ? fs.readFileSync(${JSON.stringify(mode)}, "utf8") : "";
if (cmd !== "agentapi") process.exit(2);
if (verb === "--help") console.log("send-message --as-user");
else if (verb === "get-conversation-metadata") console.log(JSON.stringify({
  response: { conversationMetadata: { conversationId: mode === "wrong" ? "other" : args[0] } }
}));
else if (verb === "send-message") {
  fs.appendFileSync(${JSON.stringify(sent)}, JSON.stringify(args) + "\\n");
  const text = mode === "race" ? "我已接手" : args[2];
  const steps = [
    {type: "USER_INPUT", step_index: 3, content: "<USER_REQUEST>\\n" + text + "\\n</USER_REQUEST>"},
    {type: "PLANNER_RESPONSE", step_index: 4, status: "DONE", content: "本轮回复"},
  ];
  fs.appendFileSync(${JSON.stringify(transcript)}, steps.map(s => JSON.stringify(s)).join("\\n") + "\\n");
  console.log(JSON.stringify(mode === "failed" ? { response:{error:"rejected"} } : {response:{}}));
} else process.exit(3);
`, { mode: 0o700 });
  const config = { brainDir, desktop: { agentApiBin, verifiedSessions: [{ sessionId:id, cwd:null, title:"测试" }] } };
  const rt = new AntigravityRuntime(config);
  t.after(() => rt.close());
  const projectId = "agp_default";
  const page = () => rt.detail(projectId, id, 100);
  const after = (await page()).messages.at(-1)!.id;
  const input = { runtime: "antigravity" as const, projectId, sessionId:id, requestId:randomUUID(), text:"第一行 & echo %PATH%\n第二行「原文」" };
  delete process.env.ANTIGRAVITY_LS_ADDRESS;
  assert.equal(rt.originalWindow(projectId,id), false);
  process.env.ANTIGRAVITY_LS_ADDRESS = "fixture";
  return { rt, page, db, id, mode, sent, after, input, config };
}

test("Antigravity lists a renamed desktop session as read-only and rechecks its title on detail", async t => {
  const { rt, db, id, sent, config } = await fixture(t);
  const view = new RuntimeSessions("viewer", { antigravity: rt }, join(config.brainDir, "ledger"), {
    publishAgents: true, allowAssistant: true,
  });
  // No start(), relay socket, command execution or live Sidecar.
  const host = new Host({
    config: { server: "https://xiaoaixiaoai.example.com", token: "fixture", deviceId: "device", name: "test" },
    runtimeSessions: view, runtimeOnly: true,
  });
  host["publish"] = () => { host.agents = host.collect(); };
  const rename = db.prepare("UPDATE conversation_summaries SET title=? WHERE conversation_id=?");
  const detail = () => host["handlers"]["session.events"]({ agent: host.agents[0]!.key }, "relay");
  await host.refreshRuntimeAgents();
  for (const [title, writable] of [["测试", true], ["已改名", false], ["测试", true]] as const) {
    rename.run(title, id);
    // Read the live page while the published directory still has the old title.
    const before = (await detail()).canSend;
    await host.refreshRuntimeAgents();
    assert.equal(host.agents.length, 1);
    assert.equal(host.agents[0]!.title, title);
    assert.deepEqual(
      { before, listed: host.agents[0]!.canSend, after: (await detail()).canSend },
      { before: writable, listed: writable, after: writable }, title,
    );
  }
  assert.equal(existsSync(sent), false);
});

desktop("Antigravity desktop sends as one native argument and reads the same turn", async t => {
  const {rt, page, sent, after, input, config} = await fixture(t);
  assert.throws(() => new AntigravityRuntime({...config, enableSend:true}), RuntimeError);
  assert.equal(rt.sendEnabled,false);
  assert.equal(rt.originalReady(input.projectId,input.sessionId,"测试"),true);
  const inFlight = rt.enqueue(input,after);
  await assert.rejects(rt.enqueue(input,after),RuntimeError);
  const receipt = await inFlight;
  assert.deepEqual(JSON.parse(readFileSync(sent,"utf8")),["--as-user",input.sessionId,input.text]);
  assert.ok(receipt.receiptId);
  const turn = (await page()).messages.filter(m => m.turnId === receipt.receiptId);
  assert.deepEqual(turn.map(m => m.text),[input.text,"本轮回复"]);
  assert.equal(receipt.requestId,input.requestId);
  assert.equal(rt.recoverTurn(),undefined);
});

desktop("Antigravity desktop blocks changed identity, descendants at work and stale drafts before dispatch", async t => {
  const {rt, db, id, mode, sent, after, input} = await fixture(t);
  await assert.rejects(rt.enqueue({...input,text:"/command"},after),RuntimeError);
  await assert.rejects(rt.enqueue(input,"stale"),RuntimeError);
  writeFileSync(mode,"wrong");
  await assert.rejects(rt.enqueue(input,after),RuntimeError);
  writeFileSync(mode,"ok");
  db.prepare("INSERT INTO conversation_summaries VALUES (?,'child','[]','CASCADE_RUN_STATUS_RUNNING',?,1,1,0)").run(randomUUID(),id);
  await assert.rejects(rt.enqueue(input,after),RuntimeError);
  db.prepare("UPDATE conversation_summaries SET killed=1 WHERE parent_conversation_id=?").run(id);
  db.prepare("UPDATE conversation_summaries SET title='已改名' WHERE conversation_id=?").run(id);
  await assert.rejects(rt.enqueue(input,after),RuntimeError);
  assert.equal(existsSync(sent),false);
});

for (const scenario of ["race","failed"]) {
  desktop(`Antigravity desktop never guesses delivery from text after ${scenario}`, async t => {
    const {rt, mode, sent, after, input} = await fixture(t);
    writeFileSync(mode,scenario);
    await assert.rejects(rt.enqueue(input,after), {code:"outcome_unknown"});
    assert.equal(rt.originalReady(input.projectId,input.sessionId,"测试"),false);
    await assert.rejects(rt.enqueue(input,after),RuntimeError);
    assert.equal(readFileSync(sent,"utf8").trim().split("\n").length,1);
  });
}
