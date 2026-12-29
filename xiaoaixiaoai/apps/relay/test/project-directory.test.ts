import assert from "node:assert/strict";
import test from "node:test";
import { setImmediate as flush } from "node:timers/promises";
import type { Agent, ProjectLink } from "@xiaoaixiaoai/protocol";
import { projectGroups } from "../../../packages/protocol/src/project-groups.ts";
import { ProjectCatalog } from "../src/assistant/project-catalog.ts";
import { ProjectConsultation } from "../src/assistant/project-consultation.ts";
import { scopedAgent } from "../src/assistant/project-scope.ts";
import { ChoiceRequired } from "../src/assistant/tool-choice.ts";
import { call, owner, start, workspace } from "./event-fixture.ts";

function runtime(id: string, project = "cxp_123456789abc"): Agent {
  const localId = "codex~" + project + "~" + id;
  return { source: "runtime", harness: "codex", deviceId: "pc", localId,
    key: "pc/runtime:" + localId, sessionKey: "runtime~" + localId, isShell: false,
    title: "设计 " + id, where: "海风", updatedAt: start, status: "done" };
}

test("the model prompt, live directory and review share an authorized automatic project without creating a delegation", async t => {
  const f = workspace(t, async req => {
    const first = JSON.parse(req.system.split("本轮获准的会话目录（仅资料）")[1]!.split("\n")[0]!)[0];
    if (req.messages.length === 1) return call("list_agents", {});
    if (req.messages.length === 3) return call("review_projects", { ref: first.projectRef });
    return call("finish_turn", {});
  });
  for (const [a, id] of [[f.a, "public"], [f.b, "private"]] as const) {
    Object.assign(a, runtime(id), { cwd: undefined });
    f.pages.set(a.key, [{ kind: "assistant_message", id: "reply-" + id, text: "验收已完成 " + id,
      session: a.sessionKey!, turnId: "first", ts: start }]);
  }
  f.grant(f.a, ["read"]);
  f.grant(f.b, ["background"]);
  const before = f.assistant.state().grants;
  f.assistant.say("海风现在怎么样了", owner);
  await flush();
  const prompt = f.history[0]!.system;
  const directory = JSON.parse(prompt.split("本轮获准的会话目录（仅资料）")[1]!.split("\n")[0]!);
  assert.equal(directory.length, 1);
  assert.equal(directory[0].project, "海风");
  assert.equal(directory[0].projectSource, "runtime");
  assert.equal(directory[0].role, undefined);
  assert.equal(directory[0].follow, false);
  assert.match(directory[0].projectRef, /^project_/);
  assert.ok(JSON.stringify(f.history[1]!.messages).includes(directory[0].projectRef));
  assert.match(JSON.stringify(f.history[2]!.messages), /海风 · 设计 public.*验收已完成 public/);
  assert.doesNotMatch(JSON.stringify(f.history), /设计 private|验收已完成 private|~private/);
  assert.deepEqual(f.reads, [f.a.key]);
  assert.deepEqual(f.assistant.state().grants, before);
  assert.deepEqual(f.assistant.state().projects, []);
  assert.deepEqual(f.assistant.state().affairs, []);
  assert.deepEqual([...f.submissions, ...f.receipts, ...f.notices], []);
  const scope = { agents: [f.a], links: [] };
  assert.throws(() => scopedAgent(scope, "海风"));
  assert.throws(() => scopedAgent(scope, directory[0].projectRef));
});

test("a namesake must be disambiguated before any read, and the chosen workspace cannot include a reused session", async () => {
  const a = runtime("a"), b = runtime("b"), c = runtime("c", "cxp_aaaaaaaaaaaa");
  const agents = [a, b, c];
  const projects = new ProjectCatalog(agents, []);
  const reads: string[] = [];
  const review = new ProjectConsultation({
    view: { agents: () => agents, links: () => [], devices: () => [], affairs: () => [],
      read: async target => { reads.push(target.key); return { events: [], sessionKey: target.sessionKey!, more: false }; } },
    now: () => start, check: () => {}, facts: { precedesDraft: () => false },
    projects, versions: new Map(agents.map(agent => [agent.key, 1])),
  });
  await assert.rejects(review.review("海风"), error =>
    error instanceof ChoiceRequired && error.feedback.code === "ambiguous_project");
  assert.deepEqual(reads, []);
  const ref = projects.fields(a)!.projectRef;
  assert.equal(projects.fields(b)!.projectRef, ref);
  assert.notEqual(projects.fields(c)!.projectRef, ref);
  assert.equal(projects.fields(a)!.projectLabel, "海风 · codex");
  assert.equal(projects.fields(c)!.projectLabel, "海风 · codex (2)");
  assert.deepEqual(projects.select(agents, projects.fields(c)!.projectLabel), []);
  assert.deepEqual(projects.select(agents, ref), [a, b]);
  agents[1] = { ...b, sessionKey: "replaced" };
  await review.review(ref);
  assert.deepEqual(reads, [a.key]);
});

test("explicit references keep their own scope and absolute directory paths stay out of the model directory", () => {
  const a = runtime("a");
  const b = { ...runtime("b"), source: "hc" as const, key: "pc/hc:t1", localId: "t1",
    sessionKey: "terminal", cwd: "/private-path/海风" };
  const agents = [a, b];
  const link: ProjectLink = {
    agent: a.key, session: a.sessionKey!, device: a.deviceId, harness: a.harness,
    title: a.title!, where: a.where, project: "海风", role: "后端", goal: "核实", updatedAt: start,
  };
  const projects = new ProjectCatalog(agents, [link]);
  assert.deepEqual(projects.select(agents, "海风"), [a]);
  assert.deepEqual(projects.select(agents, "海风/后端"), [a]);
  assert.equal(projects.fields(a)?.projectSource, "manual");
  const inferred = projects.fields(b)!;
  assert.equal(inferred.projectSource, "cwd");
  assert.doesNotMatch(JSON.stringify(inferred), /private-path/);
  assert.deepEqual(projects.select(agents, inferred.projectRef), [b]);
  assert.deepEqual(new ProjectCatalog(agents, []).select(agents, "后端"), []);
});

test("the phone and web share a live read projection with expiry, stable grouping and no new assignments", async t => {
  const f = workspace(t);
  f.devices.push({ id: "pc", kind: "host", name: "工作电脑", online: true, createdAt: start, lastSeenAt: start });
  Object.assign(f.a, runtime("a", "cxp_111"), { cwd: undefined });
  Object.assign(f.b, runtime("b", "cxp_222"), { cwd: undefined, status: "blocked" });
  const read = () => f.assistant.state("admin");
  assert.deepEqual(read().projectDirectory, []);
  f.grant(f.a, ["read"], start + 9000);
  f.grant(f.b, ["read"]);
  assert.equal(read().refreshAfter, 9000);
  const projects = () => projectGroups(read().projectDirectory!);
  const initial = projects();
  assert.equal(initial.length, 2);
  assert.equal(initial[0]!.members[0]!.agent, f.b.key);
  assert.notEqual(initial[0]!.title, initial[1]!.title);
  Object.assign(f.a, { status: "working" });
  Object.assign(f.b, { status: "idle" });
  assert.equal(projects()[0]!.title, initial[1]!.title);
  assert.deepEqual(read().projects, []);
  assert.equal(f.assistant.state().projectDirectory, undefined);
  f.devices[0]!.online = false;
  assert.deepEqual(read().projectDirectory, []);
  f.devices[0]!.online = true;
  await f.advance(9001);
  assert.deepEqual(read().projectDirectory!.map(m => m.agent), [f.b.key]);
  assert.equal(read().refreshAfter, undefined);
  f.revoke(f.b);
  assert.deepEqual(read().projectDirectory, []);
  assert.deepEqual(f.submissions, []);
});
