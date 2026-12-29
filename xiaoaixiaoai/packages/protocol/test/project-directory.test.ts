import assert from "node:assert/strict";
import test from "node:test";
import { agentKey, sameProjectTarget, type Agent, type ProjectLink, type SessionRuntime } from "../src/index.ts";
import { projectDirectory } from "../src/project-directory.ts";
import { encodeRuntimeLocalId, encodeRuntimeSessionKey } from "../src/runtime-target.ts";

function live(id: string, project = "cxp_0123456789ab", runtime: SessionRuntime = "codex", deviceId = "pc"): Agent {
  const localId = encodeRuntimeLocalId(runtime, project, id);
  return { key: agentKey(deviceId, "runtime", localId), deviceId, localId, source: "runtime", harness: runtime,
    sessionKey: encodeRuntimeSessionKey(runtime, project, id), title: "核对排期", where: "海风", status: "done",
    subagentsWorking: 1, updatedAt: 40, isShell: false };
}

function terminal(localId: string, cwd: string): Agent {
  return { ...live(localId), key: agentKey("pc", "hc", localId), source: "hc", localId, cwd,
    sessionKey: "terminal-" + localId, where: "标签页" };
}

test("host runtime targets group by device, provider and workspace, never by identical titles", () => {
  const a = live("a");
  assert.equal(a.key, "pc/runtime:codex~cxp_0123456789ab~a");
  assert.equal(a.sessionKey, "runtime~codex~cxp_0123456789ab~a");
  const entries = [a, live("b"), live("c", "cxp_222222222222"), live("d", "agp_123", "antigravity"),
    live("a", undefined, "codex", "laptop")];
  const rows = projectDirectory(entries, []);
  assert.equal(rows.length, entries.length);
  assert.equal(rows[0]!.id, rows[1]!.id);
  assert.equal(new Set(rows.map(r => r.id)).size, 4);
  for (const [i, row] of rows.entries()) {
    assert.equal(row.source, "runtime");
    assert.equal(row.project, "海风");
    assert.equal(row.role, undefined);
    assert.equal(row.status, "working");
    assert.equal(row.updatedAt, 40);
    assert.ok(sameProjectTarget(row, entries[i]));
  }
});

test("a personal assignment takes priority on its exact original target only", () => {
  const a = terminal("t1", "/workspace/海风");
  const link: ProjectLink = Object.freeze({
    agent: a.key, session: a.sessionKey!, device: a.deviceId, harness: a.harness, where: a.where, cwd: a.cwd,
    title: "之前的标题", project: "远航", role: "验收", goal: "核对交付", updatedAt: 12,
  });
  const [manual, sibling] = projectDirectory([a, terminal("t2", a.cwd!)], [link]);
  assert.equal(manual?.source, "manual");
  assert.equal(manual?.title, a.title);
  assert.equal(manual?.project, link.project);
  assert.equal(manual?.role, link.role);
  assert.equal(manual?.goal, link.goal);
  assert.equal(manual?.updatedAt, a.updatedAt);
  assert.equal(link.updatedAt, 12);
  assert.equal(sibling?.source, "cwd");
  assert.equal(sibling?.project, "海风");
  const [reused] = projectDirectory([{ ...a, sessionKey: "replacement", cwd: "/workspace/新地址" }], [link]);
  assert.equal(reused?.project, "新地址");
  assert.equal(reused?.role, undefined);
  assert.equal(reused?.goal, undefined);
  assert.ok(!sameProjectTarget(reused!, a));
});

test("terminal directory identity preserves absolute path and separates namesakes", () => {
  const rows = projectDirectory([terminal("t1", "D:\\projects\\海风\\"), terminal("t2", "D:/projects/海风"),
    terminal("t3", "D:/other/海风"), terminal("t4", "/projects/海风"), terminal("t5", "/Projects/海风")], []);
  assert.equal(rows.length, 5);
  assert.equal(rows[0]!.id, rows[1]!.id);
  assert.equal(new Set(rows.map(r => r.id)).size, 4);
  assert.ok(rows.every(row => row.project === "海风" && row.source === "cwd"));
  for (const cwd of ["", "海风", "../海风", "~/海风", "/a/../海风", "C:\\", "/", "file:///projects/海风"])
    assert.deepEqual(projectDirectory([terminal("t", cwd)], []), []);
});

test("unknown, conflicting, shell and duplicate targets do not acquire inferred membership", () => {
  const a = live("a");
  for (const entry of [live("a", "cxp_default"), live("a", "agp_default", "antigravity"),
    { ...a, isShell: true }, { ...a, where: undefined }, { ...a, harness: "dsh" },
    { ...a, key: "stale" }, { ...a, localId: "stale" }, { ...a, sessionKey: undefined },
    { ...a, sessionKey: live("b").sessionKey, cwd: "/work/海风" }])
    assert.deepEqual(projectDirectory([entry], []), []);
  const original = terminal("t1", "/work/海风");
  assert.deepEqual(projectDirectory([original, { ...original, sessionKey: "replacement" }], []), []);
  assert.deepEqual(projectDirectory([original, { ...terminal("t2", "/work/海风"), sessionKey: original.sessionKey }], []), []);
});
