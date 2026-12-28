import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { appendFileSync, mkdirSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { Notice, OriginalRequest, RpcParams, RpcResult } from "@xiaoaixiaoai/protocol";
import { CodexDesktopRuntime } from "../../hostd/src/codex-desktop.ts";
import { RuntimeSessions } from "../../hostd/src/runtime-sessions.ts";
import { Host } from "../../hostd/src/host.ts";
import { Assistant } from "../src/assistant/assistant.ts";
import { Store } from "../src/store.ts";
import { call, message, owner } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

// Times relative to task_started. The two transcripts have different gaps
// between the second input, the false alarm and the actual terminal event.
for (const [second, alarm, end, bytes] of [[8, 49, 280, 3_787_132], [82, 127, 556, 907_875]] as const) {
  test("an additional desktop input at +" + second + "s cannot wake a stop assessment", async t => {
    const epoch = Date.UTC(2026, 0, 1);
    t.mock.timers.enable({ apis: ["Date", "setTimeout", "setInterval"], now: epoch });
    const root = mkdtempSync(join(tmpdir(), "desktop-replay-"));
    mkdirSync(join(root, "sessions"));
    const db = new DatabaseSync(join(root, "state_5.sqlite"));
    const id = randomUUID(), name = "素材检查";
    const folder = join(root, "sessions");
    const paginated = second === 82;
    const file = join(folder, "rollout-" + id + (paginated ? "_" + randomUUID() : "") + ".jsonl");
    db.exec("CREATE TABLE threads(id TEXT PRIMARY KEY,name TEXT,title TEXT,rollout_path TEXT,cwd TEXT,archived INTEGER,thread_source TEXT)");
    db.prepare("INSERT INTO threads VALUES(?,?,'',?,?,0,'agent_created_thread')").run(id, name, file, root);
    let ordinal = paginated ? 350 : 0;
    const line = (s: number, type: string, payload: object, offset = 0) => JSON.stringify({
      timestamp: new Date(epoch + s * 1000).toISOString(), ordinal: ordinal + offset, type, payload,
    }) + "\n";
    const append = (row: string) => { appendFileSync(file, row); ordinal++; };
    append(line(0, "session_meta", { id, session_id: id, cwd: root, history_mode: "paginated",
      ...(paginated && { history_base: { thread_id: id, end_ordinal_exclusive: ordinal, end_byte_offset: 24000 } }) }));
    const write = (s: number, type: string, extra = {}) =>
      append(line(s, "event_msg", { type, turn_id: "continuous", ...extra }));
    const input = (s: number, text: string) => write(s, "item_completed", { thread_id: id,
      item: { type: "UserMessage", id: randomUUID(), client_id: randomUUID(), content: [{ type: "text", text }] } });
    const store = new Store(":memory:");
    const deviceId = store.createDevice({ kind: "host", name: "fixture" }).device.id;
    const writes: string[] = [], requests: OriginalRequest[] = [];
    const desktop = new CodexDesktopRuntime(root, [{ id, name, cwd: root, canSend: true }],
      async (queued, fresh) => {
        assert.ok(fresh());
        assert.equal(queued.threadId, id);
        writes.push(queued.text);
        const turn_id = "new-round";
        write(end + 41, "task_started", { turn_id });
        write(end + 42, "item_completed", { thread_id: id, turn_id,
          item: { type: "UserMessage", id: randomUUID(), client_id: queued.requestId, content: [{ type: "text", text: queued.text }] } });
        return "queued";
      });
    const sessions = new RuntimeSessions("viewer", { codex: desktop }, join(root, "claims"),
      { publishAgents: true, allowAssistant: true });
    // No network, desktop queue or real home. Exercise the same host page
    // handler that rechecks the log after the relay's delayed assessment.
    const host = new Host({ runtimeOnly: true, runtimeSessions: sessions,
      config: { deviceId, token: "fixture", name: "test", server: "https://xiaoaixiaoai.example.com" } });
    host["publish"] = () => { host.agents = host.collect(); };
    const notices: Notice[] = [], wakes: string[] = [], reads: string[] = [];
    const body = "请再核对一下第三页";
    const order = "告诉素材检查" + body;
    let mode: "watch" | "read" | "send" = "watch";
    let step = 0;
    const assistant: Assistant = new Assistant({
      store, doneDelayMs: 10_000,
      llm: async req => {
        if (req.tools[0]?.name === "audit_reply") return call("audit_reply", { kind: "conversation", speech: "请核对结果。" });
        if (mode === "read") {
          reads.push(JSON.stringify(req.messages));
          if (step++ === 0) {
            const input = String(req.messages[0]!.content);
            const history = JSON.parse(input.split("\n")[1]!);
            return call("read_agent", { agent: history.rows.at(-1).sources[0].agent });
          }
          return call("finish_turn", { materials: listedMaterials(req).map(m => m.id) });
        }
        if (mode === "send") {
          switch (step++) {
            case 0: return call("plan_commitments", { work: { ref: name, message: body } });
            case 1: return call("commit_plan", {});
            case 2: {
              const card = assistant.state().items.findLast(item => item.action?.kind === "send")?.action;
              return call("send_message", { target: card?.id, request: order });
            }
            default: return call("finish_turn", {});
          }
        }
        wakes.push(JSON.stringify(req.messages));
        return message();
      },
      host: { agents: () => host.agents, devices: () => [], log() {}, toViewers() {},
        async call(device, method, params) {
          if (device !== deviceId) throw Error("unexpected recipient");
          if (method === "runtimeSessions.submit" || method === "runtimeSessions.receipt") {
            requests.push(params as OriginalRequest);
            return await host["handlers"][method](params as OriginalRequest, "relay") as RpcResult<typeof method>;
          }
          if (method !== "session.events") { writes.push(method); throw Error("unexpected RPC"); }
          return await host["handlers"]["session.events"](params as RpcParams<"session.events">, "relay") as RpcResult<typeof method>;
        },
      },
    });
    t.after(() => { assistant.close(); sessions.close(); store.close(); db.close(); rmSync(root, { recursive: true, force: true }); });
    assistant.onNotice(n => notices.push(n));
    const poll = async (s: number) => {
      t.mock.timers.tick(epoch + s * 1000 - Date.now());
      await flush();
      await host.refreshRuntimeAgents();
      assert.equal(host.agents.length, 1);
      assistant.onAgents(deviceId, structuredClone(host.agents));
      return host.agents[0]!;
    };
    write(0, "task_started");
    input(1, "请核对样本");
    const initial = await poll(1);
    input(second, "顺便标注页码");
    const running = [initial, await poll(second), await poll(second + 9), await poll(alarm)];
    assert.deepEqual({ phases: running.map(a => a.status), wakes: wakes.length, notices: notices.length },
      { phases: Array(4).fill("working"), wakes: 0, notices: 0 });
    assert.ok(running.every(a => a.canSend === false && a.turn === initial.turn && a.observation?.turnId === "continuous"));
    const answer = "已有核对记录，请复查。".padEnd(364, "字");
    const closing = line(end, "event_msg", { type: "task_complete", turn_id: "continuous", last_agent_message: answer }, 1);
    const privateLine = (padding: string) => line(end - 1, "response_item", { type: "function_call_output", text: "PRIVATE" + padding });
    const remaining = bytes - statSync(file).size - Buffer.byteLength(privateLine("") + closing);
    append(privateLine("x".repeat(remaining)));
    append(closing);
    assert.equal(statSync(file).size, bytes);
    const terminal = await poll(end);
    await poll(end + 10);
    await poll(end + 40);
    assert.equal(terminal.observation?.phase, "completed");
    assert.equal(terminal.canSend, true);
    assert.equal(wakes.length, 1);
    assert.match(wakes[0]!, /completed/);
    assert.equal(notices.length, 1);
    assert.equal(notices[0]!.observations?.[0]?.observation?.at, epoch + end * 1000);
    const firstPage = await host["handlers"]["session.events"]({ agent: terminal.key }, "relay");
    assert.deepEqual(firstPage.events.map(e => e.kind === "assistant_message" || e.kind === "user_message" ? e.text : ""),
      ["请核对样本", "顺便标注页码", answer]);
    assert.ok(firstPage.events.every(e => e.turnId === "continuous" && e.session === terminal.sessionKey));
    const source = firstPage.events.at(-1)!.id;
    mode = "read";
    assistant.say("那边最后是怎么说的？", owner);
    await flush();
    assert.equal(reads.length, 2);
    assert.ok(reads[1]!.includes(answer));
    assert.doesNotMatch(reads[1]!, /PRIVATE/);
    const reply = assistant.state().items.at(-1)!;
    assert.ok(reply.text.includes(answer));
    assert.ok(reply.sources?.some(s => s.event === source && s.agent === terminal.key && s.session === terminal.sessionKey));
    assert.deepEqual(writes, []);
    mode = "send";
    step = 0;
    assistant.say(order, owner);
    await flush();
    const delivery = assistant.state().items.findLast(it => it.action?.kind === "send")?.action;
    assert.deepEqual(writes, [body], assistant.state().items.at(-1)?.text);
    assert.equal(requests[0]?.after, source);
    assert.equal(delivery?.delivery?.status, "accepted");
    assert.equal(delivery?.delivery?.turnId, "new-round");
    assert.equal(delivery?.delivery?.replyId, undefined);
    const lookup = await host["handlers"]["runtimeSessions.receipt"](requests[0]!, "relay");
    assert.equal(lookup.status, "accepted");
    assert.deepEqual(writes, [body]);
  });
}
