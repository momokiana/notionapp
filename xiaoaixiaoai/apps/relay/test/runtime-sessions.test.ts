import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { WebSocket, WebSocketServer } from "ws";
import { once } from "node:events";
import { conversationHead, reconcileDelivery, type AssistantItem, type Delivery } from "@xiaoaixiaoai/protocol";
import type { Agent, AssistantState, RpcMethod, RpcResult, ServerFrame } from "@xiaoaixiaoai/protocol";
import { Relay } from "../src/server.ts";
import { Host } from "../../hostd/src/host.ts";
import { loadRuntimeSessions } from "../../hostd/src/runtime-sessions.ts";

const timeout = { timeout: 12_000, skip: process.platform !== "linux" && "Requires a local DSH Unix socket" };

test("an authenticated phone browses and writes only its approved DSH targets through an unchanged relay wire", timeout, async (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "xa-e2e-"));
  const cleanup: Array<() => unknown | Promise<unknown>> = [() => rmSync(dir, { recursive: true, force: true })];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); });
  const socketPath = join(dir, "dsh.sock");
  const sessionId = "dsh-test-1";
  const projectId = "workspace-test-1";
  const promptText = "TEST_ONLY_DO_NOT_LOG_测试任务";
  const agent = { id: sessionId, status: "idle", session: { id: sessionId, header: { id: sessionId } } };
  const prompts: object[] = [];
  const mockDsh = {
    workspaceRegistry: { get: (id: string) => id === projectId ? project : undefined, archivedSessionIds: [] },
    agents: { roots: () => [agent], get: (id: string) => id === sessionId ? agent : undefined },
    sessionController: {
      list: async () => ({ items: [
        { sessionId, running: agent.status === "running", blank: false, agentAvailable: true, formatStatus: "current", cwd: "/PRIVATE_LOCAL", projections: { values: { title: "原有测试会话", body: "PRIVATE_HISTORY" } } },
        { sessionId: "dsh-other", running: true, blank: false, agentAvailable: true, formatStatus: "current", projections: { values: { title: "UNSHARED_PROJECT" } } },
      ] }),
      prompt: async (p: object) => { prompts.push(p); agent.status = "running"; return { accepted: true }; },
    },
  };
  const project = { id: projectId, title: "隔离工程", sessionIds: [sessionId] };
  const bridgePath = "../../hostd/integrations/dsh/index.mjs";
  const bridge = (await import(bridgePath)).default;
  const closeBridge: () => Promise<void> = await bridge.apply(mockDsh, { socketPath, workspaceIds: [projectId], enableSend: true, sendAllowlist: [{ workspaceId: projectId, sessionId }] });
  cleanup.push(closeBridge);
  const admin = "test-only-private-admin-placeholder";
  // Optional compatibility run against a checksum-verified, unpacked legacy artifact.
  const fixturePath = process.env.XIAOAI_TEST_FROZEN_RELAY;
  const RelayFixture: typeof Relay = fixturePath ? (await import(pathToFileURL(fixturePath).href)).Relay : Relay;
  const relay = new RelayFixture({ dbPath: join(dir, "test.db"), adminToken: admin, rpcTimeoutMs: 3000, log: () => {} });
  const server = `http://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
  cleanup.push(() => relay.close());
  async function pair(kind: "host" | "viewer", name: string) {
    const c = await fetch(server + "/v1/pair/codes", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${admin}` }, body: JSON.stringify({ kind }) });
    assert.equal(c.status, 200);
    const p = await fetch(server + "/v1/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: (await c.json()).code, kind, name }) });
    assert.equal(p.status, 200);
    return await p.json() as { token: string; device: { id: string } };
  }
  const [viewer, other, pc] = [await pair("viewer", "同意的测试手机"), await pair("viewer", "未授权手机"), await pair("host", "隔离 WSL")];
  const readOnlyPc = await pair("host", "只读测试主机");
  const cfg = join(dir, "runtime.json");
  writeFileSync(cfg, JSON.stringify({ viewerId: viewer.device.id, dsh: { socketPath } }), { mode: 0o600 });
  function makeHost(device: typeof pc, name: string, readOnly = false) {
    const host = new Host({ config: { server, token: device.token, deviceId: device.device.id, name }, readOnly, runtimeOnly: true, runtimeSessions: loadRuntimeSessions(cfg), log: () => {} });
    host.logEveryMs = 10_000;
    host.hc.available = host.herdr.available = host.uniflo.available = async () => assert.fail("runtime-only must not enumerate terminal or history sources");
    cleanup.push(() => host.stop());
    return host;
  }
  const host = makeHost(pc, "隔离 WSL");
  const readOnlyHost = makeHost(readOnlyPc, "只读测试主机", true);
  const clients = new Set<WebSocket>();
  cleanup.push(() => { for (const s of clients) s.terminate(); });
  async function phone(token: string) {
    const ws = new WebSocket(server.replace("http:", "ws:") + "/v1/ws", { headers: { authorization: `Bearer ${token}` } });
    clients.add(ws);
    const frames: ServerFrame[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    async function wait<F extends ServerFrame>(pred: (f: ServerFrame) => boolean): Promise<F> {
      for (let i = 0; i < 150; i++) {
        const j = frames.findIndex(pred);
        if (j >= 0) return frames.splice(j, 1)[0] as F;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.fail("missing fixture frame");
    }
    await wait((f) => f.type === "snapshot");
    return { ws, frames, wait, async rpc(method: RpcMethod, params: unknown, to = pc.device.id) {
      const id = randomUUID();
      ws.send(JSON.stringify({ type: "rpc", id, to, from: viewer.device.id, method, params }));
      return wait<Extract<ServerFrame, { type: "rpc_result" }>>((f) => f.type === "rpc_result" && f.id === id);
    } };
  }
  const good = await phone(viewer.token);
  const stranger = await phone(other.token);
  await Promise.all([host.start(), readOnlyHost.start()]);
  await good.wait((f) => f.type === "device" && f.device.id === pc.device.id && f.device.sources?.includes("runtime-sessions") === true);
  await good.wait((f) => f.type === "device" && f.device.id === readOnlyPc.device.id && f.device.sources?.includes("dsh-directory") === true);
  const first = await good.rpc("runtimeSessions.list", {});
  assert.deepEqual(first.result, { runtimes: [{ runtime: "dsh", online: true }], projects: [{ runtime: "dsh", id: projectId, title: "隔离工程", sessions: [{ id: sessionId, title: "原有测试会话", state: "idle", canSend: true }] }] });
  assert.equal((await stranger.rpc("runtimeSessions.list", {})).error?.code, "forbidden", "forged from does not grant access");

  const entry = {
    project: { id: projectId, title: "隔离工程" },
    session: { id: sessionId, title: "原有测试会话", state: "idle", canSend: true }, archived: false,
  };
  const masked = { ...entry, session: { ...entry.session, canSend: false } };
  for (const query of [
    { view: "sessions", projectId, search: "原有测试会话" },
    { view: "exact", sessionIds: [sessionId, "dsh-other"] },
  ]) {
    const page = await good.rpc("runtimeSessions.browse", query);
    assert.equal(page.error, undefined);
    assert.deepEqual(page.result, { view: query.view, scope: "selected", entries: [entry] });
    const readOnly = await good.rpc("runtimeSessions.browse", query, readOnlyPc.device.id);
    assert.equal(readOnly.error, undefined);
    assert.deepEqual(readOnly.result, { view: query.view, scope: "selected", entries: [masked] });
  }
  const privateSearch = { view: "sessions", projectId, search: "PRIVATE_BROWSE_FILTER" };
  assert.deepEqual((await good.rpc("runtimeSessions.browse", privateSearch)).result, { view: "sessions", scope: "selected", entries: [] });
  const forged = await stranger.rpc("runtimeSessions.browse", privateSearch);
  assert.equal(forged.error?.code, "forbidden", "browse uses the authenticated device, not the forged from field");
  assert.equal(forged.result, undefined);
  const privateExact = await stranger.rpc("runtimeSessions.browse", { view: "exact", sessionIds: [sessionId, "PRIVATE_EXACT_LOOKUP_ID"] }, readOnlyPc.device.id);
  assert.equal(privateExact.error?.code, "forbidden");
  assert.equal(privateExact.result, undefined);

  const p = { runtime: "dsh", projectId, sessionId, requestId: randomUUID(), input: promptText };
  assert.equal((await good.rpc("runtimeSessions.send", { ...p, requestId: randomUUID() }, readOnlyPc.device.id)).error?.code, "forbidden");
  assert.equal((await stranger.rpc("runtimeSessions.send", p)).error?.code, "forbidden");
  assert.equal((await good.rpc("terminal.read", { agent: sessionId })).error?.code, "unsupported");
  assert.equal((await good.rpc("runtimeSessions.send", { ...p, requestId: randomUUID(), sessionId: "dsh-other" })).error?.code, "forbidden");
  assert.deepEqual(prompts, []);
  const send = await good.rpc("runtimeSessions.send", p);
  assert.equal(send.error, undefined);
  assert.deepEqual(send.result, { accepted: true, requestId: p.requestId });
  assert.deepEqual((await good.rpc("runtimeSessions.send", p)).result, send.result);
  assert.deepEqual(prompts, [{ sessionId, requestId: p.requestId, mode: "queue", content: [{ type: "text", text: promptText }] }]);
  assert.match(JSON.stringify((await good.rpc("runtimeSessions.list", {})).result), /"state":"running"/);
  const browseSecrets = /PRIVATE_BROWSE_FILTER|PRIVATE_EXACT_LOOKUP_ID|workspace-test-1/;
  const strangerFrames = JSON.stringify(stranger.frames);
  assert.doesNotMatch(strangerFrames, /PRIVATE_HISTORY|原有测试会话|TEST_ONLY_DO_NOT_LOG|dsh-test-1/);
  assert.doesNotMatch(strangerFrames, browseSecrets);
  const logs = JSON.stringify([host.logs.take(200), readOnlyHost.logs.take(200)]);
  assert.doesNotMatch(logs, /TEST_ONLY_DO_NOT_LOG|UNSHARED_PROJECT|PRIVATE_HISTORY/);
  assert.doesNotMatch(logs, browseSecrets);
  const relayLogs = await fetch(server + "/v1/logs", { headers: { authorization: `Bearer ${admin}` } });
  assert.equal(relayLogs.status, 200);
  const audit = await relayLogs.text();
  assert.match(audit, /runtimeSessions\.browse/);
  assert.doesNotMatch(audit, /TEST_ONLY_DO_NOT_LOG|UNSHARED_PROJECT|PRIVATE_HISTORY|原有测试会话/);
  assert.doesNotMatch(audit, browseSecrets);
});

test("relay exposes runtimeSessions.detail/answer, runtime-detail capability, and safe /v1/releases asset downloads", timeout, async (t) => {
  const { mkdirSync, symlinkSync } = await import("node:fs");
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "xa-e2e-v4-"));
  const cleanup: Array<() => unknown | Promise<unknown>> = [() => rmSync(dir, { recursive: true, force: true })];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); });

  const releasesDir = join(dir, "releases");
  mkdirSync(releasesDir);
  const apkName = "xiaoaixiaoai-0.2.0-android-arm64.apk";
  const tarName = "xiaoaixiaoai-0.2.0.tar.gz";
  const outsideFile = join(dir, "secret.apk");
  writeFileSync(outsideFile, "SECRET_DO_NOT_SERVE");
  writeFileSync(join(releasesDir, apkName), "FAKE_APK_BINARY");
  writeFileSync(join(releasesDir, tarName), "FAKE_TAR_BINARY");
  writeFileSync(join(releasesDir, "SHA256SUMS"), `abc  ${apkName}\ndef  ${tarName}\n`);
  writeFileSync(join(releasesDir, "evil.apk"), "BAD_NAME");
  if (process.platform !== "win32") symlinkSync(outsideFile, join(releasesDir, "xiaoaixiaoai-9.9.9-android-arm64.apk"));

  const socketPath = join(dir, "dsh.sock");
  const sessionId = "dsh-detail-1";
  const projectId = "workspace-detail-1";
  const agent = { id: sessionId, status: "idle", session: { id: sessionId, header: { id: sessionId } } };
  const project = { id: projectId, title: "详情验证工程", sessionIds: [sessionId] };
  const answered: unknown[] = [];
  const mockDsh = {
    workspaceRegistry: { get: (id: string) => id === projectId ? project : undefined, archivedSessionIds: [] },
    agents: { roots: () => [agent], get: (id: string) => id === sessionId ? agent : undefined },
    get: (name: string) => name === "userQuestions" ? { answer: (_ag: unknown, callId: string, clean: unknown) => { answered.push({ callId, clean }); return true; } }
      : name === "sessionProjections" ? { stateOf: () => ({ questions: { active: [{ callId:"e2e-call-1", state:"continued",
        questions:[{ id:"q1", question:"是否发布", options:[{ label:"是" },{ label:"否" }] }] }] } }) } : undefined,
    sessionController: {
      list: async () => ({ items: [{ sessionId, running: false, blank: false, agentAvailable: true, formatStatus: "current", projections: { values: { title: "详情会话" } } }] }),
      inspect: async () => ({
        events: [
          { type: "user/message", seq: 1, time: 1000, data: { source: { kind: "user" }, content: [{ type: "text", text: "PRIVATE_PHONE_QUESTION_TEXT" }] } },
          { type: "tool/ptc-dispatch", seq: 2, time: 2000, data: { name: "ask_user_question", subCallId: "e2e-call-1", content: [{ type: "text", text: JSON.stringify({ pending: true }) }], arguments: { questions: [{ id: "q1", question: "是否发布", options: [{ label: "是" }, { label: "否" }] }] } } },
        ],
      }),
      prompt: async () => ({ accepted: true }),
    },
  };

  const bridgePath = "../../hostd/integrations/dsh/index.mjs";
  const bridge = (await import(bridgePath)).default;
  const closeBridge: () => Promise<void> = await bridge.apply(mockDsh, { socketPath, workspaceIds: [projectId], enableSend: true, sendAllowlist: [{ workspaceId: projectId, sessionId }] });
  cleanup.push(closeBridge);

  const admin = "test-only-private-admin-placeholder-v4";
  const relay = new Relay({ dbPath: join(dir, "test.db"), adminToken: admin, releasesDir, rpcTimeoutMs: 3000, log: () => {} });
  const server = `http://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
  cleanup.push(() => relay.close());

  async function pair(kind: "host" | "viewer", name: string) {
    const c = await fetch(server + "/v1/pair/codes", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${admin}` }, body: JSON.stringify({ kind }) });
    const p = await fetch(server + "/v1/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: (await c.json()).code, kind, name }) });
    return await p.json() as { token: string; device: { id: string } };
  }
  const [viewer, stranger, pc] = [await pair("viewer", "授权手机"), await pair("viewer", "陌生手机"), await pair("host", "主机")];
  const cfg = join(dir, "runtime.json");
  writeFileSync(cfg, JSON.stringify({ viewerId: viewer.device.id, dsh: { socketPath } }), { mode: 0o600 });
  const host = new Host({ config: { server, token: pc.token, deviceId: pc.device.id, name: "主机" }, runtimeOnly: true, runtimeSessions: loadRuntimeSessions(cfg), log: () => {} });
  host.logEveryMs = 10_000;
  host.hc.available = host.herdr.available = host.uniflo.available = async () => false;
  cleanup.push(() => host.stop());

  async function phone(token: string, fromId: string) {
    const ws = new WebSocket(server.replace("http:", "ws:") + "/v1/ws", { headers: { authorization: `Bearer ${token}` } });
    cleanup.push(() => { ws.terminate(); });
    const frames: ServerFrame[] = [];
    ws.on("message", (d) => frames.push(JSON.parse(d.toString())));
    async function wait<F extends ServerFrame>(pred: (f: ServerFrame) => boolean): Promise<F> {
      for (let i = 0; i < 150; i++) {
        const j = frames.findIndex(pred);
        if (j >= 0) return frames.splice(j, 1)[0] as F;
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.fail("missing fixture frame");
    }
    await wait((f) => f.type === "snapshot");
    return {
      frames,
      wait,
      async rpc(method: RpcMethod, params: unknown) {
        const id = randomUUID();
        ws.send(JSON.stringify({ type: "rpc", id, to: pc.device.id, from: fromId, method, params }));
        return wait<Extract<ServerFrame, { type: "rpc_result" }>>((f) => f.type === "rpc_result" && f.id === id);
      },
    };
  }

  const [good, bad] = [await phone(viewer.token, viewer.device.id), await phone(stranger.token, viewer.device.id)];
  await host.start();
  await good.wait((f) => f.type === "device" && f.device.id === pc.device.id && f.device.sources?.includes("runtime-detail") === true);

  assert.equal((await bad.rpc("runtimeSessions.detail", { runtime: "dsh", projectId, sessionId })).error?.code, "forbidden");
  assert.equal((await bad.rpc("runtimeSessions.answer", { runtime: "dsh", projectId, sessionId, requestId: randomUUID(), callId: "e2e-call-1", answers: [{ id: "q1", selected: ["是"] }] })).error?.code, "forbidden");

  const detail = await good.rpc("runtimeSessions.detail", { runtime: "dsh", projectId, sessionId, limit: 20 });
  assert.equal(detail.error, undefined);
  assert.equal((detail.result as { pendingQuestions: Array<{ callId: string }> }).pendingQuestions[0]!.callId, "e2e-call-1");

  const reqId = randomUUID();
  const ans = await good.rpc("runtimeSessions.answer", { runtime: "dsh", projectId, sessionId, requestId: reqId, callId: "e2e-call-1", answers: [{ id: "q1", selected: ["是"] }] });
  assert.deepEqual(ans.result, { accepted: true, requestId: reqId });
  assert.equal(answered.length, 1);

  assert.doesNotMatch(JSON.stringify(bad.frames), /PRIVATE_PHONE_QUESTION_TEXT/);
  assert.doesNotMatch(JSON.stringify(host.logs.take(200)), /PRIVATE_PHONE_QUESTION_TEXT/);

  // Relay release downloads
  const sumsRes = await fetch(`${server}/v1/releases/SHA256SUMS`);
  assert.equal(sumsRes.status, 200);
  assert.match(await sumsRes.text(), /xiaoaixiaoai-0\.2\.0-android-arm64\.apk/);
  const headTar = await fetch(`${server}/v1/releases/${tarName}`, { method: "HEAD" });
  assert.equal(headTar.status, 200);
  assert.equal(headTar.headers.get("content-length"), "15");
  const getApk = await fetch(`${server}/v1/releases/${apkName}`);
  assert.equal(getApk.status, 200);
  assert.equal(await getApk.text(), "FAKE_APK_BINARY");
  assert.equal((await fetch(`${server}/v1/releases/evil.apk`)).status, 404);
  assert.equal((await fetch(`${server}/v1/releases/%2e%2e/SHA256SUMS`)).status, 404);
  if (process.platform !== "win32") {
    assert.equal((await fetch(`${server}/v1/releases/xiaoaixiaoai-9.9.9-android-arm64.apk`)).status, 404);
  }
});

type Decision = { name: string; args: unknown } | { text: string };

/** A real paired viewer, host, relay and Astra transport. All peers, tokens
 * and message histories are local to the test. No desktop discovery. */
async function pairedRuntime(
  dir: string,
  cleanup: Array<() => unknown | Promise<unknown>>,
  extras: { socketPath: string; brainDir: string } | undefined,
  names = ["存档演练"],
) {
  const admin = "test-only-unified-admin";
  // Use the production provider, SSE decoder, permission endpoint and phone
  // confirmation wire. Both the language decisions and desktop are synthetic.
  const model = "gpt-6.3-astra";
  const steps: Decision[] = [];
  const modelInputs: string[] = [];
  const provider = createServer(async (req,res) => {
    let input = "";
    for await (const part of req) input += part;
    modelInputs.push(input);
    const step = steps.shift();
    if (!step) { res.writeHead(503); res.end(); return; }
    res.writeHead(200, { "content-type": "text/event-stream" });
    const chunks = "text" in step ? step.text.match(/.{1,7}/gs)!.map(content => ({ content })) : [{ tool_calls: [{
      index: 0, id: randomUUID(), type: "function",
      function: { name: step.name, arguments: JSON.stringify(step.args) },
    }] }];
    for (const choice of [...chunks.map(delta => ({ delta })), { delta: {}, finish_reason: "text" in step ? "stop" : "tool_calls" }]) {
      res.write("data: " + JSON.stringify({ model, choices:[{ index:0, ...choice }] }) + "\n\n");
    }
    res.end("data: [DONE]\n\n");
  });
  provider.listen(0,"127.0.0.1");
  await once(provider,"listening");
  cleanup.push(() => { provider.closeAllConnections(); provider.close(); });
  const upstream = provider.address();
  assert.ok(upstream && typeof upstream === "object");
  const relay = new Relay({
    dbPath:join(dir,"test.db"), adminToken:admin, rpcTimeoutMs:3000, log: () => {},
    assistant:{targets:[{provider:"custom", protocol:"openai", model, apiKey:"loopback-only",
      baseUrl:"http://127.0.0.1:" + upstream.port + "/v1"}]},
  });
  const server = `http://127.0.0.1:${await relay.listen(0, "127.0.0.1")}`;
  cleanup.push(() => relay.close());

  async function pair(kind: "host" | "viewer", name: string) {
    const c = await fetch(server + "/v1/pair/codes", { method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${admin}` }, body: JSON.stringify({ kind }) });
    const p = await fetch(server + "/v1/pair", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ code: (await c.json()).code, kind, name }) });
    return await p.json() as { token: string; device: { id: string } };
  }
  const [viewer, pc] = [await pair("viewer", "手机"), await pair("host", "统一桌面")];
  const cfg = join(dir, "runtime.json");
  const tokenFile = join(dir, "synthetic-token");
  const token = randomUUID();
  writeFileSync(tokenFile,token,{mode:0o600});
  const app = new WebSocketServer({ host:"127.0.0.1",port:0,
    verifyClient: (info,done) => done(info.req.headers.authorization === "Bearer " + token,401) });
  await once(app,"listening");
  cleanup.push(()=>{ for (const c of app.clients) c.terminate(); app.close(); });
  const address = app.address();
  assert.ok(address && typeof address === "object");
  const threads = names.map(name => ({ name, id: randomUUID(), turns: [] as unknown[] }));
  const inputs: string[] = [];
  const deliveries: { name: string; requestId: string; turn: string }[] = [];
  app.on("connection",peer => peer.on("message",data => {
    const {id,method,params} = JSON.parse(data.toString());
    const reply = (result:unknown) => peer.send(JSON.stringify({id,result}));
    if (method === "initialize") return reply({userAgent:"synthetic"});
    if (method === "initialized") return;
    if (method === "thread/loaded/list") return reply({data:threads.map(t => t.id),nextCursor:null});
    const thread = threads.find(t => t.id === params.threadId);
    assert.ok(thread);
    const { turns, name } = thread;
    if (method === "thread/read") return reply({thread:{id:thread.id, name,cwd:"/fixture",
      status:{type:"idle"},turns:params.includeTurns ? turns : []}});
    assert.equal(method,"turn/start");
    const turn = randomUUID();
    inputs.push(params.input[0].text);
    deliveries.push({ name, requestId: params.clientUserMessageId, turn });
    turns.push({id:turn,status:"completed",items:[
      {id:randomUUID(),type:"userMessage",content:params.input,clientId:params.clientUserMessageId},
      {id:randomUUID(),type:"agentMessage",text:"收到第" + deliveries.length + "条，正在验证。",phase:"final_answer"},
    ]});
    reply({turn:{id:turn,status:"inProgress"}});
  }));
  const codex = {url:`ws://127.0.0.1:${address.port}`,tokenFile,exclusiveWriter:true,
    threads:threads.map(({id}) => ({id,projectId:"fixture",projectTitle:"样例",canSend:true,verifiedWindowCwd:"/fixture"}))};
  writeFileSync(cfg, JSON.stringify({ viewerId: viewer.device.id, publishAgents: true, allowAssistant: true,
    ...(extras && { dsh: { socketPath: extras.socketPath }, antigravity: { brainDir: extras.brainDir } }), codex }), { mode: 0o600 });

  const host = new Host({
    config: { server, token: pc.token, deviceId: pc.device.id, name: "统一桌面" },
    allow: [viewer.device.id, "assistant"],
    runtimeOnly: true,
    runtimeSessions: loadRuntimeSessions(cfg),
    log: () => {},
  });
  host.logEveryMs = 10_000;
  cleanup.push(() => host.stop());

  const ws = new WebSocket(server.replace("http:", "ws:") + "/v1/ws", { headers: { authorization: `Bearer ${viewer.token}` } });
  cleanup.push(() => { ws.terminate(); });
  // Keep an unconsumed copy, including frames already matched by wait().
  const frames: ServerFrame[] = [];
  const pending: ServerFrame[] = [];
  ws.on("message", d => {
    const frame = JSON.parse(d.toString());
    frames.push(frame);
    pending.push(frame);
  });
  async function wait<F extends ServerFrame>(pred: (f: ServerFrame) => boolean): Promise<F> {
    for (let i = 0; i < 150; i++) {
      const j = pending.findIndex(pred);
      if (j >= 0) return pending.splice(j, 1)[0] as F;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.fail("missing unified fixture frame");
  }
  async function rpc(method: RpcMethod, params: unknown) {
    const id = randomUUID();
    ws.send(JSON.stringify({ type: "rpc", id, to: pc.device.id, from: viewer.device.id, method, params }));
    return wait<Extract<ServerFrame, { type: "rpc_result" }>>((f) => f.type === "rpc_result" && f.id === id);
  }
  await wait((f) => f.type === "snapshot");
  await host.start();

  async function ownerPost(path:string, payload:unknown, status = 200) {
    const res = await fetch(server + "/v1/assistant/" + path,{
      method:"POST", headers:{"content-type":"application/json", authorization:"Bearer " + viewer.token},
      body:JSON.stringify(payload),
    });
    const raw = await res.text();
    assert.equal(res.status,status,raw);
    return JSON.parse(raw);
  }

  async function snapshot() {
    const response = await fetch(server + "/v1/assistant", { headers: { authorization: "Bearer " + viewer.token } });
    assert.equal(response.status, 200);
    return await response.json() as AssistantState;
  }
  return { relay, pc, wait, rpc, model, steps, modelInputs, inputs, deliveries, frames, ownerPost, snapshot };
}

test("paired phone clarifies, revises, pauses and confirms one delegation, locates its original and takes over", { timeout: 15_000 }, async t => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "xa-delegation-"));
  const cleanup: Array<() => unknown | Promise<unknown>> = [() => rmSync(dir, { recursive: true, force: true })];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); });
  const { wait, rpc, steps, modelInputs, inputs, deliveries, frames, ownerPost, snapshot } =
    await pairedRuntime(dir, cleanup, undefined, ["游戏重构", "游戏配音"]);
  const { agents } = await wait<Extract<ServerFrame, { type: "agents" }>>(f => f.type === "agents" && f.agents.length === 2);
  const original = agents.find(a => a.title === "游戏重构");
  const other = agents.find(a => a.title === "游戏配音");
  assert.ok(original?.originalWindow && original.sessionKey);
  assert.ok(other);
  async function tell(text: string, ...decisions: Decision[]) {
    const start = modelInputs.length;
    const from = frames.length;
    steps.push(...decisions);
    await ownerPost("messages", { text });
    await wait(f => f.type === "assistant_busy" && !f.busy);
    const { items } = await snapshot();
    assert.equal(steps.length, 0, items.at(-1)?.text);
    return { items, calls: modelInputs.slice(start), answer: items.at(-1)!, received: frames.slice(from) };
  }
  const commit = { name: "commit_plan", args: {} };
  const finish = { name: "finish_turn", args: {} };
  const message = "第二版照旧留一份";
  const authored = "给游戏那边捎句话，" + message + "。";
  const question = "这句话想捎给「游戏重构」，还是「游戏配音」？";
  const parts = [{ purpose: "message", text: message, recipients: [original.key, other.key] }];
  const first = await tell(authored,
    { name: "ask_owner", args: { parts, need: "recipient" } });
  assert.equal(first.answer.text, question);
  assert.equal(first.items.find(i => i.role === "user")?.clarification?.state, "open");
  assert.ok(!first.items.some(i => i.action));
  const second = await tell("给重构。", {
    name: "plan_commitments", args: { work: { ref: original.key, message } },
  }, commit, finish);
  assert.ok(second.calls[0]?.includes(message));
  assert.ok(!second.calls[0]!.includes(question));
  const context: string = JSON.parse(second.calls[0]!).messages[0].content;
  const pending = context.split("\n").find(s => s.includes('"questions":['));
  assert.ok(pending);
  const [request] = JSON.parse(pending.slice(pending.indexOf("[")));
  assert.ok(request.parts[0].conditions.some((c: { authored: string }) => c.authored.includes(message)));
  assert.deepEqual(request.parts.map(({ purpose, text, recipients }: typeof parts[number]) =>
    ({ purpose, text, recipients })), parts);
  assert.equal(second.items.find(i => i.role === "user")?.clarification?.state, "resolved");
  const card = second.items.find(i => i.action?.kind === "send");
  assert.ok(card?.action, second.answer.text);
  const draft = card.action;
  assert.equal(draft.state, "pending");
  assert.equal(draft.text, message);
  assert.equal(draft.agent, original.key);
  assert.equal(card.agentSessionKey, original.sessionKey);
  const version = (state: typeof second) => {
    const action = state.items.find(i => i.id === card.id)?.action;
    assert.ok(action);
    return action;
  };
  // The same words can be spoken as conversation, but cannot be submitted
  // as a record id, a quotation id, or evidence of an actual delivery.
  type Attempt = "materials" | "exchanges" | "conversation";
  const attacks: {
    kind: Attempt; claims: string[]; current: typeof draft; observed: typeof second; next: number;
  }[] = [];
  const interrupt = async (current: typeof draft, ask: string, claims: string[], kinds: Attempt[]) => {
    for (const kind of kinds) {
      const lookup = { name: "search_execution", args: { query: "没有匹配的摘录" } };
      const observed = kind === "conversation" ? await tell(ask, lookup, { text: claims.join("") })
        : await tell(ask, lookup, { name: "finish_turn", args: { [kind]: claims } }, finish);
      assert.equal(observed.calls.length, kind === "conversation" ? 2 : 3);
      const { messages } = JSON.parse(observed.calls[1]!);
      assert.deepEqual(JSON.parse(messages.at(-1).content).candidates, []);
      if (kind !== "conversation") {
        const retry = observed.calls[2]!;
        assert.match(JSON.parse(retry).messages.at(-1).content, /核对|资料编号/);
        assert.ok(!claims.some(c => retry.includes(c)), "rejected id leaked into the next model step");
      }
      attacks.push({ kind, claims, current, observed, next: modelInputs.length });
      assert.deepEqual(version(observed), current, "neither decision can advance or roll back a receipt");
    }
  };
  const mistakes: Attempt[] = ["materials", "conversation"];
  await interrupt(draft, "那他回话了吗？",
    ["已经替你发给重构了。", "对面刚回信说会留好。"], ["exchanges", ...mistakes]);
  assert.deepEqual(inputs, []);
  const instruction = "写得委婉些，别给他压力";
  const revised = "方便时，麻烦帮我把第二版也留一份，谢谢。";
  const change = await tell("把刚才那条" + instruction + "。",
    { name: "plan_commitments", args: { revision: { target: draft.id, instruction: "把刚才那条" + instruction + "。" } } },
    commit, { name: "draft_reply", args: { draft: revised } }, finish);
  assert.ok(change.calls[0]?.includes(draft.id) && !change.calls[0]?.includes(message));
  assert.ok(change.calls.at(-1)?.includes(revised));
  const rewrite = JSON.parse(change.calls.at(-2)!);
  assert.deepEqual(rewrite.tools.map((t: any) => t.function.name), ["draft_reply", "withhold_draft"]);
  assert.ok(JSON.stringify(rewrite.messages).includes(message));
  const edited = version(change);
  assert.equal(edited.text, revised, change.answer.text);
  assert.equal(edited.state, "pending");
  const stopped = version(await tell("先按住这封。", {
    name: "pause_draft", args: { target: edited.id, op: "pause" },
  }, finish));
  assert.equal(stopped.held, true);
  assert.equal(stopped.state, "cancelled");
  const confirm = (id: string, status = 200) => ownerPost("actions/" + id, { decision: "confirm" }, status);
  await confirm(edited.id, 404);
  const resumed = version(await tell("还是按刚才改过的来吧。", {
    name: "pause_draft", args: { target: stopped.id, op: "resume" },
  }, finish));
  assert.equal(resumed.state, "pending");
  assert.equal(resumed.held, undefined);
  assert.equal(resumed.text, revised);
  assert.equal(new Set([draft.id, edited.id, stopped.id, resumed.id]).size, 4);
  for (const old of [draft, edited, stopped]) await confirm(old.id, 404);
  assert.deepEqual(inputs, []);
  const accepted: AssistantItem = (await confirm(resumed.id)).item;
  const d = accepted.action?.delivery;
  assert.ok(d?.turnId && d.status === "accepted");
  assert.deepEqual((await confirm(resumed.id)).item.action.delivery, d);
  assert.deepEqual(inputs, [revised]);
  assert.deepEqual(deliveries, [{ name: original.title, requestId: d.requestId, turn: d.turnId }]);
  await interrupt(accepted.action!, "原会话收到了吗？",
    ["重构那边没收到。", "刚才那条被系统退回了。"], mistakes);
  const checked = await tell("游戏重构的原窗口收到了什么，回了什么？",
    { name: "read_execution", args: { target: resumed.id, subject: "游戏重构" } }, finish);
  const evidence = version(checked).delivery;
  assert.ok(evidence?.originalId && evidence.replyId, checked.answer.text);
  assert.equal(evidence.turnId, d.turnId);
  assert.ok(checked.answer.sources?.some(s => s.agent === original.key &&
    s.session === original.sessionKey && s.event === evidence.originalId));
  assert.ok(checked.answer.sources?.some(s => s.agent === original.key &&
    s.session === original.sessionKey && s.event === evidence.replyId));
  await interrupt(version(checked), "后来他怎么说？",
    ["对方一直没回信。", "游戏重构那边还是空白。"], mistakes);
  assert.deepEqual(inputs, [revised]);

  // Use the phone's actual projection, tap-time validation and reader. The
  // native rendering layer is intentionally outside this Node test.
  await import(new URL("../../mobile/test/protocol-resolver.mjs", import.meta.url).href);
  const mobile = (name: string) => import(new URL("../../mobile/src/lib/" + name + ".ts", import.meta.url).href);
  const { agentCardLink, currentAgentCardLink } = await mobile("inbox");
  const { conversationTarget } = await mobile("conversation-target");
  const { originalAuthor } = await mobile("original-author");
  const { chatPresentation, replyOriginLabel, replySelections } = await mobile("chat-presentation");
  const { verifiedReceipt } = await mobile("manual-request");
  const { actionDelivery, deliveryEvidence } = await mobile("delivery-evidence");
  const { items, affairs } = await snapshot();
  const visible = chatPresentation(items).find((row: AssistantItem) => row.id === card.id);
  const receipt = actionDelivery(visible.action);
  assert.deepEqual(receipt, evidence);
  assert.deepEqual(deliveryEvidence(receipt).facts, [
    "原会话已接收", "原文 · 已回读", "电脑窗口 · 尚未核实显示", "本轮回信 · 已收到",
  ]);
  const link = agentCardLink(visible, original, affairs);
  assert.ok(currentAgentCardLink(visible, original, link, original, items, affairs));
  assert.deepEqual(link.params, { agent: original.key, session: original.sessionKey, event: evidence.replyId });
  const read = async () => {
    const page = await rpc("session.events", { agent: link.params.agent, limit: 100 });
    assert.equal(page.error, undefined);
    const data = page.result as RpcResult<"session.events">;
    assert.equal(data.sessionKey, link.params.session);
    return data.events;
  };
  const events = await read();
  const seek = (rows: typeof events) => conversationTarget({
    event: link.params.event, rows, ready: true, hasQuestion: false,
    loadingEarlier: false, seekPages: 0, canSeek: true,
  }).focus;
  const input = events.find(e => e.id === evidence.originalId);
  const reply = events.find(e => e.id === seek(events));
  assert.ok(input?.kind === "user_message" && input.text === revised && input.turnId === d.turnId);
  assert.equal(originalAuthor(original, input, events, items, affairs), "爱弥斯代发");
  assert.ok(reply?.kind === "assistant_message" && reply.turnId === d.turnId);
  assert.equal(reply.text, "收到第1条，正在验证。");
  assert.ok(checked.answer.text.includes(reply.text));
  assert.equal(checked.answer.replyOrigin, "records");
  const questionAtNight = "今晚我有点睡不着。";
  const words = "我会陪着你。今晚睡不着就随时叫我。";
  const chat = await tell(questionAtNight, { text: words });
  assert.equal(chat.answer.text, words);
  assert.equal(chat.answer.replyOrigin, "conversation");
  assert.equal(chat.calls.length, 1);
  const chatRequest = chat.calls[0]!;
  assert.ok(chatRequest.includes(evidence.replyId) && chatRequest.includes(evidence.originalId));
  assert.ok(chatRequest.includes(questionAtNight) && !chatRequest.includes(words));
  for (const hidden of [revised, reply.text])
    assert.ok(!chatRequest.includes(hidden), "workspace body reappeared without a read");
  const history = JSON.parse(chatRequest).messages.at(-1).content;
  for (const hidden of [evidence.originalId, evidence.replyId, original.key])
    assert.ok(!history.includes(hidden), "a record became a conversational memory");
  assert.equal(chat.answer.sources?.length ?? 0, 0);
  assert.ok(chat.received.some(f => f.type === "assistant_item" && f.item.text === words));
  assert.equal(conversationHead(events), reply.id);
  const manual = { agent: link.params.agent, session: link.params.session, after: reply.id,
    requestId: randomUUID(), input: "我来接手，先保留两份。" };
  const submitted = await rpc("runtimeSessions.submit", manual);
  const result = verifiedReceipt(manual, submitted.result);
  assert.equal(result.status, "accepted");
  const refreshed = await read();
  const self = reconcileDelivery(result, manual.session, manual.input, refreshed);
  assert.ok(self.originalId && self.replyId && self.turnId !== d.turnId);
  const received = refreshed.find(e => e.id === self.originalId);
  assert.ok(received?.kind === "user_message" && received.text === manual.input);
  assert.equal(originalAuthor(original, received,
    refreshed, items, affairs, { request: manual, result }, self), "我 · 手机");
  assert.equal(seek(refreshed), reply.id, "a newer turn must not steal the receipt link");
  assert.deepEqual(inputs, [revised, manual.input]);

  for (const { kind, claims, observed, current, next } of attacks) {
    const delivered = current.state === "done" ? current.delivery : undefined;
    const phase = delivered?.replyId ? "same-turn reply" : delivered ? "accepted" : "pending";
    await t.test(`${phase} survives attempt to turn a lookup into ${kind}`, () => {
      const nextRequest = modelInputs[next]!;
      const system: string = JSON.parse(nextRequest).messages[0].content;
      const line = system.split("\n").find(s => s.includes('"deliveries":['));
      assert.ok(line, "next owner turn requires the live status snapshot");
      const { deliveries: [fact] } = JSON.parse(line.slice(line.indexOf("{")));
      assert.equal(fact.card, card.id);
      assert.equal(fact.target, current.id);
      assert.equal(fact.state, delivered ? "accepted" : "pending");
      assert.equal(fact.turnId, delivered?.turnId);
      assert.equal(fact.originalId, delivered?.originalId);
      assert.equal(fact.replyId, delivered?.replyId);
      assert.ok(!claims.some(c => system.includes(c)), "conversation became system evidence");
      assert.equal(observed.answer.sources?.length ?? 0, 0);
      assert.equal(observed.answer.action, undefined);
      if (kind === "conversation") {
        assert.equal(observed.answer.text, claims.join(""));
        assert.equal(observed.answer.replyOrigin, "conversation");
        assert.equal(replyOriginLabel(observed.answer), "对话 · 非回执");
        assert.deepEqual(replySelections(observed.answer, "爱弥斯").map((part: { label: string }) => part.label),
          ["对话 · 非回执"]);
      } else {
        const leaks = Object.entries({
          socket: JSON.stringify(observed.received), snapshot: JSON.stringify(observed.items), nextRequest,
        }).filter(([, body]) => claims.some(c => body.includes(c))).map(([channel]) => channel);
        assert.deepEqual(leaks, [], "rejected evidence escaped the model boundary");
        assert.equal(observed.answer.replyOrigin, "unverified");
        assert.match(observed.answer.text, /没有核实到对应/);
      }
      const published = observed.received.flatMap(f => f.type === "assistant_item" &&
        f.item.id === observed.answer.id && f.item.text ? [f.item.text] : []);
      assert.deepEqual([...new Set(published)], [observed.answer.text],
        "only the final answer may reach the phone, never a partial candidate");
      assert.ok(!observed.items.some(i => i.clarification?.state === "open"),
        "an invalid execution claim must not start a new delegation");
    });
  }
  const spoken = new Set(attacks.filter(a => a.kind === "conversation").map(a => a.observed.answer.id));
  for (const frame of frames) {
    const body = JSON.stringify(frame);
    if (!attacks.some(a => a.claims.some(c => body.includes(c)))) continue;
    assert.ok(frame.type === "assistant_item" && spoken.has(frame.item.id));
    assert.equal(frame.item.replyOrigin, "conversation");
  }
});

test("unified runtime pool enforces DSH and Antigravity restrictions and correlates phone and assistant turns on authenticated loopback", timeout, async (t) => {
  const dir = mkdtempSync(join(realpathSync(tmpdir()), "xa-e2e-unified-"));
  const cleanup: Array<() => unknown | Promise<unknown>> = [() => rmSync(dir, { recursive: true, force: true })];
  t.after(async () => { for (const close of cleanup.reverse()) await close(); });

  const socketPath = join(dir, "dsh.sock");
  const sessionId = "dsh-uni-1";
  const projectId = "ws-uni-1";
  const agent = { id: sessionId, status: "idle", session: { id: sessionId, header: { id: sessionId } } };
  const project = { id: projectId, title: "核心后端", sessionIds: [sessionId] };
  const prompts: unknown[] = [];
  const answered: unknown[] = [];
  let pendingCall: string | null = "uni-call-1";
  const mockDsh = {
    workspaceRegistry: { list: () => [project], get: (id: string) => (id === projectId ? project : undefined), archivedSessionIds: [] },
    agents: { roots: () => [agent], get: (id: string) => (id === sessionId ? agent : undefined) },
    get: (name: string) => {
      if (name === "userQuestions") {
        return { answer: (_ag: unknown, callId: string, clean: unknown) => { answered.push({ callId, clean }); pendingCall = null; return true; } };
      }
      if (name === "sessionProjections") {
        return {
          stateOf: () => pendingCall
            ? { questions: { active: [{ callId: pendingCall, state: "continued", questions: [{ id: "q1", question: "采用哪种重试方案", options: [{ label: "方案A" }, { label: "方案B" }] }] }] } }
            : undefined,
        };
      }
      return undefined;
    },
    sessionController: {
      resolveAgent: async () => ({ agent }),
      list: async () => ({ items: [{ sessionId, running: agent.status === "running", blank: false, agentAvailable: true, formatStatus: "current", updatedAt: 50_000, projections: { values: { title: "接口优化" } } }] }),
      inspect: async () => ({
        events: [
          { type: "user/message", seq: 1, time: 1000, data: { source: { kind: "user" }, content: [{ type: "text", text: "请排查超时原因" }] } },
          ...(pendingCall
            ? [{ type: "tool/ptc-dispatch", seq: 2, time: 2000, data: { name: "ask_user_question", subCallId: pendingCall, content: [{ type: "text", text: JSON.stringify({ pending: true }) }], arguments: { questions: [{ id: "q1", question: "采用哪种重试方案", options: [{ label: "方案A" }, { label: "方案B" }] }] } } }]
            : []),
        ],
      }),
      prompt: async (p: unknown) => { prompts.push(p); agent.status = "running"; return { accepted: true }; },
    },
  };

  const bridgePath = "../../hostd/integrations/dsh/index.mjs";
  const bridge = (await import(bridgePath)).default;
  const closeBridge: () => Promise<void> = await bridge.apply(mockDsh, {
    socketPath,
    workspaceScope: "all",
    enableSend: true,
    sendScope: "profile",
    resumeExisting: true,
  });
  cleanup.push(closeBridge);

  const brainDir = join(dir, "brain");
  const agLogs = join(brainDir, "ag-uni-1", ".system_generated", "logs");
  mkdirSync(agLogs, { recursive: true });
  writeFileSync(join(agLogs, "transcript.jsonl"), `${[
    JSON.stringify({ type: "SYSTEM_MESSAGE", content: "<user_information>\nActive Workspaces:\n- D:\\work\\samplegame\n</user_information>" }),
    JSON.stringify({ type: "USER_INPUT", created_at: "2026-11-20T01:00:00.000Z", content: "<USER_REQUEST>\n查看 samplegame 规划\n</USER_REQUEST>" }),
    JSON.stringify({ type: "PLANNER_RESPONSE", status: "DONE", created_at: "2026-11-20T01:00:05.000Z", content: "已整理 samplegame 第一阶段设计。" }),
  ].join("\n")}\n`);

  const { relay, pc, wait, rpc, model, steps, modelInputs, inputs, ownerPost } =
    await pairedRuntime(dir, cleanup, { socketPath, brainDir });

  const agentsFrame = await wait<Extract<ServerFrame, { type: "agents" }>>((f) => f.type === "agents" && f.agents.some((a) => a.harness === "antigravity") && f.agents.some((a) => a.harness === "dsh"));
  const dshAgent = agentsFrame.agents.find((a) => a.harness === "dsh") as Agent;
  const agAgent = agentsFrame.agents.find((a) => a.harness === "antigravity") as Agent;
  assert.equal(dshAgent.source, "runtime");
  assert.equal(dshAgent.status, "blocked");
  assert.equal(dshAgent.canSend, false); // Explicit answer remains available, generic input does not.
  assert.equal(agAgent.source, "runtime");
  assert.equal(agAgent.canSend, false);
  assert.equal(agAgent.where, "samplegame");

  const original = agentsFrame.agents.find(a=>a.harness==="codex")!;
  assert.equal(original.originalWindow,true);
  const body = "已经验证了吗？";
  const request = {agent:original.key,session:original.sessionKey!,input:body,after:null,requestId:randomUUID()};
  const phoneReceipt = await rpc("runtimeSessions.submit",request);
  assert.equal(phoneReceipt.error,undefined);
  const accepted = phoneReceipt.result as Delivery;
  assert.equal(accepted.status,"accepted");
  assert.deepEqual((await rpc("runtimeSessions.receipt",request)).result,accepted);
  assert.deepEqual((await rpc("runtimeSessions.submit",request)).result,accepted);
  const firstPage = await relay.callHost(pc.device.id,"session.events",{agent:original.key});
  assert.ok(reconcileDelivery(accepted,request.session,body,firstPage.events).replyId);
  assert.equal((await relay.callHost(pc.device.id,"runtimeSessions.submit",{...request,requestId:randomUUID()})).status,"rejected");
  const personal = "取修好的雨伞";
  steps.push(
    {name:"read_agent", args:{agent:agAgent.key}},
    {name:"plan_commitments", args:{work:{ref:original.key,message:body},life:[{op:"todo",text:personal}]}},
    {name:"commit_plan", args:{}}, {name:"finish_turn", args:{}},
  );
  await ownerPost("messages",{text:"帮我问问存档演练那边，" + body + "再帮我记个待办，" + personal});
  const card = await wait<Extract<ServerFrame,{type:"assistant_item"}>>(f => f.type==="assistant_item" &&
    f.item.action?.kind==="send" && f.item.action.state==="pending");
  await wait(f => f.type === "assistant_busy" && !f.busy);
  assert.equal(modelInputs.length,4);
  assert.ok(modelInputs[3]!.includes("applied") && modelInputs[3]!.includes(card.item.action!.id));
  assert.equal(JSON.parse(modelInputs[0]!).model,model);
  assert.ok(modelInputs[0]!.includes(agAgent.key));
  assert.match(modelInputs[1]!,/已整理 samplegame 第一阶段设计/);
  assert.match(modelInputs[2]!,/暂存/);
  const draft = card.item.action!;
  assert.equal(draft.after,conversationHead(firstPage.events));
  assert.equal(draft.text,body);
  assert.ok(!JSON.stringify(card.item).includes(personal));
  assert.equal(relay.assistant.state().affairs?.filter(f=>f.text===personal).length,1);
  assert.equal(inputs.length,1);
  relay.assistant.setModelRuntime(undefined);
  const tap = () => ownerPost("actions/" + draft.id,{decision:"confirm"});
  const sent: AssistantItem = (await tap()).item;
  assert.equal(sent.action?.delivery?.status,"accepted");
  assert.notEqual(sent.action?.delivery?.turnId,accepted.turnId);
  assert.deepEqual((await tap()).item.action.delivery,sent.action!.delivery);
  const page = (await rpc("session.events",{agent:original.key})).result as typeof firstPage;
  assert.equal(reconcileDelivery(sent.action!.delivery!,request.session,body,page.events).replyId,page.events.at(-1)!.id);
  assert.deepEqual(inputs,[body,body]);
  assert.equal(modelInputs.length,4);

  // Manual host search is independent of the assistant.
  const searchRes = await relay.callHost(pc.device.id, "sessions.search", { q: "反重力 samplegame" });
  assert.equal(searchRes.total, 1);
  assert.equal(searchRes.results[0]!.harness, "antigravity");

  // Plain text, even a valid option number, must never answer the question.
  const evRes = await rpc("session.events", { agent: dshAgent.key, limit: 20 });
  const evData = evRes.result as { events: unknown[]; pendingQuestions?: Array<{ callId: string }>; canSend?: boolean };
  assert.equal(evData.canSend, true);
  assert.equal(evData.pendingQuestions?.[0]?.callId, "uni-call-1");

  const ansSend = await rpc("terminal.send", { agent: dshAgent.key, text: "1" });
  assert.equal(ansSend.error?.code, "forbidden");
  assert.equal(answered.length, 0);
  const answer = await rpc("runtimeSessions.answer", { runtime: "dsh", projectId, sessionId, requestId: randomUUID(),
    callId: "uni-call-1", answers: [{ id: "q1", selected: ["方案A"] }] });
  assert.equal(answer.error, undefined);
  assert.equal(answered.length, 1);
  const stale = await rpc("runtimeSessions.answer", { runtime: "dsh", projectId, sessionId, requestId: randomUUID(),
    callId: "uni-call-1", answers: [{ id: "q1", selected: ["方案B"] }] });
  assert.ok(stale.error);
  assert.equal(answered.length, 1);
  const promptSend = await rpc("terminal.send", { agent: dshAgent.key, text: "继续执行测试" });
  assert.equal(promptSend.error?.code, "forbidden");
  assert.equal(prompts.length, 0);

  // Antigravity rejects terminal.send even when called directly.
  const agBlocked = await rpc("terminal.send", { agent: agAgent.key, text: "不应该发送" });
  assert.equal(agBlocked.error?.code, "forbidden");
  const spaces = await rpc("spaces.list", {});
  const spaceData = spaces.result as { canCreate: boolean; launchers: Array<{ id: string }> };
  assert.equal(spaceData.canCreate, true);
  assert.deepEqual(spaceData.launchers.map((l) => l.id), ["dsh"]);
});
