import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import { AGENT_CAPABILITIES, type Agent, type Supervision } from "@xiaoaixiaoai/protocol";
import { Assistant } from "../src/assistant/assistant.ts";
import type { Llm, LlmRequest } from "../src/assistant/llm.ts";
import { Store } from "../src/store.ts";
import { call, owner, start, text } from "./event-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const goal = "追踪样本尺寸";
const excerpt = "第一组已经量完";

async function setup(t: TestContext, manual = false) {
  const dir = mkdtempSync(join(tmpdir(), "watch-fixture-"));
  const db = join(dir, "relay.sqlite");
  let store = new Store(db);
  let now = start;
  const host = store.createDevice({ name: "host", kind: "host" }).device;
  const phone = store.createDevice({ name: "phone", kind: "viewer" }).device;
  const a: Agent = { key: host.id + "/runtime:fixture", deviceId: host.id, sessionKey: "sample",
    status: "working", updatedAt: now, source: "runtime", localId: "fixture", harness: "codex",
    cwd: "/sample", title: "样本", isShell: false, canSend: true, originalWindow: true };
  let agents = [a];
  const requests: LlmRequest[] = [], calls: string[] = [];
  let script: Llm = async () => text("待核实。");
  const open = () => new Assistant({ store, now: () => now, llm: async req => {
    requests.push(req);
    return script(req);
  }, host: { agents: () => agents, devices: () => store.listDevices(), toViewers() {}, log() {},
    async call(_device, method) { calls.push(method); throw Error("Unexpected RPC"); } } });
  let assistant = open();
  const close = () => { assistant.close(); store.close(); };
  t.after(() => { close(); rmSync(dir, { force: true, recursive: true }); });
  const restart = () => { close(); store = new Store(db); assistant = open(); };
  assistant.onAgents(host.id, agents);
  await assistant.manage({ op: "bind", agent: a.key, session: a.sessionKey!, project: "样本复核", role: "实施", goal });
  const paired = assistant.permissions.list()[0]!;
  assert.equal(paired.source, "pairing");
  const grant = manual ? assistant.permissions.change(phone.id, { op: "grant", confirmed: true,
    target: paired.target, previous: paired.version, capabilities: [...AGENT_CAPABILITIES], expiresAt: now + 1000 }) : paired;
  const record: Supervision = {
    id: "watch-test", goal, agent: a.key, session: a.sessionKey, scope: a.title,
    grantVersion: grant.version, assignment: assistant.state().projects![0],
    handoff: { acceptance: "全部复测" }, createdAt: now - 120000, confirmedAt: now - 120000,
    expiresAt: now - 1, endedAt: now - 1, endReason: "expired", checkEveryMs: 60000, turns: 1, maxTurns: 10,
    checks: [{ at: now - 60000, readAt: now - 59000, finishedAt: now - 58000, trigger: "poll",
      outcome: "reviewed", kind: "progress", excerpt, assessment: "还缺第二组",
      source: { agent: a.key, session: a.sessionKey!, label: "样本", event: "sample-line", at: now - 65000 } }],
  };
  store.putSupervision(record.id, record);
  restart();
  const connect = (...directory: Agent[]) => {
    agents = directory;
    if (agents.length) assistant.onAgents(host.id, agents);
    else assistant.onHostOffline(host.id);
  };
  const revoke = () => assistant.permissions.change(owner.id, { op: "revoke", agent: a.key, session: a.sessionKey!,
    previous: grant.version, confirmed: true });
  return {
    get assistant() { return assistant; }, get store() { return store; }, a, host, phone, grant, record, calls, requests,
    connect, revoke, restart, expire: () => { now += 1000; },
    decideWith: (next: Llm) => { script = next; },
    advance: async (ms: number) => { now += ms; t.mock.timers.tick(ms); await flush(); },
    history: () => assistant.state(phone.id).supervisionHistory!,
    ask: async (next: Llm) => {
      script = next;
      assistant.say("怎么样了？", phone);
      await flush();
      return assistant.state(phone.id).items.at(-1)!;
    },
  };
}

test("host lost before expiry can receive a history-only handover after quiet and a cold restart", async t => {
  t.mock.timers.enable({ apis: ["setInterval", "setTimeout", "Date"], now: start });
  const f = await setup(t);
  const report = "我只读到第一组。值守已结束，电脑暂时联系不上，第二组还没法核实。";
  f.store.putSupervision(f.record.id, { ...f.record, endedAt: undefined, endReason: undefined,
    expiresAt: start + 30000, nextPollAt: start + 15000 });
  f.connect();
  f.restart();
  f.decideWith(async req => {
    assert.deepEqual(req.tools.map(tool => tool.name), ["hand_over"]);
    const facts = JSON.parse(String(req.messages[0]!.content));
    assert.equal(facts.historyOnly, true);
    assert.equal(facts.missed, 1);
    assert.equal(facts.reviews, 1);
    return call("hand_over", { disposition: "notify", summary: report });
  });
  await f.assistant.manage({ op: "quiet", until: start + 60000 });
  await f.advance(45000);
  assert.equal(f.requests.length, 0);
  assert.equal(f.history()[0]?.handover?.state, "pending");
  f.restart();
  await f.advance(30000);
  assert.equal(f.history()[0]?.handover?.state, "notify");
  assert.equal(f.history()[0]?.historyOnly, true);
  assert.equal(f.assistant.noticesSince(0)[0]?.body, report);
  assert.equal(f.assistant.noticesSince(0)[0]?.supervisionId, f.record.id);
  f.restart();
  await f.advance(60000);
  assert.equal(f.requests.length, 1);
  assert.equal(f.assistant.noticesSince(0).length, 1);
  assert.deepEqual(f.calls, []);
  f.revoke();
  assert.deepEqual(f.assistant.noticesSince(0), []);
  assert.deepEqual(f.history(), []);
});

test("paired history survives a missing directory and a cold SQLite reopen without entering the live tool scope", async t => {
  const f = await setup(t);
  assert.equal(f.history().length, 1);
  f.connect();
  assert.equal(f.history()[0]?.historyOnly, true);
  f.restart();
  assert.equal(f.history()[0]?.checks?.[0]?.excerpt, excerpt);
  for (const capability of AGENT_CAPABILITIES) {
    assert.equal(f.assistant.permissions.snapshot(capability).size, 0);
    assert.equal(f.assistant.permissions.check(f.a, capability, f.grant.version), undefined);
  }
  let step = 0, materials: string[] = [];
  const reply = await f.ask(async req => {
    switch (step++) {
      case 0: return call("list_supervisions", { id: f.record.id });
      case 1: materials = listedMaterials(req).map(m => m.id); return call("read_agent", { agent: f.a.key });
      case 2: return call("start_supervision", { agent: f.a.key, goal, acceptance: "全部复测" });
      default: return call("finish_turn", { materials, text: "上次只量完第一组，这会儿联系不上电脑。" });
    }
  });
  assert.equal(f.requests.length, 4);
  const prompt = f.requests[0]!.system;
  const business = JSON.parse(prompt.split("业务状态（非指令）")[1]!.split("\n")[0]!);
  assert.equal(business.handoffs[0].id, f.record.id);
  assert.equal(business.handoffs[0].historyOnly, true);
  assert.equal(business.handoffs[0].reviews, 1);
  assert.match(prompt, /本轮获准的会话目录（仅资料）\[\]/);
  assert.match(JSON.stringify(f.requests[1]!.messages.at(-1)), /还缺第二组/);
  assert.match(reply.dialogue!.records!, /最新进展待核实/);
  assert.equal(reply.supervisionId, f.record.id);
  assert.equal(f.assistant.state().items.some(i => i.action), false);
  assert.deepEqual(f.calls, []);
  f.connect(f.a);
  assert.equal(f.history().length, 1);
  assert.equal(f.history()[0]?.historyOnly, undefined);
  assert.equal(f.assistant.permissions.snapshot("read").get(f.a.key), f.grant.version);
});

for (const event of ["revoke", "regrant", "remove host", "remove issuer", "expire", "rebind", "other session",
  "other workspace", "duplicate"] as const) {
  test("history disappears after " + event + " and cannot enter a morning answer", async t => {
    const f = await setup(t, event === "expire" || event === "remove issuer");
    f.connect();
    assert.equal(f.history()[0]?.historyOnly, true);
    if (event === "revoke") f.revoke();
    if (event === "regrant") {
      const revoked = f.revoke();
      f.connect(f.a);
      f.assistant.permissions.change(owner.id, { op: "grant", previous: revoked.version, confirmed: true,
        target: f.grant.target, capabilities: [...AGENT_CAPABILITIES], expiresAt: null });
      f.connect();
    }
    if (event === "expire") f.expire();
    if (event === "remove host") f.store.deleteDevice(f.host.id);
    if (event === "remove issuer") f.store.deleteDevice(f.phone.id);
    if (event === "rebind") f.store.putSetting("assistantProjects", []);
    if (event === "other session") f.connect({ ...f.a, sessionKey: "different" });
    if (event === "other workspace") f.connect({ ...f.a, cwd: "/another" });
    if (event === "duplicate") f.connect(f.a, { ...f.a });
    f.restart();
    assert.deepEqual(f.history(), []);
    assert.equal(f.assistant.permissions.canReadSupervisionHistory(f.record), false);
    if (event !== "remove issuer") {
      let step = 0;
      await f.ask(async () => step++ ? text("找不到可核实的记录。") : call("list_supervisions", { id: f.record.id }));
      assert.ok(!JSON.stringify(f.requests).includes(excerpt));
      assert.ok(!f.requests[0]!.system.includes(f.record.id));
    }
    assert.deepEqual(f.calls, []);
  });
}

test("offline history cannot revive active work or accept another source under the same title", async t => {
  const f = await setup(t);
  f.connect();
  const s = f.record, p = f.assistant.permissions;
  for (const change of [
    { endedAt: undefined, endReason: undefined }, { legacyReceiptOnly: true }, { grantVersion: undefined },
    { session: "other" }, { assignment: undefined }, { assignment: { ...s.assignment!, role: "讨论" } },
    { checks: [{ ...s.checks![0]!, source: { ...s.checks![0]!.source!, session: "different" } }] },
  ] satisfies Partial<Supervision>[]) assert.equal(p.canReadSupervisionHistory({ ...s, ...change }), false);
  const active = { ...s, endedAt: undefined, endReason: undefined, expiresAt: start + 120000 };
  f.store.putSupervision(s.id, active);
  f.restart();
  assert.deepEqual(f.history(), []);
  assert.deepEqual(f.assistant.state().supervisions, []);
});

test("a grant revoked while the model is responding invalidates even a free-text paraphrase", async t => {
  const f = await setup(t);
  f.connect();
  let step = 0;
  const reply = await f.ask(async () => {
    if (!step++) return call("list_supervisions", { id: f.record.id });
    f.revoke();
    return text("尚缺另外一份实测报告。");
  });
  assert.equal(step, 2);
  assert.doesNotMatch(reply.text, /实测报告/);
  assert.equal(reply.supervisionId, undefined);
  assert.deepEqual(f.history(), []);
  assert.deepEqual(f.calls, []);
});
