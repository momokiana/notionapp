import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { WebSocket } from "ws";
import type { AssistantItem, OriginalRequest, ServerFrame } from "@xiaoaixiaoai/protocol";
import { Relay } from "../src/server.ts";
import { Store } from "../src/store.ts";
import { commit, finish, plan, draftResponse, isDraftWriter, tool } from "./commitment-fixture.ts";

const reply = "请核对最新备份。";
const session = "sample";
const replyId = "before";
const stop = "等一下，先别发。";
const spoken = "明天再问，先别发。";

/** A real relay and authenticated devices on loopback. Only the model,
 * transcription and receiving original window are simulated. */
async function fixture(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "relay-draft-stop-"));
  const dbPath = join(dir, "isolated.db");
  const db = new Store(dbPath);
  const host = db.createDevice({ kind: "host", name: "computer" });
  const phone = db.createDevice({ kind: "viewer", name: "phone" });
  const other = db.createDevice({ kind: "viewer", name: "tablet" });
  const agent = host.device.id + "/runtime:unit";
  const ts = Date.now() - 1000;
  db.putAssistantItem("source", ts, {
    id: "source",
    ts,
    role: "notice",
    agentSessionKey: session,
    text: "备份检查中",
    notice: { id: "notice", ts, agent, kind: "done", title: "重构", body: "备份检查中" },
  });
  db.close();
  let target: string | undefined;
  let control = 0;
  const steps: ReturnType<typeof tool>[] = [];
  const relay = new Relay({
    dbPath,
    log() {},
    assistantConfirm: "never",
    llm: async ({ tools, messages }) => {
      if (isDraftWriter({ tools })) return draftResponse(reply);
      if (steps.length) return steps.shift()!;
      if (messages.length > 1) return finish();
      control++;
      return tool("pause_draft", { target, op: control === 3 ? "resume" : "pause" });
    },
  });
  t.after(async () => {
    await relay.close();
    rmSync(dir, { recursive: true, force: true });
  });
  const address = "127.0.0.1:" + (await relay.listen(0, "127.0.0.1"));
  async function api(path: string, body?: unknown, token = phone.token, status = 200) {
    const res = await fetch("http://" + address + "/v1/assistant" + path, {
      method: body ? "POST" : "GET",
      headers: { Authorization: "Bearer " + token, "Content-Type": "application/json" },
      body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(5000),
    });
    const json = (await res.json()) as { item?: AssistantItem; items?: AssistantItem[]; error?: { message: string } };
    assert.equal(res.status, status, path + " " + (json.error?.message ?? ""));
    return json;
  }

  async function connect(token: string) {
    const socket = new WebSocket("ws://" + address + "/v1/ws?token=" + encodeURIComponent(token));
    const frames: ServerFrame[] = [];
    socket.on("message", (raw) => frames.push(JSON.parse(raw.toString()) as ServerFrame));
    const next = async (match: (frame: ServerFrame) => boolean) => {
      const signal = AbortSignal.timeout(5000);
      while (!frames.some(match)) await once(socket, "message", { signal });
      return frames.splice(frames.findIndex(match), 1)[0]!;
    };
    await once(socket, "open");
    await next((f) => f.type === "welcome");
    return { socket, next };
  }

  const { socket } = await connect(host.token);
  const viewer = async () => {
    const connection = await connect(phone.token);
    await connection.next((f) => f.type === "snapshot");
    return connection;
  };
  const first = await viewer();
  const calls: string[] = [];
  const sends: OriginalRequest[] = [];
  // Delay the second read so one confirmation is already in flight as the
  // owner stops. A real host can answer transcription independently.
  const reading = new Promise<() => void>((resolve) => {
    socket.on("message", (raw) => {
      const f = JSON.parse(raw.toString()) as ServerFrame;
      if (f.type !== "rpc") return;
      calls.push(f.method);
      const answer = (result: unknown) => socket.send(JSON.stringify({ type: "rpc_result", id: f.id, result }));
      if (f.method === "voice.transcribe") return answer({ text: spoken });
      if (f.method === "session.events") {
        assert.equal((f.params as { agent: string }).agent, agent);
        const respond = () =>
          answer({
            sessionKey: session,
            more: false,
            events: [{ session, ts, id: replyId, kind: "assistant_message", turnId: "prior", text: "备份检查中。" }],
          });
        if (calls.filter((m) => m === "session.events").length === 2) return resolve(respond);
        return respond();
      }
      const request = f.params as OriginalRequest;
      if (f.method === "runtimeSessions.submit") sends.push(request);
      else assert.equal(f.method, "runtimeSessions.receipt");
      answer({ requestId: request.requestId, status: "accepted", turnId: "fresh" });
    });
  });
  socket.send(JSON.stringify({ type: "hello", version: 1, platform: "linux", sources: ["local-voice"] }));
  socket.send(
    JSON.stringify({
      type: "agents",
      agents: [
        {
          localId: "unit",
          source: "runtime",
          harness: "codex",
          title: "重构",
          isShell: false,
          status: "idle",
          sessionKey: session,
          originalWindow: true,
          canSend: true,
          updatedAt: ts,
        },
      ],
    }),
  );
  const latest = await first.next((f) => f.type === "agents" && f.agents[0]?.key === agent);
  assert.equal(latest.type, "agents");
  return {
    first,
    viewer,
    agent,
    calls,
    sends,
    api,
    reading,
    enqueue(...calls: ReturnType<typeof tool>[]) { steps.push(...calls); },
    confirmOnTablet: (id: string) => api("/actions/" + id, { decision: "confirm" }, other.token),
    select(id: string) { target = id; },
    card: async () => (await api("")).items!.find((i) => i.action)?.action,
    confirm: (id: string, status = 200) => api("/actions/" + id, { decision: "confirm" }, phone.token, status),
    spoof: () => api("/messages", { text: stop, from: phone.device, owner: phone.device.id }, other.token),
  };
}

test("a pending target survives a rejected mixed proposal over HTTP and WS and requires a fresh tap", { timeout: 15000 }, async t => {
  const f = await fixture(t);
  const proposal = await f.api("/compose", { agent: f.agent, session, replyId, instruction: "核对备份" });
  const draft = proposal.item!.action!;
  const message = "改为先问归档位置。";
  f.enqueue(plan({ work: { ref: f.agent, message },
    life: [{ op: "edit", target: "missing", version: 1, text: "收纸箱" }] }), commit(), finish());
  await f.api("/messages", { text: "改稿为「" + message + "」，提醒改成收纸箱。" });
  const result = await f.first.next(frame => frame.type === "assistant_item" && /仍待确认/.test(frame.item.text));
  assert.ok(result.type === "assistant_item");
  assert.match(result.item.text, /原稿.*没有改动.*原文.*发送/);
  assert.doesNotMatch(result.item.text, /已更新正文|没有可提交/);
  assert.deepEqual(await f.card(), draft);
  assert.equal(f.sends.length, 0);
  // A separate authenticated viewer can still press the shared, visible
  // confirmation. The plan did not grant approval to either model turn.
  const sending = f.confirmOnTablet(draft.id);
  (await f.reading)();
  assert.equal((await sending).item?.action?.state, "done");
  await f.confirm(draft.id);
  assert.deepEqual(f.sends, [{ agent: f.agent, session, after: replyId, requestId: draft.delivery!.requestId, input: reply }]);
});

for (const route of ["compose", "reply-drafts"]) {
  for (const via of ["messages", "voice"]) {
    test(
      "loopback " + route + " + " + via + " revokes an in-flight tap and stale taps after reconnect",
      { timeout: 15000 },
      async (t) => {
        const f = await fixture(t);
        const source = route === "compose" ? { agent: f.agent, session } : { itemId: "source" };
        const proposed = await f.api("/" + route, { ...source, replyId, instruction: "核对备份" });
        const draft = proposed.item!.action!;
        assert.equal(draft.state, "pending");
        assert.equal(draft.text, reply);
        f.select(draft.id);
        await f.first.next((frame) => frame.type === "assistant_item" && frame.item.action?.id === draft.id);
        await f.spoof();
        await f.first.next((frame) => frame.type === "assistant_item" && /没有找到这份草稿/.test(frame.item.text));
        assert.equal((await f.card())?.state, "pending");

        const inFlight = f.confirm(draft.id, 404);
        const finish = await f.reading;
        const res =
          via === "voice"
            ? await f.api("/voice", { audioBase64: Buffer.alloc(1600).toString("base64"), sampleRate: 16_000 })
            : await f.api("/messages", { text: stop });
        assert.equal(res.item?.text, via === "voice" ? spoken : stop);
        await f.first.next(
          (frame) =>
            frame.type === "assistant_item" &&
            frame.item.action?.state === "cancelled",
        );
        finish();
        await inFlight;
        await f.confirm(draft.id, 404);

        const disconnected = once(f.first.socket, "close");
        f.first.socket.close();
        await disconnected;
        const back = await f.viewer();
        const reloaded = await f.card();
        assert.notEqual(reloaded?.id, draft.id);
        assert.equal(reloaded?.state, "cancelled");
        assert.equal((await f.confirm(reloaded!.id)).item?.action?.state, "cancelled");
        assert.equal(f.sends.length, 0);
        assert.deepEqual(f.calls, [
          "session.events",
          "session.events",
          ...(via === "voice" ? ["voice.transcribe"] : []),
        ]);

        f.select(reloaded!.id);
        await f.api("/messages", { text: "恢复发送" });
        await back.next((frame) => frame.type === "assistant_item" && frame.item.action?.state === "pending");
        const fresh = (await f.card())!;
        assert.notEqual(fresh.id, draft.id);
        assert.notEqual(fresh.delivery?.requestId, draft.delivery?.requestId);
        await f.confirm(draft.id, 404);
        assert.equal(f.sends.length, 0);
        assert.equal((await f.confirm(fresh.id)).item?.action?.state, "done");
        assert.deepEqual(f.sends, [
          {
            agent: f.agent,
            session,
            after: replyId,
            requestId: fresh.delivery!.requestId,
            input: reply,
          },
        ]);
      },
    );
  }
}
