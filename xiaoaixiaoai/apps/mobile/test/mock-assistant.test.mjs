import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import { grantTarget } from "../../../packages/protocol/src/index.ts";

// Use the real in-memory demo fixtures with a phone-store stub and virtual timers.
const modules = {
  "@xiaoaixiaoai/protocol": new URL("../../../packages/protocol/src/index.ts", import.meta.url).href,
  "./store": "data:text/javascript,export const useLive = { setState() {} }",
  "./ansi": new URL("../src/lib/ansi.ts", import.meta.url).href,
};
const hooks = registerHooks({
  resolve(key, context, next) {
    return modules[key] ? { shortCircuit: true, url: modules[key] } : next(key, context);
  },
});
const { mockAssistant: demo, mockLink } = await import("../src/lib/mock.ts");
const { agentStatusLabel } = await import("../src/theme/agent-status.ts");
hooks.deregister();

test("the offline demo controls only the selected work version and never replays it on resume", () => {
  const before = demo.state();
  const [first, second] = before.works;
  assert.equal(first.state, "paused");
  const resume = { op: "resume", id: first.id, version: first.version };
  const opened = demo.work(resume).works[0];
  assert.equal(opened.state, "open");
  assert.equal(opened.version, first.version + 1);
  assert.throws(() => demo.work(resume), /已变化/);
  const takeover = demo.work({ ...resume, version: opened.version, op: "takeover" }).works[0];
  assert.equal(takeover.state, "taken");
  const after = demo.work({ ...resume, version: takeover.version, op: "cancel" });
  assert.equal(after.works[0].state, "cancelled");
  assert.deepEqual(after.works[1], second);
  assert.deepEqual(after.affairs, before.affairs);
  assert.deepEqual(after.items, before.items);
  assert.throws(() => demo.interrupt(), /没有正在处理/);
  demo.clear();
  assert.deepEqual(demo.state().works, []);
});

function fixture(t) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval"] });
  const link = mockLink();
  t.after(() => link.close());
  demo.clear();
  const latest = () => demo.state().items.at(-1);
  const say = (text, via = "text") => {
    const before = demo.state().items.length;
    demo.say(text, via);
    t.mock.timers.tick(900);
    assert.equal(demo.state().items.length, before + 2);
    return latest();
  };
  const call = (method, params = {}, host = "") => {
    const response = link.call(host, method, params);
    t.mock.timers.tick(180);
    return response;
  };
  return { say, latest, call };
}

test("the status chip reports the turn evidence without converting it into task success", () => {
  const observation = { source: "codexDesktop", turnId: "one", startedAt: 10, at: 20 };
  const label = (status, phase, subagentsWorking = 0) =>
    agentStatusLabel({ status, observation: { ...observation, phase }, subagentsWorking });
  assert.equal(label("working", "running"), "运行中");
  assert.equal(label("blocked", "waiting", 1), "等待输入");
  assert.equal(label("done", "completed"), "本轮结束");
  assert.equal(label("done", "interrupted"), "本轮中断");
  assert.equal(label("idle", "interrupted"), "本轮中断");
  assert.equal(label("unknown", "unknown"), "运行状态未知");
  assert.equal(label("done", "completed", 1), "子 agent 工作中");
  assert.equal(label("working", "interrupted", 1), "子 agent 工作中");
  assert.equal(agentStatusLabel({ status: "blocked", errored: true }), "出错了");
  assert.equal(agentStatusLabel({ status: "done" }), "本轮结束");
});

test("mock desktop observations agree with the original turn and do not enable dispatch", async t => {
  const { call } = fixture(t);
  const { agents } = await call("agents.list");
  const agent = agents.find(a => a.observation?.source === "codexDesktop");
  const page = await call("session.events", { agent: agent.key }, agent.deviceId);
  assert.deepEqual(page.observation, agent.observation);
  assert.equal(page.events.at(-1).turnId, agent.observation.turnId);
  assert.equal(page.canSend, false);
  await assert.rejects(call("terminal.send", { agent: agent.key, text: "测试" }, agent.deviceId), /仅支持查看/);
  const list = await call("runtimeSessions.list", {}, agent.deviceId);
  const { id, sessions: [session] } = list.projects.find(p => p.runtime === "codex");
  const detail = await call("runtimeSessions.detail", {
    runtime: "codex", projectId: id, sessionId: session.id,
  }, agent.deviceId);
  assert.deepEqual(detail.session, session);
  assert.equal(detail.session.observation.phase, "running");
  assert.deepEqual(detail.messages.map(m => [m.role, m.turnId]), ["user", "user", "assistant"].map(role => [role, session.observation.turnId]));
  assert.equal(detail.messages.at(-1).phase, "commentary");
  assert.equal(detail.messages.at(-1).ts, session.observation.at);
  assert.equal(detail.session.canSend, false);
});

test("demo speech cannot use an invented section or a different body", t => {
  const { say } = fixture(t);
  const item = say("继续刚才的讨论。");
  assert.throws(() => demo.playback({ itemId: item.id, text: "已发。" }), /原消息/);
  assert.throws(() => demo.playback({ itemId: item.id, adviceVersion: "invented" }), /原消息/);
  assert.throws(() => demo.playback({ itemId: "missing" }), /原消息/);
});

test("the demo welcome is revoked by quiet time, pause and a memory correction", (t) => {
  fixture(t);
  const initial = demo.state().welcome;
  assert.equal(initial?.topic, "music");
  assert.deepEqual(Object.keys(initial).sort(), ["expiresAt", "topic"]);
  assert.equal(demo.manage({ op: "quiet", until: Date.now() + 60_000 }).welcome, undefined);
  assert.equal(demo.manage({ op: "quiet", until: 0 }).welcome.topic, "music");
  demo.setProfile({ autoMemory: false });
  assert.equal(demo.state().welcome, undefined);
  demo.setProfile({ autoMemory: true });
  const music = demo.memories().memories.find(m => m.slotKey === "favorite_pastime");
  demo.updateMemory(music.id, { content: "我不喜欢听歌了。" });
  assert.equal(demo.state().welcome, undefined);
  demo.updateMemory(music.id, { content: music.content });
  assert.equal(demo.state().welcome.topic, "music");
});

test("the demo never interprets a free-text or spoken instruction without Astra", (t) => {
  const { say } = fixture(t);
  const before = demo.state();
  assert.equal(before.ready, false);
  for (const phrase of ["十五分钟以后，给我留个喝水的小纸条", "接班博客平台 · 登录", "授权发布", "今天先别吵我", "看看项目",
    "爱弥斯，帮我关注 DSH 演示项目", "取消关注 dsh：预览打包", "发给 DSH 演示：修好没？八点叫我取件",
    "发给 DSH 演示：原样转发「进度？」明天提醒我", "给 DSH 演示：存档修好没，别跟他们说今晚去医院",
  ]) {
    for (const via of ["voice", "text"]) {
      const result = say(phrase, via);
      assert.match(result.text, /没有连接 Astra/);
      assert.equal(result.error, true);
      assert.equal(result.action, undefined);
      assert.equal(result.sources, undefined);
    }
  }
  const after = demo.state();
  for (const key of ["quietUntil", "grants", "projects", "affairs", "supervisions"])
    assert.deepEqual(after[key], before[key]);
  assert.throws(() => demo.compose(), /不能拟稿/);
  assert.throws(() => demo.prepareReply(), /不能拟稿/);
});

test("paired demo sessions remain usable while project changes invalidate the old version", async (t) => {
  const { call } = fixture(t);
  const link = demo.state().projects[0];
  const { agents } = await call("agents.list");
  const a = agents.find((row) => row.key === link.agent);
  const before = demo.state().grants.find(g => g.target.agent === a.key);
  assert.deepEqual(before.target, grantTarget(a, link));
  assert.equal(before.source, "pairing");
  assert.deepEqual(before.capabilities, ["read", "background", "notify", "follow"]);
  const state = demo.manage({ op: "unbind", agent: a.key, session: a.sessionKey, previous: link.updatedAt });
  const after = state.grants.find(g => g.target.agent === a.key);
  assert.notEqual(after.version, before.version);
  assert.deepEqual(after.capabilities, before.capabilities);
  assert.deepEqual(after.target, grantTarget(a));
  demo.manage({ op: "bind", ...link });
});

test("manual demo controls and DSH directory stay available without a model", async (t) => {
  const { call } = fixture(t);
  const before = demo.state();
  assert.ok(before.affairs.some(a => a.kind === "follow" && a.onCompletion && !a.dueAt));
  const state = demo.manage({ op: "create", kind: "reminder", text: "拿书", dueAt: Date.now() + 60000 });
  assert.equal(state.affairs.length, before.affairs.length + 1);
  assert.equal(state.affairs.at(-1).text, "拿书");
  const { agents } = await call("agents.list");
  const directory = await call("runtimeSessions.browse", { view: "projects" }, agents[0].deviceId);
  assert.ok(directory.projects.some((p) => p.title.includes("WSL")));
  const host = agents[0].deviceId;
  const search = await call("runtimeSessions.browse", { view: "sessions", search: "检查项目布局" }, host);
  assert.equal(search.entries.length, 1);
  const { project, session } = search.entries[0];
  const command = { runtime: "dsh", sessionId: session.id, projectId: project.id, input: "演示消息",
    requestId: "23456789-0123-4123-9123-123456789012" };
  assert.deepEqual(await call("runtimeSessions.send", command, host), { accepted: true, requestId: command.requestId });
  await assert.rejects(call("runtimeSessions.send", { ...command, projectId: "wrong" }, host), /未授权/);
});

test("memory deletion in the demo requires the version in the confirmation dialog", (t) => {
  fixture(t);
  const original = demo.memories();
  const item = original.memories[0];
  demo.updateMemory(item.id, { content: "已更新" });
  assert.throws(() => demo.deleteMemory(item.id, item.updatedAt));
  assert.throws(() => demo.clearMemories(original.version));
  assert.equal(demo.memories().total, original.total);
  const current = demo.memories();
  assert.equal(demo.clearMemories(current.version), current.total);
});
