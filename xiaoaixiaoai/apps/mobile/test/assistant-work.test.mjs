import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { currentWorkCommand, workOperations, workOverview, workRows } from "../src/lib/assistant-work.ts";
import { canDiscardDraft, viewerSends } from "../src/lib/assistant-sync.ts";

const work = { id: "scarf", title: "取围巾", details: ["明晚七点二十三分"], version: 2, state: "open", updatedAt: 100 };
const draft = { role: "assistant", id: "card", ts: 90, action: { id: "request", kind: "send", state: "pending" } };
const ask = { role: "user", id: "question", text: "等会再发", ts: 101 };
const snapshot = { items: [draft, ask], ready: true, voice: false, busy: false, reminders: [], works: [work] };

test("all controls bind the visible version and operate only on actionable work", () => {
  for (const [state, expected] of [
    ["open", ["pause", "takeover", "cancel"]],
    ["paused", ["resume", "takeover", "cancel"]],
    ["taken", ["resume", "cancel"]],
    ["cancelled", []],
    ["completed", []],
    ["legacy", []],
  ]) {
    assert.deepEqual(workOperations(state), expected);
    for (const op of ["resume", "pause", "takeover", "cancel"]) {
      const current = [{ ...work, state }];
      assert.equal(currentWorkCommand(current, { id: work.id, version: 2, op }), expected.includes(op));
      assert.equal(currentWorkCommand(current, { id: work.id, version: 1, op }), false);
      assert.equal(currentWorkCommand(current, { id: "other", version: 2, op }), false);
    }
  }
});

test("the progress view separates private conditions, drafts, historical work and delivery outcomes", () => {
  const invented = { id: "made-up", role: "assistant", text: "已发，对方刚回说马上处理。", replyOrigin: "conversation", steps: ["已发送"] };
  const n = { id: "notice", role: "notice", notice: { kind: "done", title: "好了" } };
  const closed = { ...work, state: "completed", id: "finished" };
  const unsettled = { ...draft, id: "unknown", action: { ...draft.action, state: "unknown" } };
  const held = { ...draft, id: "held", action: { ...draft.action, state: "cancelled", held: true } };
  const overview = workOverview([closed, work], [draft, held, invented, n, unsettled]);
  assert.deepEqual(overview.active, [work]);
  assert.deepEqual(overview.history, [closed]);
  assert.deepEqual(overview.drafts, [held, draft]);
  assert.deepEqual(overview.deliveries, [unsettled]);
  assert.equal(overview.label, "草稿待确认 1 · 草稿暂停 1 · 待核对 1 · 1 件委托");
  assert.equal(workOverview([closed], [invented, n]).label, "");
});

// Exercise the assistant store, exchange and reconciliation with an
// imperative store fixture and a private, in-memory REST peer.
const moduleUrl = s => "data:text/javascript," + encodeURIComponent(s);
const modules = {
  zustand: new URL("./helpers/imperative-store.mjs", import.meta.url).href,
  "@xiaoaixiaoai/protocol": new URL("../../../packages/protocol/src/index.ts", import.meta.url).href,
  "./store": moduleUrl(`
    let state = { server: "https://phone.example.com", deviceId: "phone" };
    let notify;
    export const useSettings = {
      getState: () => state, subscribe: (callback) => { notify = callback; },
      switchDevice: (deviceId) => { const prev = state; state = { ...state, deviceId }; notify(state, prev); },
    };
  `),
  "./auth": moduleUrl("export async function loadToken() { return null; }"),
  "./mock": moduleUrl("export const mockAssistant = { bind() {} }, isMockServer = () => false;"),
  ...Object.fromEntries(["response", "assistant-sync"].map(name =>
    ["./" + name, new URL("../src/lib/" + name + ".ts", import.meta.url).href])),
};
const hooks = registerHooks({
  resolve(specifier, context, next) {
    return modules[specifier] ? { shortCircuit: true, url: modules[specifier] } : next(specifier, context);
  },
});
const { useSettings } = await import(modules["./store"]);
const {
  applyAssistantState, controlWork, decideAction, discardExpiredDraft, editDraft, interruptQuestion,
  loadAssistant, onAssistantFrame, refreshDraftRecipients, useAssistant,
} = await import("../src/lib/assistant.ts");
const { currentSuggestions, draftSuggestion } = await import("../src/lib/draft-suggestion.ts");
hooks.deregister();

const flush = () => new Promise(resolve => setImmediate(resolve));
const get = useAssistant.getState;
const response = body => new Response(JSON.stringify(body));
const pause = { id: work.id, version: work.version, op: "pause" };

const origin = { device: "host", harness: "codex" };
const target = { ...origin, agent: "host/runtime:example", session: "live", binding: null };
const grant = { version: 2, target, capabilities: ["read"], expiresAt: null };
const expired = { ...draft, agentSessionKey: target.session, action: {
  ...draft.action, state: "expired", origin, device: origin.device, agent: target.agent, grantVersion: grant.version,
  delivery: { status: "unknown", requestId: "23456789-0123-4123-9123-123456789012" }, replyToEventId: "previous",
} };
const cancelled = { ...expired, action: { ...expired.action, state: "cancelled" } };
const renewed = { ...expired, action: { ...expired.action, state: "pending", id: "fresh" } };
const archive = { ...snapshot, items: [expired], discardableDrafts: [expired.action.id], grants: [grant] };
const push = item => onAssistantFrame({ type: "assistant_item", item });
const agent = { ...origin, key: target.agent, sessionKey: target.session, deviceId: origin.device };
const live = { link: "online", devices: { host: { online: true } }, agents: { host: [agent] } };

test("socket reports wait for the authorized snapshot, and reset or read failure clears stale progress", async t => {
  const reads = [];
  t.mock.method(globalThis, "fetch", () => new Promise((resolve, reject) => reads.push({ resolve, reject })));
  const report = { id: "notice-item", role: "notice", ts: 120, notice: {
    id: "notice", agent: target.agent, agentSessionKey: target.session, body: "可见范围内的进度",
  } };
  const allowed = { ...snapshot, items: [...snapshot.items, report], grants: [grant], projectDirectory: [target] };
  applyAssistantState(snapshot);
  push({ ...report, notice: { ...report.notice, body: "未核对的旧消息" } });
  assert.deepEqual(get().items, snapshot.items);
  await flush();
  reads.shift().resolve(response(allowed));
  await flush();
  assert.deepEqual(get().items, allowed.items);
  assert.equal(get().unread, 1);
  push(report);
  await flush();
  onAssistantFrame({ type: "assistant_reset" });
  assert.deepEqual(get().items, snapshot.items);
  assert.deepEqual(get().projectDirectory, []);
  assert.equal(get().grants, undefined);
  assert.equal(get().unread, 0);
  await flush();
  reads.shift().resolve(response(allowed));
  await flush();
  assert.deepEqual(get().items, snapshot.items);
  reads.shift().resolve(response(snapshot));
  await flush();
  push(report);
  await flush();
  reads.shift().resolve(response(snapshot));
  await flush();
  assert.deepEqual(get().items, snapshot.items);
  assert.equal(get().unread, 0);
  applyAssistantState(allowed);
  const pending = loadAssistant();
  await flush();
  reads.shift().reject(new Error("offline"));
  await pending;
  assert.deepEqual(get().items, snapshot.items);
  assert.equal(reads.length, 0);
});

test("the grant refresh deadline clears a report before the replacement read, including transit time", async t => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000 });
  const read = Promise.withResolvers();
  const peer = t.mock.method(globalThis, "fetch", () => read.promise);
  const n = { role: "notice", id: "announced", ts: 104, notice: { id: "published" } };
  applyAssistantState({ ...snapshot, items: [n], projectDirectory: [target], refreshAfter: 500 }, 800);
  t.mock.timers.tick(299);
  assert.deepEqual(get().items, [n]);
  t.mock.timers.tick(1);
  assert.deepEqual(get().items, []);
  assert.deepEqual(get().projectDirectory, []);
  await flush();
  assert.equal(peer.mock.callCount(), 1);
  read.resolve(response(snapshot));
  await flush();
  assert.deepEqual(get().items, snapshot.items);
  t.mock.timers.tick(10000);
  assert.equal(peer.mock.callCount(), 1);
});

test("changing session, status or project triggers a fresh directory, a timestamp tick does not", async t => {
  const n = { role: "notice", id: "announced", ts: 104, notice: { id: "published", agent: target.agent } };
  const current = { ...snapshot, items: [n], grants: [grant], projectDirectory: [target] };
  applyAssistantState(current);
  const next = { ...snapshot, projectDirectory: [] };
  const peer = t.mock.method(globalThis, "fetch", async () => response(next));
  await refreshDraftRecipients(origin.device, [agent], [{ ...agent, updatedAt: 123 }]);
  assert.equal(peer.mock.callCount(), 0);
  const change = refreshDraftRecipients(origin.device, [agent], [{ ...agent, sessionKey: "new" }]);
  assert.deepEqual(get().projectDirectory, []);
  assert.deepEqual(get().items, []);
  await change;
  assert.deepEqual(get().items, snapshot.items);
  await refreshDraftRecipients(origin.device, [agent], [{ ...agent, status: "working" }]);
  await refreshDraftRecipients(origin.device, [agent], [{ ...agent, where: "new" }]);
  await refreshDraftRecipients(origin.device, [], [agent]);
  assert.equal(peer.mock.callCount(), 4);
});

const reference = { id: "tip", role: "assistant", ts: 80, text: "已暂停。\n建议一，建议二。",
  dialogue: { version: "revision", deviceId: "phone", purpose: "discussion", start: 5 } };
const marker = { itemId: renewed.id, actionId: renewed.action.id, requestId: renewed.action.delivery.requestId };
const source = { deviceId: "phone", replyId: reference.id, version: reference.dialogue.version,
  start: reference.text.indexOf("建议二"), text: "建议二", option: 2, expiresAt: 500,
  grantVersions: [{ agent: target.agent, version: grant.version }] };
const projected = { ...snapshot, items: [reference, renewed], visibleSends: [renewed.action.id],
  grants: [grant], draftSuggestions: [{ ...marker, source }] };

test("an attached second choice uses its own offsets and cannot select a nearby receipt", () => {
  const text = "建议一，建议二。";
  const reply = { ...reference, text: "已暂停。\n可以单独念。",
    dialogue: { ...reference.dialogue, passage: { text } } };
  const shown = patch => currentSuggestions({ ...projected, items: [reply, renewed],
    draftSuggestions: [{ ...marker, source: { ...source, section: "passage", start: text.indexOf("建议二"), ...patch } }] },
    "phone")[0]?.source;
  assert.equal(shown({}).text, "建议二");
  for (const patch of [{ section: undefined }, { section: "reply" }, { start: 0, text: "已暂停。" },
    { start: source.start }, { version: "old" }]) assert.equal(shown(patch), undefined);
});

test("an excerpt belongs only to one device, pending version, request and original passage", () => {
  const expected = { text: "建议二", option: 2, expiresAt: 500 };
  const view = (state = projected, device = "phone") => draftSuggestion(state, renewed, live, device, 99);
  assert.deepEqual(view(), expected);
  assert.deepEqual(view({ ...projected, items: [renewed] }), expected); // authorized lookup beyond the current page
  assert.equal(view(projected, "tablet").text, undefined);
  assert.deepEqual(currentSuggestions(projected, "tablet"), [marker]);
  assert.equal(draftSuggestion(projected, { ...renewed }, live, "phone", 99), undefined);
  assert.equal(draftSuggestion(projected, renewed, live, "phone", 500).text, undefined);
  assert.equal(draftSuggestion(projected, renewed, { ...live, link: "offline" }, "phone", 99).text, undefined);
  for (const patch of [
    { itemId: "different" }, { actionId: "old" }, { requestId: "new" },
  ]) assert.equal(view({ ...projected, draftSuggestions: [{ ...marker, source, ...patch }] }), undefined);
  for (const patch of [
    { held: true }, { state: "cancelled" }, { state: "expired" }, { doneAt: 1 }, { supervisionId: "other" },
    { delivery: { ...renewed.action.delivery, originalId: "observed" } },
  ]) {
    const item = { ...renewed, action: { ...renewed.action, ...patch } };
    const s = { ...projected, items: [reference, item] };
    assert.deepEqual(currentSuggestions(s, "phone"), []);
    assert.equal(draftSuggestion(s, item, live, "phone", 99), undefined);
  }
  for (const patch of [
    { version: "old" }, { start: 0, text: "已暂停。" }, { text: "建议一" }, { option: 0 }, { start: -1 },
    { grantVersions: undefined }, { grantVersions: [] }, { grantVersions: [{ agent: target.agent, version: 3 }] },
  ]) {
    const s = { ...projected, draftSuggestions: [{ ...marker, source: { ...source, ...patch } }] };
    assert.deepEqual(currentSuggestions(s, "phone"), [marker]);
    assert.equal(view(s).text, undefined);
  }
  const corrected = { ...reference, dialogue: { ...reference.dialogue, excluded: true } };
  const indirect = { ...corrected, id: "echo", dialogue: { ...corrected.dialogue, quotationOf: reference.id } };
  for (const items of [[corrected, renewed], [reference, indirect, renewed]]) {
    assert.deepEqual(currentSuggestions({ ...projected, items }, "phone"), [marker]);
    assert.equal(view({ ...projected, items }).text, undefined);
  }
  assert.deepEqual(workOverview([], projected.items).deliveries, []);
});

test("a separate source going offline or changing session withdraws the text immediately", async t => {
  const second = { ...target, agent: "source/runtime:notes", device: "source" };
  const dependency = { ...grant, target: second, expiresAt: 300 };
  const session = { ...agent, deviceId: second.device, key: second.agent };
  const connected = { ...live, agents: { ...live.agents, source: [session] },
    devices: { ...live.devices, source: { online: true } } };
  const s = { ...projected, grants: [grant, dependency], draftSuggestions: [{ ...marker, source: {
    ...source, grantVersions: [...source.grantVersions, { agent: second.agent, version: dependency.version }],
  } }] };
  assert.equal(draftSuggestion(s, renewed, connected, "phone", 99).expiresAt, 300);
  assert.equal(draftSuggestion(s, renewed, connected, "phone", 300).text, undefined);
  assert.equal(draftSuggestion(s, renewed, live, "phone", 99).text, undefined);
  const regranted = { ...s, grants: [grant, { ...dependency, version: 3 }] };
  assert.deepEqual(currentSuggestions(regranted, "phone"), [marker]);
  const reads = [], missing = { ...projected, draftSuggestions: [] };
  t.mock.method(globalThis, "fetch", () => new Promise(resolve => reads.push(() => resolve(response(missing)))));
  applyAssistantState(s);
  const lost = refreshDraftRecipients("source", [session], []);
  assert.deepEqual(get().draftSuggestions, []);
  await flush();
  reads.shift()();
  await lost;
  applyAssistantState(s);
  const changed = refreshDraftRecipients("source", [session], [{ ...session, sessionKey: "replacement" }]);
  assert.deepEqual(get().draftSuggestions, []);
  await flush();
  reads.shift()();
  await changed;
  assert.equal(reads.length, 0);
});

test("a shared revision, reset and failed read cannot revive an old excerpt", async t => {
  const reads = [];
  t.mock.method(globalThis, "fetch", () => new Promise((resolve, reject) => reads.push({ resolve, reject })));
  applyAssistantState(projected);
  assert.deepEqual(get().draftSuggestions, projected.draftSuggestions);
  push({ ...reference, dialogue: { ...reference.dialogue, excluded: true } });
  assert.deepEqual(get().draftSuggestions, []);
  applyAssistantState(projected);
  push({ ...renewed, action: { ...renewed.action, id: "revision" } });
  assert.deepEqual(get().draftSuggestions, []);
  await flush();
  onAssistantFrame({ type: "assistant_reset" });
  await flush();
  reads.shift().resolve(response(projected));
  await flush();
  assert.equal(get().draftSuggestions, undefined);
  reads.shift().reject(new Error("disconnected"));
  await flush();
  assert.equal(get().draftSuggestions, undefined);
  assert.equal(reads.length, 0);
});

test("a shared card, stale permission or similar recipient cannot populate the private strip or list", () => {
  const held = { ...renewed, id: "other", action: { ...renewed.action, state: "cancelled", held: true, id: "held" } };
  const personal = { ...archive, items: [held, renewed], visibleSends: [renewed.action.id],
    grants: [{ ...grant, expiresAt: 100 }] };
  const view = viewerSends(personal, live, 99);
  assert.deepEqual(view, { available: true, items: [renewed], expiresAt: 100 });
  assert.equal(workOverview([], view.items).label, "草稿待确认 1");
  assert.deepEqual(workRows([], view.items).map(r => r.title ?? r.item), ["待确认的草稿", renewed]);
  for (const patch of [
    { visibleSends: undefined }, { visibleSends: [] }, { visibleSends: [expired.action.id] },
    { grants: [] }, { grants: undefined }, { grants: [{ ...grant, version: 3 }] },
    { grants: [{ ...grant, target: { ...target, session: "replacement" } }] },
    { grants: [{ ...grant, capabilities: ["notify"] }] },
    { items: [{ ...renewed, action: { ...renewed.action, supervisionId: "supervision" } }] },
    { items: [{ ...renewed, role: "user" }] },
  ]) assert.deepEqual(viewerSends({ ...personal, ...patch }, live, 99).items, []);
  for (const patch of [
    { link: "offline" }, { devices: {} }, { devices: { host: { online: false } } }, { agents: {} },
    ...[[agent, agent], [{ ...agent, sessionKey: "replacement" }], [{ ...agent, cwd: "/elsewhere" }],
      [{ ...agent, isShell: true }]].map(host => ({ agents: { host } })),
  ]) assert.deepEqual(viewerSends(personal, { ...live, ...patch }, 99).items, []);
  assert.deepEqual(viewerSends(personal, live, 100).items, []);
});

test("a shared edit hides just its card until private refresh, a late refresh cannot outlive reset", async t => {
  const other = { ...renewed, id: "other", action: { ...renewed.action, id: "second" } };
  const pending = { ...archive, items: [renewed, other], visibleSends: ["fresh", "second"] };
  const edit = { ...renewed, action: { ...renewed.action, id: "revision" } };
  const revised = { ...pending, items: [edit, other], visibleSends: ["revision", "second"] };
  const reads = [];
  const visible = () => viewerSends(get(), live).items;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    assert.equal(init.method, "GET");
    return new Promise(resolve => reads.push(s => resolve(response(s))));
  });
  applyAssistantState(pending);
  push(edit);
  assert.deepEqual(visible(), [other]);
  await flush();
  reads.shift()(revised);
  await flush();
  assert.deepEqual(visible(), [edit, other]);
  push({ ...edit, action: { ...edit.action, state: "unknown" } });
  assert.deepEqual(visible(), [other]);
  await flush();
  onAssistantFrame({ type: "assistant_reset" });
  assert.deepEqual(visible(), []);
  await flush();
  reads.shift()(revised);
  await flush();
  assert.deepEqual(visible(), []);
  reads.shift()({ ...revised, visibleSends: [], grants: [] });
  await flush();
  assert.deepEqual(visible(), []);
  assert.equal(reads.length, 0);
});

test("only a change of the original host and session's availability reloads the archived controls", async t => {
  const other = { ...agent, sessionKey: "other" };
  applyAssistantState({ ...archive, discardableDrafts: [] });
  const peer = t.mock.method(globalThis, "fetch", async () => response(archive));
  await refreshDraftRecipients("another", [], [agent]);
  await refreshDraftRecipients(origin.device, undefined, [other]);
  await refreshDraftRecipients(origin.device, [other], [agent, agent]);
  assert.equal(peer.mock.callCount(), 0);
  await refreshDraftRecipients(origin.device, [other], [agent]);
  assert.equal(canDiscardDraft(get(), get().items[0]), true);
  await refreshDraftRecipients(origin.device, [agent], [{ ...agent, status: "working", updatedAt: 99 }]);
  assert.equal(peer.mock.callCount(), 1);
  const transition = refreshDraftRecipients(origin.device, [agent], [{ ...agent, cwd: "/different" }]);
  assert.equal(canDiscardDraft(get(), get().items[0]), false);
  await transition;
  assert.equal(peer.mock.callCount(), 2);
});

test("only the explicit archive action can cancel, and a late read or socket cannot reverse its receipt", async t => {
  const calls = [];
  const read = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([init.method, new URL(url).pathname, init.body && JSON.parse(init.body)]);
    return init.method === "GET" ? read.promise : response({ item: cancelled });
  });
  applyAssistantState(archive);
  await assert.rejects(decideAction(expired.action.id, "confirm"), /已变化/);
  await assert.rejects(decideAction(expired.action.id, "cancel"), /已变化/);
  await assert.rejects(editDraft(expired.action.id, "新内容"), /已变化/);
  assert.deepEqual(calls, []);
  const stale = loadAssistant();
  await discardExpiredDraft(expired);
  assert.deepEqual(calls, [
    ["GET", "/v1/assistant", undefined], ["POST", "/v1/assistant/actions/request", { decision: "cancel" }],
  ]);
  assert.deepEqual(get().items, [cancelled]);
  read.resolve(response(archive));
  await stale;
  assert.deepEqual(get().discardableDrafts, []);
  push(expired);
  push(draft);
  assert.deepEqual(get().items, [cancelled]);
  assert.equal(canDiscardDraft(get(), get().items[0]), false);
  await assert.rejects(discardExpiredDraft(expired), /已变化/);
  assert.equal(calls.length, 2);
});

test("the same cancellation from the socket can precede its HTTP reply without a second tap", async t => {
  applyAssistantState(archive);
  const pending = Promise.withResolvers();
  const peer = t.mock.method(globalThis, "fetch", () => pending.promise);
  const first = discardExpiredDraft(expired);
  await flush();
  await assert.rejects(discardExpiredDraft(expired), /正在核对/);
  push(cancelled);
  pending.resolve(response({ item: cancelled }));
  await first;
  assert.deepEqual(get().items, [cancelled]);
  assert.equal(peer.mock.callCount(), 1);
});

test("a late cancel response cannot overwrite a renewal or restore the old confirmation", async t => {
  applyAssistantState(archive);
  const pending = Promise.withResolvers();
  let writes = 0;
  t.mock.method(globalThis, "fetch", (_url, init) => {
    if (init.method === "POST") { writes++; return pending.promise; }
    return response({ ...archive, items: [renewed], discardableDrafts: [] });
  });
  const first = discardExpiredDraft(expired);
  await flush();
  push(renewed);
  await flush();
  assert.deepEqual(get().items, [renewed]);
  pending.resolve(response({ item: cancelled }));
  await assert.rejects(first, /未能核实/);
  await flush();
  push(expired);
  await flush();
  assert.deepEqual(get().items, [renewed]);
  await assert.rejects(discardExpiredDraft(expired), /已变化/);
  assert.equal(writes, 1);
});

test("revocation immediately removes the archive control and invalidates an in-flight result", async t => {
  applyAssistantState(archive);
  const write = Promise.withResolvers();
  const read = Promise.withResolvers();
  const attempts = [];
  t.mock.method(globalThis, "fetch", (_url, init) => {
    attempts.push(init.method);
    return init.method === "GET" ? read.promise.then(() => response({ ...archive, discardableDrafts: [], grants: [] })) : write.promise;
  });
  const first = discardExpiredDraft(expired);
  await flush();
  onAssistantFrame({ type: "assistant_reset" });
  assert.equal(canDiscardDraft(get(), expired), false);
  await assert.rejects(discardExpiredDraft(expired), /已变化/);
  write.resolve(response({ item: cancelled }));
  await assert.rejects(first, /未能核实/);
  read.resolve();
  await flush();
  assert.equal(canDiscardDraft(get(), get().items[0]), false);
  assert.deepEqual(get().items, [expired]);
  assert.equal(attempts.filter(m => m === "POST").length, 1);
});

test("lost responses, refusal and wrong cards trigger only a refresh, never a fabricated success", async t => {
  const attempts = [];
  let answer;
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    attempts.push(init.method);
    if (init.method === "GET") return response(archive);
    return answer();
  });
  for (answer of [
    () => { throw new Error("connection lost"); },
    () => new Response(JSON.stringify({ error: { message: "没有可取消的原始草稿" } }), { status: 409 }),
    () => response({ item: expired }), () => response({ item: { ...cancelled, id: "other" } }),
    () => response({ item: { ...cancelled, action: { ...cancelled.action, id: "other" } } }),
    () => response({ item: { ...cancelled, action: { ...cancelled.action, held: true } } }),
    () => response({ item: { ...cancelled, action: { ...cancelled.action, grantVersion: 3 } } }),
    () => response({ item: { ...cancelled, action: { ...cancelled.action, delivery: { status: "accepted" } } } }),
  ]) {
    applyAssistantState(archive);
    await assert.rejects(discardExpiredDraft(expired), /先刷新核对|没有可取消|未能核实/);
    await flush();
    assert.deepEqual(get().items, [expired]);
    assert.deepEqual(attempts.splice(0), ["POST", "GET"]);
  }
});

test("a delayed pending frame cannot turn the authenticated expired version into a confirmation", async t => {
  applyAssistantState({ ...archive, items: [], discardableDrafts: [] });
  const read = Promise.withResolvers();
  t.mock.method(globalThis, "fetch", () => read.promise);
  const fetching = loadAssistant();
  await flush();
  push({ ...expired, action: { ...expired.action, state: "pending" } });
  read.resolve(response(archive));
  await fetching;
  assert.deepEqual(get().items, [expired]);
  assert.equal(canDiscardDraft(get(), get().items[0]), true);
  assert.deepEqual(workOverview(get().works, get().items).drafts, []);
});

test("the paired store submits only exact controls, suppresses stale taps and never infers an interrupt target", async t => {
  applyAssistantState(snapshot);
  const calls = [];
  const paused = { ...work, state: "paused", version: 3 };
  let active = { ...snapshot, works: [paused] };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push([new URL(url).pathname, init.body && JSON.parse(init.body)]);
    return response(active);
  });
  await controlWork({ ...pause, text: "untrusted", owner: "somebody-else" });
  assert.deepEqual(calls[0], ["/v1/assistant/work", pause]);
  assert.deepEqual(get().works, [paused]);
  await assert.rejects(controlWork(pause), /已变化/);
  await assert.rejects(interruptQuestion(ask.id), /已变化/);
  assert.equal(calls.length, 1);

  active = { ...active, busy: true, activeQuestion: ask.id };
  onAssistantFrame({ type: "assistant_busy", busy: true });
  assert.equal(get().activeQuestion, undefined);
  await flush();
  assert.equal(get().activeQuestion, ask.id);
  onAssistantFrame({ type: "assistant_busy", busy: true, label: "读取" });
  assert.equal(calls.length, 2);
  active = { ...active, busy: false, activeQuestion: undefined };
  await interruptQuestion(ask.id);
  assert.deepEqual(calls.at(-1), ["/v1/assistant/interrupt", { id: ask.id }]);
  assert.equal(get().activeQuestion, undefined);
  assert.deepEqual(get().works, [paused]);
  await assert.rejects(interruptQuestion(ask.id));
  assert.equal(calls.length, 3);
});

test("lost write response triggers a read only, revocation hides projected work before refresh", async t => {
  applyAssistantState(snapshot);
  const attempts = [];
  t.mock.method(globalThis, "fetch", async (_url, init) => {
    attempts.push(init.method);
    if (init.method === "POST") throw new Error("lost acknowledgement");
    return response({ ...snapshot, works: [] });
  });
  await assert.rejects(controlWork(pause), /先刷新核对/);
  await flush();
  assert.deepEqual(attempts, ["POST", "GET"]);
  assert.deepEqual(get().works, []);
  applyAssistantState({ ...snapshot, busy: true, activeQuestion: ask.id });
  onAssistantFrame({ type: "assistant_reset" });
  assert.equal(get().activeQuestion, undefined);
  assert.deepEqual(get().works, []);
  await flush();
  assert.deepEqual(get().works, []);
});

test("late reads cannot resurrect an interrupted turn or work from a previous pairing", async t => {
  const pending = [];
  t.mock.method(globalThis, "fetch", () => new Promise(resolve => pending.push(resolve)));
  applyAssistantState(snapshot);
  onAssistantFrame({ type: "assistant_busy", busy: true });
  await flush();
  onAssistantFrame({ type: "assistant_busy", busy: false });
  pending.shift()(response({ ...snapshot, busy: true, activeQuestion: ask.id }));
  await flush();
  assert.equal(get().activeQuestion, undefined);
  assert.equal(get().busy, false);
  pending.shift()(response(snapshot));
  await flush();
  const late = loadAssistant();
  await flush();
  useSettings.switchDevice("other");
  pending.shift()(response(snapshot));
  await late;
  assert.deepEqual(get().works, []);
  assert.deepEqual(get().items, []);
  assert.equal(get().activeQuestion, undefined);
});
