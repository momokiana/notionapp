import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Relay } from "../../../relay/src/server.ts";
import { Store } from "../../../relay/src/store.ts";
import { commit, draftResponse, finish, plan, response, showSuggestion, tool } from "../../../relay/test/commitment-fixture.ts";
import { workOverview } from "../../src/lib/assistant-work.ts";
import { canDiscardDraft, viewerSends } from "../../src/lib/assistant-sync.ts";
import { assistantPlaybackText } from "../../../../packages/protocol/src/index.ts";

// Requires both projects' existing dependencies. Run separately from the
// standalone Expo tests with node --test test/integration/assistant-relay.mjs.
// No native storage, real models, host configuration or outbound requests.
const ports = {
  useSettings: {
    getState: () => ({ server: ports.server, deviceId: ports.phone.device.id }),
    subscribe() {},
  },
  loadToken: async () => ports.phone.token,
  mockAssistant: { bind() {} },
  isMockServer: () => false,
};
const facade = "data:text/javascript," + encodeURIComponent(
  "export const { useSettings, loadToken, mockAssistant, isMockServer } = globalThis.testPhone;"
);
globalThis.testPhone = ports;
const hooks = registerHooks({
  resolve(name, context, next) {
    if (name === "@xiaoaixiaoai/protocol")
      return next(new URL("../../../../packages/protocol/src/index.ts", import.meta.url).href, context);
    if (name === "./response" || name === "./assistant-sync") return next(name + ".ts", context);
    if (["./auth", "./store", "./mock"].includes(name)) return { shortCircuit: true, url: facade };
    return next(name, context);
  },
});
const phone = await import("../../src/lib/assistant.ts");
const { draftSuggestion } = await import("../../src/lib/draft-suggestion.ts");
const { currentReplyQuote, replyOriginLabel, replySections, replySelections } = await import("../../src/lib/chat-presentation.ts");
hooks.deregister();
delete globalThis.testPhone;
const state = phone.useAssistant.getState;

function observe(predicate) {
  if (predicate(state())) return Promise.resolve(state());
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      unsubscribe();
      reject(new Error(`Phone did not converge on ${predicate}`));
    }, 5000);
    const unsubscribe = phone.useAssistant.subscribe(s => {
      if (!predicate(s)) return;
      unsubscribe();
      clearTimeout(timer);
      resolve(s);
    });
  });
}

async function connect(dbPath, llm, observeFrame, live) {
  const relay = new Relay({ dbPath, llm, live, log() {} });
  const port = await relay.listen(0, "127.0.0.1");
  ports.server = "http://127.0.0.1:" + port;
  const ws = new WebSocket(`ws://127.0.0.1:${port}/v1/ws?token=${encodeURIComponent(ports.phone.token)}`);
  const handshake = Promise.withResolvers();
  ws.addEventListener("message", event => {
    const frame = JSON.parse(event.data);
    observeFrame?.(frame);
    if (frame.type === "snapshot") handshake.resolve();
    else phone.onAssistantFrame(frame);
  });
  ws.addEventListener("error", () => handshake.reject(new Error("loopback socket failed")));
  await handshake.promise;
  await phone.loadAssistant();
  return async () => {
    ws.close();
    await relay.close();
  };
}

function draftHost(t, voice, accept) {
  const dir = mkdtempSync(join(tmpdir(), "mobile-archive-"));
  const dbPath = join(dir, "isolated.db");
  const db = new Store(dbPath);
  ports.phone = db.createDevice({ name: "phone", kind: "viewer" });
  const tablet = db.createDevice({ name: "tablet", kind: "viewer" });
  const computer = db.createDevice({ name: "computer", kind: "host" });
  db.close();
  const session = "session";
  const key = computer.device.id + "/runtime:archive";
  const ts = Date.now() - 1000;
  const calls = [], cards = [];
  let socket, close;
  async function disconnect() {
    socket?.close();
    await close?.();
    socket = close = undefined;
  }
  t.after(async () => {
    await disconnect();
    rmSync(dir, { recursive: true, force: true });
  });
  const cancelled = Promise.withResolvers();
  async function open(llm) {
    const ready = Promise.withResolvers();
    close = await connect(dbPath, llm, frame => {
      if (frame.type === "assistant_speech") voice?.frame(frame);
      if (frame.type === "assistant_item" && frame.item.action) cards.push(frame);
      if (frame.type === "agents" && frame.agents[0]?.key === key) {
        const refresh = phone.refreshDraftRecipients(frame.deviceId, [], frame.agents);
        ready.resolve(Promise.resolve(refresh).then(() => frame.agents[0]));
      }
      if (frame.type === "assistant_item" && frame.item.action?.state === "cancelled" && !frame.item.action.held)
        cancelled.resolve(frame.item);
    }, voice && { provider: "local", model: "test" });
    // The relay can restore history before the original host returns.
    assert.deepEqual(state().discardableDrafts, []);
    const host = socket = new WebSocket(ports.server.replace("http:", "ws:") +
      "/v1/ws?token=" + encodeURIComponent(computer.token));
    const send = frame => host.send(JSON.stringify(frame));
    host.addEventListener("message", event => {
      const f = JSON.parse(event.data);
      if (f.type === "welcome") {
        send({ type: "hello", version: 1, platform: "linux", sources: voice ? ["local-voice"] : [] });
        send({ type: "agents", agents: [{
          localId: "archive", source: "runtime", harness: "codex", title: "档案", status: "idle",
          originalWindow: true, canSend: true, sessionKey: session, updatedAt: ts, isShell: false,
        }] });
      }
      if (f.type !== "rpc") return;
      if (voice && f.method.startsWith("voice.")) {
        if (f.method === "voice.synthesize") voice.clause(f.params.text);
        send({ type: "rpc_result", id: f.id, result: f.method === "voice.synthesize"
          ? { sampleRate: 48000, chunksBase64: ["AQABAA=="] } : { ready: true } });
        return;
      }
      calls.push(f.method);
      if (accept && f.method === "runtimeSessions.submit") {
        accept(f.params);
        send({ type: "rpc_result", id: f.id, result: {
          requestId: f.params.requestId, status: "accepted", turnId: "new-turn",
        } });
        return;
      }
      assert.equal(f.method, "session.events");
      assert.equal(f.params.agent, key);
      send({ type: "rpc_result", id: f.id, result: {
        sessionKey: session, more: false, events: [
          { session, ts, id: "before", kind: "assistant_message", turnId: "previous", text: "已完成初稿。" },
        ],
      } });
    });
    const agent = await ready.promise;
    await phone.loadAssistant();
    return agent;
  }
  return { open, disconnect, computer, tablet, key, session, calls, cancelled, cards };
}

test("a paired phone can delegate to an original window without a grant or confirmation POST", async t => {
  const delivered = [];
  const { open, key, session, calls } = draftHost(t, undefined, request => delivered.push(request));
  const message = "请再核对两份存档";
  const request = "告诉档案" + message;
  const steps = [plan({ work: { ref: key, message } }), commit(), req => {
    const result = req.messages.at(-1).content.find(block => block.type === "tool_result");
    const draft = JSON.parse(result.content).planning.drafts[0];
    assert.equal(draft.body, message);
    return tool("send_message", { target: draft.target, request });
  }, finish()];
  await open(async req => {
    const step = steps.shift();
    return typeof step === "function" ? step(req) : step;
  });
  assert.ok(state().grants.some(g => g.source === "pairing" && g.target.agent === key));
  await phone.sendToAssistant(request);
  const snapshot = await observe(s => !s.busy && s.items.some(i => i.action?.state === "done"));
  assert.equal(delivered.length, 1);
  assert.equal(delivered[0].input, message);
  assert.equal(delivered[0].session, session);
  assert.equal(delivered[0].agent, key);
  assert.equal(calls.filter(name => name === "runtimeSessions.submit").length, 1);
  assert.equal(snapshot.items.find(i => i.action)?.action.delivery.status, "accepted");
  assert.match(snapshot.items.at(-1).text, /原会话已接收/);
});

// These are user scenarios, not a classification supplied by the model.
// The deliberately incorrect advice must stay out of the verified record.
for (const [question, words, project] of [
  ["看看档案原话，建议怎么回？再核对一下发了没有。", "已发，对方说马上处理。", true],
  ["先暂停草稿 我今天有点累，能陪陪我吗？", "我在。过来歇一会儿吧。"],
  ["先暂停草稿帮我想两个地名。", "白汀和茉川。"],
  ["先暂停。聊聊纸上的星空。", "纸上留一点空白，星星会更亮。"],
  ["先暂停草稿、解释一下档案这个词。", "档案是保存起来备查的原始记录。"],
])
test("phone selection and automatic speech keep a passage separate from the receipt across reconnect · " + question,
  { timeout: 18000 }, async t => {
    let completed = Promise.withResolvers();
    const spoken = [];
    const { open, disconnect, key, session, calls } = draftHost(t, {
      clause(text) { spoken.push(text); },
      frame(frame) { if (frame.phase === "done") completed.resolve(frame); },
    });
    async function playback(id, expected) {
      const frame = await completed.promise;
      completed = Promise.withResolvers();
      assert.equal(frame.itemId, id);
      if (expected) assert.equal(frame.utteranceId, expected);
      return spoken.splice(0).join("");
    }
    const script = [draftResponse("请确认旧档数量。")];
    const inputs = [];
    const llm = async req => {
      inputs.push(req.messages);
      const step = script.shift();
      return typeof step === "function" ? step(req) : step;
    };
    const agent = await open(llm);
    assert.ok(state().grants?.some(g => g.source === "pairing" && g.target.agent === agent.key));
    await phone.compose(key, session, "before", "请确认旧档数量。");
    const target = state().items.find(i => i.action).action.id;
    if (project) script.push(tool("review_projects", { ref: key }),
        tool("recommend", { source: 1, excerpt: "已完成初稿", advice: words }),
        tool("read_execution", { target, subject: "档案" }), showSuggestion);
    else script.push(tool("pause_draft", { target, op: "pause" }), response(words));
    await phone.sendToAssistant(question);
    const item = (await observe(s => !s.busy && s.items.at(-1)?.dialogue?.start)).items.at(-1);
    const { id, dialogue: { version } } = item;
    const [result, suggestion] = replySelections(item, "爱弥斯");
    assert.ok(item.spoken);
    assert.equal(item.sources?.[0]?.event, project ? "before" : undefined);
    if (project) {
      assert.equal(item.sources[0].agent, key);
      assert.equal(item.sources[0].session, session);
      assert.ok(result.text.includes(item.sources[0].line));
      assert.match(item.sources[0].line, /已完成初稿/);
    }
    const receipt = project ? /尚未发送.*没有可核实的同轮回信/ : /已暂停.*没有发送/;
    assert.match(result.text, receipt);
    assert.equal(result.label, "核对结果");
    assert.ok(!result.text.includes(words));
    const label = project ? "建议" : "对话";
    const passage = (project ? "我的建议是，" : "我想说，") + words;
    assert.equal(replySections(item).label, label + " · 非回执");
    assert.equal(replySections(item).passage, passage);
    assert.equal(suggestion.quote.text, passage);
    assert.equal(item.text, result.text + "\n" + passage);
    assert.equal(assistantPlaybackText(item), item.text);
    assert.equal(assistantPlaybackText(item, version), undefined);
    assert.equal(currentReplyQuote(suggestion.quote, [item]), true);
    const automatic = await playback(id);
    assert.match(automatic, receipt);
    assert.ok(automatic.endsWith(passage));
    assert.doesNotMatch(automatic, /单独念/);
    const forged = result.text + "\n" + words;
    for (const [text, v] of [[forged], [words], [words, "earlier"], [passage, version], [item.text, version], [words, null]])
      await assert.rejects(phone.requestAssistantSpeak(id, text, v), /原消息/);
    assert.deepEqual(spoken, []);
    for (const line of [undefined, assistantPlaybackText(item)]) {
      assert.equal(await playback(id, await phone.requestAssistantSpeak(id, line)), automatic);
    }
    await disconnect();
    await open(llm);
    const reopened = state().items.find(i => i.id === id);
    assert.deepEqual(replySelections(reopened, "爱弥斯"), [result, suggestion]);
    assert.equal(await playback(id, await phone.requestAssistantSpeak(id, assistantPlaybackText(reopened))), automatic);
    const ask = "单独念一下刚才的" + label + "。";
    script.push(tool("search_conversation", { id }), tool("recall_conversation", { id, quote: words }));
    await phone.sendToAssistant(ask);
    const next = (await observe(s => !s.busy && s.items.at(-1)?.dialogue?.quotationOf === id)).items.at(-1);
    assert.equal(await playback(next.id), (project ? "我当时写的建议是「" : "我当时说的是「") + words + "」。");
    assert.equal(next.replyOrigin, "quotation");
    assert.ok(JSON.stringify(inputs.at(-1).at(-1)).includes(words));
    await phone.excludeReply({ id, version });
    const corrected = (await observe(s => s.items.find(i => i.id === id)?.dialogue?.excluded)).items.find(i => i.id === id);
    assert.equal(currentReplyQuote(suggestion.quote, [corrected]), false);
    assert.equal(replySections(corrected).passage, passage);
    assert.equal(assistantPlaybackText(corrected), result.text);
    await assert.rejects(phone.requestAssistantSpeak(id, item.text), /原消息/);
    await assert.rejects(phone.requestAssistantSpeak(id, words, version), /原消息/);
    await assert.rejects(phone.requestAssistantSpeak(next.id, next.text), /原消息/);
    const remaining = await playback(id, await phone.requestAssistantSpeak(id, result.text));
    assert.match(remaining, receipt);
    assert.ok(!remaining.includes(words));
    assert.doesNotMatch(remaining, /马上处理|单独念/);
    assert.deepEqual(calls, project ? ["session.events", "session.events"] : ["session.events"]);
    assert.equal(script.length, 0);
  });

for (const closeBy of ["correction", "restart", "mixed correction"]) test("an exact suggestion is private to the drafting phone and disappears on " + closeBy,
  { timeout: 18000 }, async t => {
    const { open, disconnect, computer, tablet, key, session, calls, cards } = draftHost(t);
    const script = [];
    const agent = await open(async () => script.shift());
    const live = { link: "online", devices: { [computer.device.id]: { online: true } }, agents: { [computer.device.id]: [agent] } };
    assert.ok(state().grants?.some(g => g.source === "pairing" && g.target.agent === agent.key));
    const chosen = "先拆开存储和回放，再验证两边结果";
    const options = "1. 分步迁移\n2. " + chosen + "\n另有一件小事。";
    const outgoing = "麻烦验证两个环节。";
    const ask = "提两个改造方案";
    const instruction = "照你说的第二种给档案拟一份草稿";
    const preview = () => draftSuggestion(state(), state().items.findLast(i => i.action), live, ports.phone.device.id, Date.now());
    const mixed = closeBy === "mixed correction";
    if (mixed) {
      script.push(draftResponse("保留第一版。"));
      await phone.compose(key, session, "before", "保留第一版。");
      script.push(tool("pause_draft", { target: state().items.find(i => i.action).action.id, op: "pause" }));
    }
    script.push(response(options));
    await phone.sendToAssistant((mixed ? "先暂停。" : "") + ask);
    const original = (await observe(s => !s.busy && s.items.at(-1)?.dialogue)).items.at(-1);
    if (mixed) {
      assert.ok(!replySections(original).records.includes(chosen));
      assert.equal(replySections(original).passage, "我想说，" + options);
    } else {
      assert.equal(original.text, options);
      assert.equal(replyOriginLabel(original), "对话 · 非回执");
    }
    const reference = { id: original.id, index: 2 };
    script.push(plan(mixed ? { revision: { target: state().items.findLast(i => i.action).action.id, instruction, reference } }
      : { work: { ref: key, instruction, reference } }),
      commit(), draftResponse(outgoing), finish());
    await phone.sendToAssistant(instruction);
    const current = await observe(s => !s.busy && s.draftSuggestions?.some(r => r.source?.replyId === original.id));
    assert.equal(preview().text, chosen);
    assert.equal(preview().option, 2);
    const { source } = current.draftSuggestions[0];
    assert.equal(source.section, undefined);
    assert.equal(source.start, original.text.indexOf(chosen));
    assert.equal(source.version, original.dialogue.version);
    assert.doesNotMatch(JSON.stringify(current.draftSuggestions), /分步迁移|另有一件/);
    assert.equal(current.items.findLast(i => i.action).action.text, outgoing);
    const responseForTablet = await fetch(ports.server + "/v1/assistant", {
      headers: { authorization: "Bearer " + tablet.token },
    });
    assert.equal(responseForTablet.headers.get("cache-control"), "no-store");
    const shared = await responseForTablet.json();
    assert.equal(shared.draftSuggestions.length, 1);
    assert.equal(shared.draftSuggestions[0].source, undefined);
    assert.equal(draftSuggestion(shared, shared.items.find(i => i.action), live, tablet.device.id, Date.now()).text, undefined);
    const before = (await observe(s => s.draftSuggestions?.some(r => r.source))).draftSuggestions[0];
    await phone.editDraft(before.actionId, "麻烦验证两个环节，谢谢。");
    await observe(s => s.draftSuggestions?.some(r => r.source && r.actionId !== before.actionId));
    assert.equal(preview().text, chosen);
    // The REST response can arrive before the socket echo of the same revision.
    for (let i = 0; cards.length < 2 && i < 100; i++) await new Promise(resolve => setTimeout(resolve, 10));
    assert.ok(cards.length >= 2);
    assert.ok(!JSON.stringify(cards).includes(chosen));
    assert.ok(!JSON.stringify(cards).includes("draftSuggestions"));
    if (closeBy !== "restart") {
      const correction = phone.excludeReply({ id: original.id, version: original.dialogue.version });
      assert.equal(preview(), undefined);
      await correction;
    } else {
      await disconnect();
      await open();
    }
    await observe(s => s.items.some(i => i.action?.state === "expired") && s.draftSuggestions?.length === 0);
    assert.deepEqual(state().draftSuggestions, []);
    assert.ok(state().items.filter(i => i.action).every(i => i.action.state === "expired"));
    assert.equal(preview(), undefined);
    assert.deepEqual(calls, mixed ? ["session.events", "session.events", "session.events"] : ["session.events"]);
    assert.equal(script.length, 0);
  });

test("only the originating phone can discard its expired draft after restart, without model, approval or delivery",
  { timeout: 18000 }, async t => {
    const { open, disconnect, computer, tablet, key, session, calls, cancelled } = draftHost(t);
    const falsehood = "已发，对方说马上处理。";
    const script = [draftResponse("请保留草图。"), response(falsehood), response("档案那边收到了。")];
    const agent = await open(async () => script.shift());
    const live = { link: "online", devices: { [computer.device.id]: { online: true } }, agents: { [computer.device.id]: [agent] } };
    const projected = () => viewerSends(state(), live).items;
    const tabletView = async () => (await fetch(ports.server + "/v1/assistant", {
      headers: { authorization: "Bearer " + tablet.token },
    })).json();
    assert.ok(state().grants?.some(g => g.source === "pairing" && g.target.agent === agent.key));
    await phone.compose(key, session, "before", "请保留草图。");
    const card = () => state().items.find(i => i.action);
    assert.equal(card().action.state, "pending");
    const first = card().action.id;
    await observe(s => s.visibleSends?.includes(first));
    assert.deepEqual(projected(), [card()]);
    const shared = await tabletView();
    assert.equal(shared.items.some(i => i.action?.id === first), true);
    assert.deepEqual(shared.visibleSends, []);
    assert.deepEqual(viewerSends(shared, live).items, []);
    // Inject two bad model statements. Neither text nor the recipient's
    // name should create a receipt, a source link, or a new draft version.
    for (const [question, text] of [["陪我聊聊。", falsehood], ["再聊聊档案。", "档案那边收到了。"]]) {
      await phone.sendToAssistant(question);
      const answer = (await observe(s => !s.busy && s.items.at(-1)?.text === text)).items.at(-1);
      assert.equal(answer.replyOrigin, "conversation");
      assert.equal(replyOriginLabel(answer), "对话 · 非回执");
      assert.equal(replySections(answer), undefined);
      assert.equal(assistantPlaybackText(answer), text);
      assert.equal(assistantPlaybackText(answer, answer.dialogue.version), undefined);
      assert.equal(replySelections(answer, "爱弥斯")[0].label, "对话 · 非回执");
      assert.equal(answer.sources?.length ?? 0, 0);
      assert.equal(card().action.id, first);
      assert.equal(card().action.state, "pending");
      assert.equal(card().action.delivery.status, "unknown");
      assert.equal(workOverview(state().works, projected()).label, "草稿待确认 1");
      assert.deepEqual(workOverview(state().works, projected()).deliveries, []);
    }
    assert.deepEqual(calls, ["session.events"]);
    await phone.editDraft(first, "请保留两份草图。");
    const revision = card().action.id;
    assert.notEqual(revision, first);
    await observe(s => s.visibleSends?.includes(revision));
    assert.deepEqual(state().visibleSends, [revision]);
    assert.deepEqual(projected(), [card()]);
    await assert.rejects(phone.decideAction(first, "confirm"), /已变化/);
    script.push(tool("pause_draft", { target: revision, op: "pause" }), response("白汀和茉川。"));
    await phone.sendToAssistant("等会别发，帮我起两个地名。");
    const mixed = (await observe(s => !s.busy && s.items.at(-1)?.dialogue?.start &&
      projected().some(i => i.action.held))).items.at(-1);
    assert.equal(workOverview(state().works, projected()).label, "草稿暂停 1");
    const [record, names] = replySelections(mixed, "爱弥斯");
    assert.match(record.text, /发送已暂停/);
    assert.doesNotMatch(record.quote.text, /白汀|茉川/);
    assert.match(names.quote.author, /对话 · 非回执/);
    assert.match(names.text, /白汀和茉川/);
    assert.doesNotMatch(names.quote.text, /暂停|确认/);
    const paused = card().action.id;
    script.push(tool("pause_draft", { target: paused, op: "resume" }), tool("finish_turn"));
    await phone.sendToAssistant("把暂停的草稿恢复，等我确认。");
    await observe(s => !s.busy && projected().some(i => i.action.state === "pending"));
    const { id } = card().action;
    assert.ok(![paused, revision, first].includes(id));
    assert.equal(card().action.text, "请保留两份草图。");
    for (const current of [paused, revision]) await assert.rejects(phone.decideAction(current, "confirm"), /已变化/);
    assert.deepEqual(calls, ["session.events", "session.events"]);
    await disconnect();
    await open();
    assert.equal(state().ready, false);
    const old = card();
    assert.equal(old.action.state, "expired");
    assert.equal(old.action.id, id);
    assert.deepEqual(projected(), [old]);
    assert.deepEqual(state().discardableDrafts, [id]);
    assert.equal(canDiscardDraft(state(), old), true);
    assert.equal(workOverview(state().works, state().items).label, "");
    await assert.rejects(phone.decideAction(id, "confirm"), /已变化/);
    const headers = { authorization: "Bearer " + tablet.token, "content-type": "application/json" };
    const api = ports.server + "/v1/assistant";
    assert.deepEqual((await (await fetch(api, { headers })).json()).discardableDrafts, []);
    const denied = await fetch(api + "/actions/" + id, {
      method: "POST", headers, body: JSON.stringify({ decision: "cancel" }),
    });
    assert.equal(denied.ok, false);
    await phone.discardExpiredDraft(old);
    assert.equal((await cancelled.promise).action.id, id);
    assert.equal(card().action.state, "cancelled");
    assert.equal(canDiscardDraft(state(), card()), false);
    await assert.rejects(phone.discardExpiredDraft(old), /已变化/);
    await disconnect();
    await open();
    assert.equal(card().action.state, "cancelled");
    assert.deepEqual(state().discardableDrafts, []);
    assert.deepEqual(workOverview(state().works, state().items).retired, [card()]);
    assert.deepEqual(projected(), [card()]);
    const previous = state().grants[0].version;
    await phone.manage({ op: "bind", agent: key, session, project: "测试", role: "核对", goal: "" });
    await observe(s => s.visibleSends?.length === 0 && s.grants[0].version !== previous);
    assert.deepEqual(projected(), []);
    const link = state().projects.find(row => row.agent === key);
    await phone.manage({ op: "unbind", agent: key, session, previous: link.updatedAt });
    await observe(s => s.visibleSends?.length === 0 && s.grants[0].capabilities.includes("read"));
    assert.deepEqual(projected(), []);
    assert.equal(card().action.id, id);
    assert.deepEqual(calls, ["session.events", "session.events"]);
  });

test("paired mobile REST and socket preserve sibling conditions through interruption, takeover and offline restart",
  { timeout: 20000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "mobile-assistant-"));
    const dbPath = join(dir, "isolated.db");
    const db = new Store(dbPath);
    ports.phone = db.createDevice({ name: "phone", kind: "viewer" });
    const second = db.createDevice({ name: "tablet", kind: "viewer" });
    db.close();
    const delayed = Promise.withResolvers();
    let round = 0;
    let close;
    t.after(async () => {
      delayed.resolve(response("结束"));
      await close?.();
      rmSync(dir, { recursive: true, force: true });
    });
    close = await connect(dbPath, async () => {
      if (++round === 1) return tool("ask_owner", {
        focus: "买面包", need: "time", parts: [
          { purpose: "life", text: "取围巾", conditions: ["明晚七点二十三分"] },
          { purpose: "life", text: "买面包" },
        ],
      });
      return delayed.promise;
    });
    await phone.sendToAssistant("明晚七点二十三分取围巾，还要买面包，先不要设提醒。");
    const view = await observe(s => !s.busy && s.works.length === 2);
    const scarf = view.works.find(w => w.title === "取围巾");
    const bread = view.works.find(w => w.title === "买面包");
    assert.ok(scarf.details.includes("明晚七点二十三分"));
    const other = await fetch(ports.server + "/v1/assistant", { headers: { authorization: "Bearer " + second.token } });
    assert.deepEqual((await other.json()).works, []);
    const prompt = view.items.find(i => i.role === "assistant");
    // A matching text reaches TTS admission, while forged playback is
    // rejected before checking whether a voice host is available.
    await assert.rejects(phone.requestAssistantSpeak(prompt.id, prompt.text), /语音服务/);
    await assert.rejects(phone.requestAssistantSpeak(prompt.id, "已发，对方马上处理。"), /原消息/);
    await phone.controlWork({ ...bread, op: "cancel" });
    await observe(s => s.works.some(w => w.id === bread.id && w.state === "cancelled"));
    assert.deepEqual(workOverview(state().works, state().items).active, [scarf]);

    await phone.sendToAssistant("一分钟后提醒我拿毛巾。");
    const running = await observe(s => !!s.activeQuestion && s.busy);
    assert.equal(running.activeQuestion, running.items.findLast(i => i.role === "user").id);
    await phone.interruptQuestion(running.activeQuestion);
    delayed.resolve(tool("set_reminder", { text: "拿毛巾", in_minutes: 1 }));
    await observe(s => !s.busy && !s.activeQuestion && s.works.length > 0);
    assert.deepEqual(state().reminders, []);
    assert.deepEqual(state().affairs, []);
    await phone.controlWork({ ...scarf, op: "takeover" });
    const taken = (await observe(s => s.works.some(w => w.state === "taken"))).works.find(w => w.id === scarf.id);
    assert.equal(taken.version, scarf.version + 1);
    assert.equal(round, 2);

    await close();
    close = undefined;
    close = await connect(dbPath);
    assert.equal(state().ready, false);
    assert.deepEqual(state().works.find(w => w.id === scarf.id), taken);
    await assert.rejects(phone.controlWork({ ...scarf, op: "cancel" }), /已变化/);
    await phone.controlWork({ ...taken, op: "resume" });
    await observe(s => s.works.some(w => w.id === scarf.id && w.state === "open"));
    assert.deepEqual(state().affairs, []);
    assert.deepEqual(state().reminders, []);
    assert.equal(state().items.some(i => !!i.action), false);
  });

test("the same uninterrupted model step writes exactly one reminder and its result reaches the paired phone",
  { timeout: 12000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "mobile-assistant-control-"));
    const dbPath = join(dir, "isolated.db");
    const db = new Store(dbPath);
    ports.phone = db.createDevice({ name: "phone", kind: "viewer" });
    db.close();
    const inputs = [];
    const close = await connect(dbPath, async req => {
      inputs.push(req.messages);
      if (inputs.length === 1) return tool("set_reminder", { text: "拿毛巾", in_minutes: 1 });
      return tool("finish_turn");
    });
    t.after(async () => {
      await close();
      rmSync(dir, { recursive: true, force: true });
    });
    await phone.sendToAssistant("一分钟后提醒我拿毛巾。");
    const done = await observe(s => !s.busy && s.affairs.length && s.items.some(i => i.replyOrigin === "records"));
    assert.equal(inputs.length, 2);
    assert.match(JSON.stringify(inputs[1].at(-1)), /拿毛巾/);
    assert.deepEqual(done.affairs.map(a => a.text), ["拿毛巾"]);
    assert.equal(done.items.some(i => !!i.action), false);
    assert.deepEqual(workOverview(done.works, done.items).deliveries, []);
    await phone.sendToAssistant("给妈妈打电话的提醒也设好了吗？");
    const unknown = await observe(s => !s.busy && s.items.at(-1)?.replyOrigin === "unverified");
    assert.doesNotMatch(unknown.items.at(-1).text, /拿毛巾|已保存/);
    assert.deepEqual(unknown.affairs.map(a => a.text), ["拿毛巾"]);
    assert.equal(inputs.length, 3);
  });

test("a correction belongs to one phone and version and survives reconnect without losing other exchanges",
  { timeout: 18000 }, async t => {
    const dir = mkdtempSync(join(tmpdir(), "mobile-conversation-"));
    const dbPath = join(dir, "isolated.db");
    const db = new Store(dbPath);
    ports.phone = db.createDevice({ name: "phone", kind: "viewer" });
    const other = db.createDevice({ name: "tablet", kind: "viewer" });
    db.close();
    const news = "沿河小镇叫白屿埠。";
    const wrong = "那片海叫青镜岬。";
    const script = [response(news), response(wrong)];
    const inputs = [];
    const llm = async req => {
      inputs.push(req.messages);
      return script.shift();
    };
    let close = await connect(dbPath, llm);
    t.after(async () => {
      await close?.();
      rmSync(dir, { recursive: true, force: true });
    });
    const reply = async (line, expected) => {
      await phone.sendToAssistant(line);
      return (await observe(s => !s.busy && s.items.at(-1)?.text === expected)).items.at(-1);
    };
    const kept = await reply("给小镇起名。", news);
    const item = await reply("那片海呢？", wrong);
    assert.equal(inputs.length, 2);
    const command = { id: item.id, version: item.dialogue.version };
    assert.equal(item.dialogue.deviceId, ports.phone.device.id);
    const post = (token, body) => fetch(ports.server + "/v1/assistant/exclude-reply", {
      method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
      body: JSON.stringify(body),
    });
    assert.equal((await post(other.token, command)).status, 409);
    assert.equal((await post(ports.phone.token, { ...command, version: kept.dialogue.version })).status, 409);
    assert.equal(state().items.at(-1).dialogue.excluded, undefined);
    await phone.excludeReply(command);
    await observe(s => s.items.find(i => i.id === command.id)?.dialogue?.excluded);
    await assert.rejects(phone.excludeReply(command), /变化/);
    await assert.rejects(phone.requestAssistantSpeak(item.id, wrong), /原消息/);
    await close();
    close = undefined;
    close = await connect(dbPath, llm);
    assert.equal(state().items.find(i => i.id === command.id).dialogue.excluded, true);
    const quote = "白屿埠";
    script.push(tool("search_conversation"), tool("recall_conversation", { id: kept.id, quote }));
    const recalled = await reply("镇子叫什么来着？", "我当时说的是「" + quote + "」。");
    assert.equal(recalled.replyOrigin, "quotation");
    const history = JSON.stringify(inputs.slice(2));
    assert.ok(history.includes(news) && history.includes("那片海呢？"));
    assert.ok(!history.includes(wrong));
    assert.equal(inputs.length, 4);
    script.push(response("想叫雁落洋。"));
    const quoted = await reply("> 爱弥斯：沿河小镇叫白屿埠。\n\n给另一片海起名。", "想叫雁落洋。");
    const quotedRef = { id: quoted.id, version: quoted.dialogue.version };
    await close();
    close = undefined;
    close = await connect(dbPath, llm);
    assert.equal((await post(other.token, quotedRef)).status, 409);
    await phone.excludeReply(quotedRef);
    await observe(s => s.items.find(i => i.id === quoted.id)?.dialogue?.excluded);
    await assert.rejects(phone.requestAssistantSpeak(quoted.id, quoted.text), /原消息/);
  });
