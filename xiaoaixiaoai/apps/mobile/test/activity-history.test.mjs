import assert from "node:assert/strict";
import test from "node:test";
import "./protocol-resolver.mjs";
const { authorizedWatches } = await import("../src/lib/activity.ts");

const target = { device: "host", agent: "host/runtime:sample", session: "sample", harness: "codex",
  cwd: "/sample", binding: 1 };
const assignment = { ...target, project: "样本", role: "实施", goal: "核对宽度", updatedAt: 1 };
const watch = { id: "watch", agent: target.agent, session: target.session, assignment, grantVersion: 4,
  goal: "核对宽度", confirmedAt: 10, expiresAt: 100, endedAt: 100, endReason: "expired" };
const grant = { target, source: "pairing", issuedBy: "host", version: 4, expiresAt: 300,
  capabilities: ["read", "background", "notify", "follow"] };
const agent = { key: target.agent, sessionKey: target.session, deviceId: target.device,
  cwd: target.cwd, harness: target.harness, isShell: false };
const live = { link: "online", devices: { host: { online: true, kind: "host" } }, projects: [assignment],
  agents: { host: [agent] } };
const absent = { ...live, agents: {}, devices: { host: { kind: "host", online: false } } };
const read = (directory = absent, record = watch, grants = [grant], now = 200) =>
  authorizedWatches([record], grants, directory, now);

test("a paired but unavailable computer retains signed history only, with an expiry deadline", () => {
  assert.deepEqual(read(live).watches, [watch]);
  for (const directory of [absent, { ...live, agents: {} }, { ...absent, agents: live.agents }])
    assert.deepEqual(read(directory), { watches: [{ ...watch, historyOnly: true }], deadline: 300 });
  assert.equal(read(live, { ...watch, historyOnly: true }).watches[0].historyOnly, true);
  assert.deepEqual(read(live).watches, [watch]);
  assert.equal(watch.historyOnly, undefined);
  const active = { ...watch, endedAt: undefined, endReason: undefined, expiresAt: 500 };
  assert.deepEqual(read(absent, active).watches, []);
  assert.deepEqual(read(absent, { ...active, legacyReceiptOnly: true }).watches, []);
  assert.deepEqual(read(absent, watch, [grant], 300).watches, []);
});

test("missing devices, revoked grants, ambiguous identities and reassignment remain closed", () => {
  for (const directory of [
    { ...absent, link: "offline" }, { ...absent, devices: {} }, { ...absent, projects: [] },
    { ...absent, projects: [{ ...assignment, role: "讨论" }] },
    { ...absent, agents: { host: [{ ...agent, sessionKey: "other" }] } },
    { ...absent, agents: { host: [{ ...agent, cwd: "/other" }] } },
    { ...absent, agents: { host: [agent, agent] } },
  ]) assert.deepEqual(read(directory).watches, []);
  for (const grants of [
    [], [grant, grant], [{ ...grant, issuedBy: "other" }], [{ ...grant, version: 5 }],
    [{ ...grant, capabilities: [] }], [{ ...grant, capabilities: ["read"] }],
    [{ ...grant, source: undefined, issuedBy: "removed-phone" }],
    [{ ...grant, target: { ...target, binding: 2 } }],
  ]) assert.deepEqual(read(absent, watch, grants).watches, []);
});
