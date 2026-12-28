import assert from "node:assert/strict";
import test from "node:test";
import { projectFor, namedProject, sameConversation, validPage } from "../src/assistant/project-bindings.ts";
import { scopedAgent } from "../src/assistant/project-scope.ts";
import { workspace } from "./event-fixture.ts";

test("a binding persists without authority and uses the exact original assignment version", async (t) => {
  const f = workspace(t);
  await f.bind();
  const old = f.assistant.state().projects![0]!;
  f.restart();
  assert.equal(JSON.stringify(f.assistant.state().projects), JSON.stringify([old]));
  await assert.rejects(f.follow(), /权限/);
  assert.deepEqual(f.reads, []);
  const command = { op: "unbind" as const, agent: old.agent, session: old.session, previous: old.updatedAt };
  await f.bind(f.a, "改名");
  await assert.rejects(f.assistant.manage(command), /变化/);
  const link = f.assistant.state().projects![0]!;
  assert.ok(link.updatedAt > old.updatedAt);
  f.grant();
  assert.equal(f.assistant.permissions.check(f.a, "read") !== undefined, true);
  await f.assistant.manage({ ...command, previous: link.updatedAt });
  assert.equal(f.assistant.permissions.check(f.a, "read"), undefined);
  assert.deepEqual(f.assistant.state().projects, []);
});

test("project references resolve exact keys, names and roles without guessing a recipient", async (t) => {
  const f = workspace(t);
  await f.bind(); await f.bind(f.b);
  const links = f.assistant.state().projects!;
  const scope = { links, agents: f.agents };
  assert.equal(namedProject(links, "浮岛").length, 2);
  assert.equal(scopedAgent(scope, "浮岛/sample"), f.a);
  assert.equal(scopedAgent({ links: [], agents: [f.b] }, f.b.key), f.b);
  assert.throws(() => scopedAgent(scope, "浮"));
  assert.throws(() => scopedAgent(scope, "浮岛"));
  assert.throws(() => scopedAgent(scope, "请找浮岛的 sample"));
  const other = { ...f.a, cwd: "/work/replaced" };
  assert.equal(projectFor(links, other), undefined);
  assert.equal(sameConversation(f.a, other), false);
  assert.equal(validPage(f.a, f.a, { sessionKey: f.a.sessionKey!, events: f.pages.get(f.b.key)!, more: false }), false);
});

test("a grant or binding change during the initial manual follow read cannot commit a follow", async (t) => {
  const f = workspace(t);
  await f.bind();
  f.grant();
  f.hooks.onRead = async () => { f.revoke(); f.grant(); };
  await assert.rejects(f.follow(), /权限|变化/);
  f.hooks.onRead = () => f.bind(f.a, "改名");
  await assert.rejects(f.follow(), /权限|变化/);
  assert.deepEqual(f.reads, [f.a.key, f.a.key]);
  assert.deepEqual(f.assistant.state().affairs, []);
});

test("an older stored follow cannot acquire a new background grant by restart or manual resume", async (t) => {
  const f = workspace(t);
  f.store.putSetting("affairs", [{
    id: "legacy", agent: f.a.key, session: f.a.sessionKey, state: "waiting", text: "old", kind: "follow",
    createdAt: f.now - 10_000, anchor: "sample-reply",
  }]);
  f.grant();
  f.restart();
  await f.advance(1000);
  assert.equal(f.assistant.state().affairs?.[0]?.state, "paused");
  await assert.rejects(f.assistant.manage({ op: "resume", id: "legacy" }), /授权/);
  await f.assistant.manage({ op: "cancel", id: "legacy" });
  assert.deepEqual(f.reads, []);
  await f.follow();
  assert.deepEqual(f.reads, [f.a.key]);
});

test("a follow's pause, desktop takeover and reviewed resumption retain exact identity across restart", async (t) => {
  const f = workspace(t);
  f.grant();
  const { id, grantVersion } = await f.follow();
  await f.assistant.manage({ op: "pause", id });
  f.restart();
  await f.advance(1000);
  assert.deepEqual(f.reads, [f.a.key]);
  f.pages.get(f.a.key)!.push({
    kind: "user_message", session: f.a.sessionKey!, turnId: "new", id: "takeover", ts: f.now, text: "接手",
  });
  await f.assistant.manage({ op: "resume", id });
  await f.advance(1000);
  assert.equal(f.assistant.state().affairs?.[0]?.takeover, true);
  await f.assistant.manage({ op: "resume", id });
  const resumed = f.assistant.state().affairs![0]!;
  assert.equal(resumed.state, "waiting");
  assert.equal(resumed.anchor, "takeover");
  assert.equal(resumed.grantVersion, grantVersion);
  f.revoke(); f.grant();
  f.restart();
  await f.advance(1000);
  assert.equal(f.assistant.state().affairs?.[0]?.state, "paused");
  await assert.rejects(f.assistant.manage({ op: "resume", id }), /权限/);
  assert.deepEqual(f.reads, [f.a.key, f.a.key, f.a.key]);
});
