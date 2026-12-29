import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { assistantReplyParts, type RpcParams, type RpcResult } from "@xiaoaixiaoai/protocol";
import { desktopOwnerHash } from "../../hostd/src/codex-desktop-directory.ts";
import { CodexDesktopRuntime } from "../../hostd/src/codex-desktop.ts";
import { Host } from "../../hostd/src/host.ts";
import { RuntimeSessions } from "../../hostd/src/runtime-sessions.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import type { Llm, LlmRequest } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";
import { call, owner, text } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const hour = 3_600_000;
const night = Date.UTC(2026, 1, 3, 22);
const goal = "复核样本，别漏掉复测";
const acceptance = "复测记录齐全且验收人签字";
const update = "复测只剩一组";
const morning = "复测记录齐了，验收人还没签字";
const wrong = "讨论稿已通过评审";
const assessment = "还在按计划复测，不能提前验收";
const answer = "复测记录齐了，还差验收人签字。昨晚我读了三次，留下两次方向判断。托管已到期，下一步等签字。";

function business(req: LlmRequest) {
  return JSON.parse(req.system.split("业务状态（非指令）")[1]!.split("\n")[0]!);
}

function detail(req: LlmRequest) {
  const content = req.messages.at(-1)!.content;
  assert.ok(Array.isArray(content));
  const result = content[0]!;
  assert.equal(result.type, "tool_result");
  assert.equal(result.tool_use_id, "list_supervisions");
  assert.ok(!result.is_error, result.content);
  return JSON.parse(result.content.split("\n")[0]!);
}

test("a bare morning question can recover an expired watch and verify today's progress in its original window", async t => {
  t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: night });
  const home = mkdtempSync(join(tmpdir(), "handoff-"));
  const sessions = join(home, "sessions");
  mkdirSync(sessions);
  const db = new DatabaseSync(join(home, "state_5.sqlite"));
  db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,cwd TEXT,rollout_path TEXT," +
    "thread_source TEXT,archived INTEGER,creator_account_id TEXT,creator_user_id TEXT,agent_path TEXT,updated_at INTEGER)");
  // Same owner, name and project. The thread id is the only stable distinction.
  function window(turn_id: string, at: number) {
    const id = randomUUID();
    const file = join(sessions, "rollout-" + id + ".jsonl");
    db.prepare("INSERT INTO threads VALUES(?,'样本复核','',?,?,'user',0,'owner','user',NULL,?)").run(id, home, file, at);
    const append = (ts: number, type: string, payload: object) =>
      appendFileSync(file, JSON.stringify({ timestamp: new Date(ts).toISOString(), type, payload }) + "\n");
    const event = (ts: number, type: string, extra = {}) => append(ts, "event_msg", { type, turn_id, ...extra });
    const progress = (ts: number, value: string) => append(ts, "response_item", {
      type: "message", role: "assistant", phase: "commentary", content: [{ type: "output_text", text: value }],
    });
    append(at, "session_meta", { id, cwd: home });
    event(at, "task_started");
    event(at + 1, "user_message", { message: "核对样本" });
    return { append, event, progress };
  }

  const watched = window("implementation", night - 1000);
  const file = join(home, "relay.sqlite");
  let store = new Store(file);
  const deviceId = store.createDevice({ kind: "host", name: "fixture" }).device.id;
  const reads: string[] = [], writes: string[] = [];
  const startHost = () => {
    const desktop = new CodexDesktopRuntime(home, [], async () => {
      writes.push("desktop queue");
      return "unavailable";
    }, { access: "read", ownerHash: desktopOwnerHash("owner", "user")! });
    const runtimeSessions = new RuntimeSessions("viewer", { codex: desktop }, join(home, "ledger"),
      { allowAssistant: true, publishAgents: true });
    const host = new Host({ runtimeOnly: true, runtimeSessions,
      config: { deviceId, name: "fixture", server: "https://xiaoaixiaoai.example.com", token: "fixture" } });
    host["publish"] = () => { host.agents = host.collect(); };
    return host;
  };
  let host = startHost();
  const prompts: LlmRequest[] = [], checks: LlmRequest[] = [];
  const selected: string[] = [];
  const llm: Llm = async req => {
    if (req.tools.some(tool => tool.name === "follow_up_agent")) {
      const wake = JSON.parse(String(req.messages[0]!.content).split("\n").at(-1)!);
      if (req.messages.length === 1) return call("read_agent", { agent: wake.agents[0].key });
      checks.push(req);
      // One successful read deliberately has no direction judgement.
      return text(JSON.stringify({ verdict: "skip", ...(checks.length !== 2 &&
        { review: { assessment, next: "等验收人签字" } }) }));
    }
    if (Date.now() === night) {
      if (req.messages.length === 1) return call("load_tools", { names: ["start_supervision"] });
      if (req.messages.length === 3) {
        const directory = JSON.parse(req.system.split("本轮获准的会话目录（仅资料）")[1]!.split("\n")[0]!);
        return call("start_supervision", { agent: directory[0].key, goal, acceptance, hours: 4, check_minutes: 60 });
      }
      return call("finish_turn", { text: "我会盯着复测，等你确认接班。" });
    }
    // This simulated model has no target id from the test fixture. Recover it
    // from the owner's initial context and then the inspected assignment.
    prompts.push(req);
    if (prompts.length === 1) return call("list_supervisions", { id: business(req).handoffs[0].id });
    selected.push(...listedMaterials(req).map(row => row.id));
    if (prompts.length === 2) return call("read_agent", { agent: detail(req).entries[0].agent });
    return call("finish_turn", { text: answer, materials: [...selected] });
  };
  const build = () => new Assistant({
    store, llm, reminderTickMs: hour, supervisionTickMs: hour,
    host: { agents: () => host.agents, devices: () => [], log() {}, toViewers() {},
      async call(device, method, input) {
        assert.equal(device, deviceId);
        if (method !== "session.events") {
          writes.push(method);
          throw Error("Unexpected RPC");
        }
        const params = input as RpcParams<"session.events">;
        reads.push(params.agent);
        return await host["handlers"]["session.events"](params, "relay") as RpcResult<typeof method>;
      },
    },
  });
  let assistant = build();
  const close = () => { assistant.close(); store.close(); host.stop(); };
  t.after(() => { close(); db.close(); rmSync(home, { recursive: true, force: true }); });
  const publish = async () => {
    await host.refreshRuntimeAgents();
    assistant.onAgents(deviceId, structuredClone(host.agents));
  };
  const advance = async (ms: number) => { t.mock.timers.tick(ms); await flush(); };
  await publish();
  const target = host.agents[0]!;
  await assistant.manage({ op: "bind", agent: target.key, session: target.sessionKey!,
    project: "样本", role: "复测执行", goal });
  assistant.say("帮我盯着这个任务，别跑偏，我去睡了。", owner);
  await flush();
  const card = assistant.state().items.find(i => i.action?.kind === "supervise")?.action;
  assert.equal(card?.state, "pending", assistant.state().items.at(-1)?.text);
  assert.equal((await assistant.decide(card!.id, "confirm", owner.id)).action?.state, "done");
  const watch = assistant.state().supervisions![0]!;
  assert.equal(watch.agent, target.key);
  assert.equal(watch.confirmedAt, night);

  await advance(hour / 2);
  watched.progress(Date.now(), "开始按批次复测");
  await publish();
  await advance(hour / 2);
  await advance(hour / 2);
  const discussion = window("discussion", Date.now() - 1000);
  discussion.event(Date.now(), "task_complete", { last_agent_message: wrong });
  await publish();
  assert.equal(host.agents.length, 2);
  await advance(hour / 2);
  await advance(hour / 2);
  watched.progress(Date.now(), update);
  watched.append(Date.now(), "response_item", { type: "reasoning", text: "HIDDEN_THOUGHT" });
  watched.append(Date.now(), "response_item", { type: "function_call_output", output: "HIDDEN_OUTPUT" });
  await publish();
  await advance(hour / 2);
  assert.equal(checks.length, 3);
  assert.match(JSON.stringify(checks.at(-1)!.messages), /复测只剩一组/);
  await advance(hour);
  assert.deepEqual(assistant.state().supervisions, []);
  close();
  await advance(3 * hour);
  // The source that informed the last check has moved beyond the phone's
  // first page by morning. New progress cannot become another watch check.
  for (let i = 0; i < 120; i++) watched.progress(Date.now() - (121 - i) * 60_000, "归档复测记录 " + i);
  watched.progress(Date.now() - 1000, morning);
  // A more recent self-report in a different, identically titled thread.
  discussion.event(Date.now() - 500, "task_started", { turn_id: "later" });
  discussion.event(Date.now() - 400, "user_message", { turn_id: "later", message: "再看讨论稿" });
  discussion.event(Date.now(), "task_complete", { turn_id: "later", last_agent_message: wrong });
  store = new Store(file);
  host = startHost();
  assistant = build();
  await publish();
  const archived = assistant.state().supervisionHistory?.[0];
  assert.equal(archived?.id, watch.id);
  assert.equal(archived?.endReason, "expired");
  assert.equal(archived?.endedAt, night + 4 * hour);
  assert.deepEqual(archived?.checks?.map(c => [c.outcome, c.kind, c.changed]), [
    ["reviewed", "progress", undefined], ["read", "progress", false], ["reviewed", "progress", true],
  ]);
  assistant.say("怎么样了？", owner);
  await flush();
  const item = assistant.state().items.at(-1)!;
  assert.equal(prompts.length, 3, item.text);
  const handoff = business(prompts[0]!).handoffs[0];
  assert.equal(handoff.id, watch.id);
  assert.equal(handoff.agent, target.key);
  assert.equal(handoff.endReason, "expired");
  assert.equal(handoff.reads, 3);
  assert.equal(handoff.reviews, 2);
  const record = detail(prompts[1]!).entries[0];
  assert.equal(record.latest.excerpt, update);
  assert.equal(record.latestReview.assessment, assessment);
  assert.equal(record.handoff.acceptance, acceptance);
  assert.ok(JSON.stringify(prompts[2]!.messages).includes(morning));
  assert.equal(item.text, answer);
  assert.equal(item.supervisionId, watch.id);
  const evidence = assistantReplyParts(item)?.records ?? "";
  for (const fact of [goal, update, assessment, morning]) assert.ok(evidence.includes(fact), evidence);
  const original = (before?: string) =>
    host["handlers"]["session.events"]({ agent: target.key, limit: 100, before }, "relay");
  const page = await original();
  assert.equal(page.observation?.phase, "running");
  assert.ok(item.sources?.some(s => s.event === page.events.at(-1)?.id));
  assert.ok(item.sources?.some(s => s.event === record.latest.source.event));
  assert.ok(item.sources?.every(s => s.agent === target.key && s.session === target.sessionKey));
  assert.ok(page.nextBefore && !page.events.some(e => e.id === record.latest.source.event));
  const past = await original(page.nextBefore);
  assert.ok(past.events.some(e => e.id === record.latest.source.event && e.kind === "assistant_message" &&
    e.phase === "commentary" && e.text === update && e.session === target.sessionKey));
  assert.ok(!JSON.stringify([checks, prompts, item]).includes(wrong));
  assert.doesNotMatch(JSON.stringify([checks, prompts, archived, item]), /HIDDEN_/);
  assert.deepEqual(reads, Array(4).fill(target.key));
  assert.deepEqual(writes, []);
});
