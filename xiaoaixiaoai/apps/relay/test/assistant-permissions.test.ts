import { DatabaseSync } from "node:sqlite";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import assert from "node:assert/strict";
import { WebSocket } from "ws";
import { grantTarget, type Agent, type PermissionCommand, type ProjectLink } from "@xiaoaixiaoai/protocol";
import { Permissions } from "../src/assistant/permissions.ts";
import { Store } from "../src/store.ts";
import { Relay } from "../src/server.ts";

function example(deviceId: string): Agent {
  return {
    deviceId, key: deviceId + "/hc:one", source: "hc", localId: "one", sessionKey: "demo:session",
    title: "synthetic-hidden-title", cwd: "/fixture", where: "one", harness: "codex",
    isShell: false, status: "idle", updatedAt: 12,
  };
}

function allow(a: Agent, link?: ProjectLink): Extract<PermissionCommand, { op: "grant" }> {
  return { op: "grant", target: grantTarget(a, link), capabilities: ["read"], confirmed: true,
    previous: null, expiresAt: null };
}

test("grants persist, remain independent, expire and cannot survive identity or assignment changes", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "synthetic-permissions-"));
  const path = join(dir, "example.db");
  let store = new Store(path);
  t.after(() => { store.close(); rmSync(dir, { recursive: true, force: true }); });
  const user = store.createDevice({ name: "sample viewer", kind: "viewer" }).device.id;
  const host = store.createDevice({ name: "sample host", kind: "host" }).device.id;
  const a = example(host);
  const link: ProjectLink = { ...grantTarget(a), title: "fixture", project: "alpha", role: "one", goal: "", updatedAt: 7 };
  store.putSetting("assistantProjects", [link]);
  let now = 100;
  let agents = [a];
  let p = new Permissions(store, () => agents, () => now);
  assert.equal(p.owner(undefined), false);
  assert.equal(p.owner(host), false);
  assert.equal(p.owner(user), true);
  const cmd = { ...allow(a, link), expiresAt: 102 };
  assert.equal(p.list().length, 0);
  assert.equal(p.check(a, "read"), undefined);
  assert.throws(() => p.change(host, cmd));
  assert.throws(() => p.change(user, allow(a)));
  for (const patch of [
    { confirmed: false }, { capabilities: ["send"] }, { capabilities: ["read", "read"] },
    { expiresAt: now }, { expiresAt: "forever" }, { previous: 1 }, { target: { ...cmd.target, cwd: "/wrong" } },
  ]) assert.throws(() => p.change(user, { ...cmd, ...patch } as PermissionCommand));
  const first = p.change(user, cmd);
  assert.throws(() => p.change(user, cmd));
  store.close();
  store = new Store(path);
  p = new Permissions(store, () => agents, () => now);
  // A host heartbeat after restart cannot turn a limited or time-bound
  // viewer grant into a permanent background subscription.
  p.syncPaired(host);
  assert.deepEqual(p.list(), [first]);
  assert.equal(p.snapshot("read").get(a.key), first.version);
  assert.equal(p.require(a, "read"), first.version);
  assert.throws(() => p.require(a, "read", undefined));
  for (const cap of ["background", "notify", "follow"] as const) assert.throws(() => p.require(a, cap));
  for (const change of [
    { sessionKey: "different" }, { deviceId: "different" }, { isShell: true }, { harness: "other" },
    { cwd: "/other" }, { where: "two" }, { key: "other" },
  ]) {
    agents = [{ ...a, ...change }];
    assert.equal(p.check(a, "read"), undefined);
    assert.equal(p.check(agents[0]!, "read"), undefined);
  }
  agents = [a, a];
  assert.equal(p.snapshot("read").size, 0);
  agents = [a];
  now++;
  assert.equal(p.check(a, "read"), first.version);
  now++;
  assert.equal(p.check(a, "read"), undefined);
  const next = p.change(user, { ...allow(a, link), previous: first.version, capabilities: ["background", "notify"] });
  assert.equal(p.check(a, "read"), undefined);
  assert.equal(p.check(a, "background", next.version), next.version);
  assert.equal(p.check(a, "notify", first.version), undefined);
  const unrelated = { ...link, agent: "another" };
  store.putSetting("assistantProjects", [link, unrelated]);
  assert.equal(p.check(a, "notify"), next.version);
  store.putSetting("assistantProjects", [unrelated]);
  store.putSetting("assistantProjects", [link, unrelated]);
  assert.equal(p.check(a, "notify"), undefined);
  assert.throws(() => p.change(user, { ...allow(a, link), previous: next.version }));
  const latest = p.change(user, { ...allow(a, link), previous: p.list()[0]!.version });
  assert.equal(p.require(a, "read"), latest.version);
  assert.ok(store.deleteDevice(user));
  assert.equal(p.check(a, "read"), undefined);
  assert.deepEqual(p.list()[0]!.capabilities, []);
  assert.equal(p.owner(user), false);
});

test("revocation works offline and old versions never match a replacement session", (t) => {
  const store = new Store(":memory:");
  t.after(() => store.close());
  const original = example("demo");
  let agents = [original];
  const p = new Permissions(store, () => agents);
  const first = p.change("admin", allow(original));
  agents = [];
  const revoked = p.change("admin", { op: "revoke", agent: original.key, session: original.sessionKey!,
    confirmed: true, previous: first.version });
  agents = [original];
  assert.equal(p.check(original, "read"), undefined);
  assert.throws(() => p.change("admin", allow(original)));
  const current = p.change("admin", { ...allow(original), previous: revoked.version });
  assert.equal(p.check(original, "read", first.version), undefined);
  const replacement = { ...original, sessionKey: "different" };
  agents = [replacement];
  const fresh = p.change("admin", allow(replacement));
  assert.equal(p.check(replacement, "read", current.version), undefined);
  assert.equal(p.require(replacement, "read"), fresh.version);
});

async function until(ready: () => boolean) {
  for (let i = 0; i < 400; i++) {
    if (ready()) return;
    await delay(10);
  }
  assert.fail("synthetic relay did not settle");
}

test("a computer can bootstrap only the first viewer, including after the final viewer is removed", async (t) => {
  const relay = new Relay({ dbPath: ":memory:", log: () => {} });
  t.after(() => relay.close());
  const port = await relay.listen(0, "127.0.0.1");
  const base = "http://127.0.0.1:" + port;
  const host = relay.store.createDevice({ name: "example computer", kind: "host" });
  const call = (path: string, body?: object, token = host.token) => fetch(base + path, {
    method: body ? "POST" : "DELETE", headers: { authorization: "Bearer " + token },
    body: body && JSON.stringify(body),
  });
  const invite = async () => (await call("/v1/pair/codes", { kind: "viewer" })).json() as Promise<{code: string}>;
  const pair = (code: string) => call("/v1/pair", { kind: "viewer", code, name: "sample" });
  const first = await invite(), delayed = await invite();
  const issued = await (await pair(first.code)).json() as { device: { id: string }; token: string };
  assert.ok(issued.token);
  assert.equal((await pair(delayed.code)).status, 401);
  assert.equal((await call("/v1/pair/codes", {})).status, 403);
  const join = await (await call("/v1/join", { name: "another", kind: "viewer" })).json() as { id: string };
  assert.equal((await call("/v1/join/" + join.id + "/approve", {})).status, 403);
  const path = "/v1/devices/" + issued.device.id;
  assert.equal((await call(path)).status, 403);
  assert.equal((await call(path, undefined, issued.token)).status, 200);
  assert.equal((await call("/v1/pair/codes", { kind: "viewer" })).status, 403);
  assert.equal((await pair(delayed.code)).status, 401);
});

test("real viewer HTTP + fake host WS: paired sessions inherit access across project changes and a mid-read revocation still fences content", async (t) => {
  const requests: string[] = [];
  let candidate = "";
  const relay = new Relay({
    dbPath: ":memory:", log: () => {},
    llm: async (req) => {
      requests.push(JSON.stringify(req));
      const input = req.messages.at(-1)?.content;
      const answered = Array.isArray(input) && input.some((b) => b.type === "tool_result");
      return answered
        ? { model: "fixture", stopReason: "end_turn", content: [{ type: "text", text: "核对完毕。" }] }
        : { model: "fixture", stopReason: "tool_use", content: [
          { type: "tool_use", id: "read-one", name: "read_agent", input: { agent: candidate } },
        ] };
    },
  });
  const port = await relay.listen(0, "127.0.0.1");
  const base = "http://127.0.0.1:" + port;
  const phone = relay.store.createDevice({ name: "example-viewer", kind: "viewer" });
  const computer = relay.store.createDevice({ name: "example-host", kind: "host" });
  const connect = (token: string) => new WebSocket(base.replace("http:", "ws:") + "/v1/ws?token=" + token);
  const host = connect(computer.token);
  const viewer = connect(phone.token);
  t.after(async () => { viewer.terminate(); host.terminate(); await relay.close(); });
  const a = example(computer.device.id);
  candidate = a.key;
  const commands: string[] = [];
  const frames: string[] = [];
  let hold = false;
  let reply: (() => void) | undefined;
  host.on("message", (raw) => {
    const f = JSON.parse(raw.toString());
    if (f.type !== "rpc") return;
    commands.push(f.method);
    reply = () => host.send(JSON.stringify({ type: "rpc_result", id: f.id, result: {
      sessionKey: a.sessionKey, events: [{ id: "one", session: a.sessionKey, ts: 100,
        kind: "assistant_message", text: hold ? "revoked-record" : "permitted-record" }],
    } }));
    if (!hold) reply();
  });
  viewer.on("message", (raw) => frames.push(JSON.parse(raw.toString()).type));
  await Promise.all([once(viewer, "open"), once(host, "open")]);
  host.send(JSON.stringify({ type: "agents", agents: [{ ...a, key: "untrusted", deviceId: phone.device.id }] }));
  await until(() => frames.includes("agents"));
  const post = async (path: string, body: unknown, token = phone.token) => fetch(base + "/v1/assistant/" + path, {
    method: "POST", headers: { authorization: "Bearer " + token, "content-type": "application/json" },
    body: JSON.stringify(body),
  });
  const ask = async (text = "会话有没有新进展？") => {
    const count = relay.assistant.state().items.length;
    assert.equal((await post("messages", { text, issuedBy: "admin", granted: true })).status, 200);
    await until(() => !relay.assistant.state().busy && relay.assistant.state().items.length >= count + 2);
  };
  const cmd = allow(a);
  assert.equal((await post("permissions", cmd, computer.token)).status, 401);
  assert.equal((await post("permissions", { ...cmd, confirmed: false })).status, 409);
  assert.equal((await post("settings", { confirm: "never" })).status, 400);
  assert.equal((await post("affairs", { op: "bind", agent: a.key, session: a.sessionKey, project: "sample",
    role: "graphics", goal: "", capabilities: ["read"] })).status, 200);
  const granted = relay.assistant.state().grants![0]!;
  assert.equal(granted.issuedBy, computer.device.id);
  assert.equal(granted.source, "pairing");
  assert.deepEqual(granted.capabilities, ["read","background","notify","follow"]);
  assert.equal(granted.target.binding, relay.assistant.state().projects![0]!.updatedAt);
  assert.equal((await post("permissions", cmd)).status, 409);
  await ask();
  await ask("帮我瞧瞧会话的新动静。");
  assert.deepEqual(commands, ["session.events", "session.events"]);
  assert.match(requests.join(""), /permitted-record/);
  hold = true;
  const running = ask();
  await until(() => commands.length === 3);
  assert.equal((await post("permissions", { op: "revoke", agent: a.key, session: a.sessionKey,
    confirmed: true, previous: granted.version })).status, 200);
  reply!();
  await running;
  await ask();
  assert.equal(commands.length, 3);
  assert.doesNotMatch(requests.join(""), /revoked-record/);
  assert.doesNotMatch(JSON.stringify(relay.assistant.state()), /revoked-record/);
});

test("an old host-only database cannot silently regain viewer pairing authority on upgrade", t => {
  const dir = mkdtempSync(join(tmpdir(),"viewer-migration-"));
  t.after(() => rmSync(dir,{recursive:true,force:true}));
  const path = join(dir,"fixture.db");
  const fresh = new Store(path);
  const pc = fresh.createDevice({kind:"host",name:"synthetic computer"}).device;
  fresh.close();
  const restarted = new Store(path);
  assert.ok(restarted.mayPairViewer(pc.id));
  const invite = restarted.createPairCode({createdBy:pc.id,kind:"viewer"});
  restarted.close();
  // Recreate the schema before viewer history was recorded.
  const old = new DatabaseSync(path);
  old.exec("DROP TRIGGER remember_viewer_pairing");
  old.close();
  const upgraded = new Store(path);
  try {
    assert.equal(upgraded.mayPairViewer(pc.id),false);
    assert.equal(upgraded.consumePairCode(invite.code,"viewer"),"missing");
    const owner = upgraded.createPairCode({createdBy:"admin",kind:"viewer"});
    assert.equal(typeof upgraded.consumePairCode(owner.code,"viewer"),"object");
  } finally {
    upgraded.close();
  }
});
