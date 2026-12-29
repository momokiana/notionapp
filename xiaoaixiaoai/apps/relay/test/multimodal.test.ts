import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { IMAGE_ARTIFACT_MAX_BYTES, type ConvEvent, type ImageArtifact } from "@xiaoaixiaoai/protocol";
import { call, owner, start, text, workspace } from "./event-fixture.ts";

const png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAusB9Wl5eRYAAAAASUVORK5CYII=";
const art = (id: string): ImageArtifact => ({
  id, name: id + ".png", mime: "image/png", bytes: Buffer.from(png, "base64").length,
});
const running = { source: "codexDesktop", turnId: "first", startedAt: start - 9000, phase: "running", at: start - 1000 } as const;

function studio(t: TestContext) {
  const loads: string[] = [];
  const f = workspace(t, async () => text("核对过原图了。"), async (a, event, id, version) => {
    const session = a.sessionKey!;
    const source = { agent: a.key, session, event, artifact: id, version };
    loads.push(id);
    return { image: { ...art(id), source }, data: png };
  });
  f.grant();
  const row = f.pages.get(f.a.key)![0]! as Extract<ConvEvent, { kind: "assistant_message" }>;
  row.phase = "final_answer";
  row.artifacts = [art("first"), art("second")];
  row.text = "已交付两个方案";
  f.a.status = "done";
  const source = (id: string) => ({ agent: f.a.key, session: row.session, event: row.id, artifact: id });
  const last = () => f.assistant.state().items.at(-1)!;
  async function end() {
    f.publish({ status: "working", observation: running });
    f.publish({ status: "done", observation: { ...running, phase: "completed", at: start } });
    await f.advance(100);
  }
  const read = () => call("read_agent", { agent: f.a.key });
  f.hooks.review = async () => call("audit_reply", { kind: "conversation", speech: "两幅图都已画好。", citations: ["r1"] });
  return Object.assign(f, { row, source, loads, last, end, read });
}

test("tap supplies one actual image, keeps a reusable reference only and expires on revoke", async t => {
  const f = studio(t);
  const question = f.assistant.say("这张呢", owner, "text", f.source("second"));
  await f.advance(1);
  assert.deepEqual(f.loads, ["second"]);
  assert.equal(f.history[0]?.images?.[0]?.data, png);
  assert.equal(JSON.parse(f.history[0]!.images![0]!.label).selected, true);
  const answer = f.last();
  assert.equal(answer.images, undefined, "do not duplicate the user bubble");
  const source = question.imageSources?.[0];
  assert.ok(source?.version, JSON.stringify(answer));
  assert.equal(source.artifact, "second");
  assert.equal(JSON.stringify(f.assistant.state()).includes(png), false);
  f.assistant.say("刚才那张呢", owner);
  await f.advance(1);
  assert.match(f.history.at(-1)!.system, /"selected":true/);
  assert.equal(f.history.at(-1)!.images?.length, 0);
  f.revoke();
  f.grant();
  assert.ok(!f.assistant.state().items.some(i => i.id === answer.id));
  assert.throws(() => f.assistant.say("重看", owner, "text", source), /授权/);
});

test("read_agent lets Astra inspect the latest group in source order and publish its selection", async t => {
  const f = studio(t);
  f.hooks.script = async () => f.history.length === 1
    ? call("read_agent", { agent: f.a.key, images: "latest" })
    : call("finish_turn", { images: ["pic2"] });
  f.assistant.say("看看原会话画了什么，挑一张给我", owner);
  await f.advance(1);
  assert.deepEqual(f.loads, ["first", "second"], JSON.stringify(f.history.at(-1)?.messages));
  assert.equal(f.history[1]!.images?.length, 2);
  assert.deepEqual(f.last().images?.map(i => i.name), ["second.png"], JSON.stringify(f.last()));
});

for (const change of [false, true]) test("proactive image delivery rechecks exact event and ordered image set · change=" + change, async t => {
  const f = studio(t);
  f.hooks.script = async () => f.history.length === 1 ? f.read() : text('{"verdict":"report"}');
  const review = f.hooks.review;
  f.hooks.review = async req => {
    if (change) f.row.artifacts!.reverse();
    return review(req);
  };
  await f.end();
  assert.deepEqual(f.loads, ["first", "second"], JSON.stringify(f.history.at(-1)?.messages));
  assert.equal(f.audits[0]?.images?.[1]?.data, png);
  if (change) return assert.equal(f.notices.length, 0);
  assert.deepEqual(f.notices[0]?.images?.map(i => i.name), ["first.png", "second.png"], JSON.stringify(f.audits[0]?.messages));
  assert.equal(JSON.stringify(f.assistant.state()).includes(png), false);
  f.revoke();
  assert.ok(!f.assistant.state().items.some(i => i.notice?.images?.length));
});

for (const mode of ["tap", "ordinal", "cross-session", "replaced", "replaced-after-commit"] as const)
  test("the original window receives the exact verified reference once · " + mode, async t => {
    const f = studio(t);
    const other = mode === "cross-session";
    f.b.status = "done";
    f.grant(f.b);
    const recipient = other ? f.b : f.a;
    const message = "基于第二张把背景换成白色";
    const request = "告诉" + recipient.title + message;
    let step = mode === "ordinal" ? 0 : 1;
    f.hooks.script = async () => {
      switch (step++) {
        case 0: return call("read_agent", { agent: f.a.key, images: "latest" });
        case 1: return call("plan_commitments", { work: { ref: recipient.key, message, image: mode === "ordinal" ? "pic2" : "pic1" } });
        case 2:
          if (mode === "replaced") f.row.artifacts![1] = art("replacement");
          return call("commit_plan", {});
        case 3: {
          if (mode === "replaced-after-commit") f.row.artifacts!.reverse();
          const action = f.assistant.state().items.findLast(i => i.action?.kind === "send")?.action;
          if (action) return call("send_message", { request, target: action.id });
        }
      }
      return call("finish_turn", {});
    };
    f.assistant.say(request, owner, "text", mode === "ordinal" ? undefined : f.source("second"));
    await f.advance(1);
    if (other || mode.startsWith("replaced")) return assert.equal(f.submissions.length, 0);
    assert.equal(f.submissions.length, 1, JSON.stringify(f.history.at(-1)?.messages));
    assert.ok(!JSON.stringify(f.history).includes("attachment"), "private attachment escaped into tool input");
    const sent = f.submissions[0]!;
    assert.equal(sent.session, f.a.sessionKey);
    assert.ok(sent.input.startsWith(message));
    assert.match(sent.input, /第2张图片.*"second\.png"/);
    assert.doesNotMatch(sent.input, /first\.png|base64/);
  });

test("partial vision keeps verified siblings, marks the gap and never tries to fit an oversized sibling", async t => {
  const f = studio(t);
  f.row.artifacts = [art("one"), { ...art("oversize"), bytes: IMAGE_ARTIFACT_MAX_BYTES }, art("three")];
  f.hooks.script = async () => f.history.length === 1 ? f.read() : text('{"verdict":"report"}');
  await f.end();
  assert.deepEqual(f.loads, ["one", "three"]);
  assert.equal(f.history[1]!.images?.length, 2);
  assert.match(JSON.stringify(f.history[1]!.messages), /unavailable/);
  assert.match(f.notices[0]!.details!, /3 张图片中的 2 张/);
  assert.deepEqual(f.notices[0]!.images?.map(i => i.name), ["one.png", "three.png"]);
});

test("an analysis remains grant-bound even if Astra omits the inline gallery", async t => {
  const f = studio(t);
  f.hooks.script = async () => call("finish_turn", { text: "这张的背景更干净。", images: [] });
  const question = f.assistant.say("这张可以吗", owner, "text", f.source("second"));
  await f.advance(1);
  const answer = f.last();
  assert.equal(answer.images, undefined);
  assert.equal(answer.imageSources?.[0]?.artifact, "second");
  f.hooks.script = async () => text("是刚才那张。");
  f.assistant.say("刚才那张是哪张", owner);
  await f.advance(1);
  assert.match(f.history.at(-1)!.system, /"selected":true/);
  f.revoke();
  f.grant();
  assert.ok(!f.assistant.state().items.some(i => i.id === answer.id || i.id === question.id));
});

for (const completion of [false, true]) test("reply monitor carries only the current reply's images · completion=" + completion, async t => {
  const f = studio(t);
  f.a.status = "idle";
  f.hooks.script = async () => text('{"verdict":"ok"}');
  await f.assistant.manage({ op: "create", kind: "follow", text: "请交付画稿",
    agent: f.a.key, session: f.a.sessionKey, onCompletion: completion });
  await f.advance(1);
  f.pages.get(f.a.key)!.push({ ...f.row, id: "next", ts: f.now,
    text: "已生成了样图。", artifacts: [art("reply")] });
  f.publish({ updatedAt: f.now });
  await f.advance(2500);
  assert.deepEqual(f.loads, ["reply"]);
  assert.equal(f.history[0]!.images?.[0]?.data, png);
  assert.equal(f.notices[0]?.service, "reply", JSON.stringify(f.history[0]!.messages));
  assert.equal(f.notices[0]?.images?.[0]?.source?.event, "next");
  assert.equal(f.notices[0]?.images?.[0]?.name, "reply.png");
  assert.equal(f.audits.length, completion ? 0 : 1);
});

test("a completion request on an actual delegated turn publishes only that turn's verified picture", async t => {
  const f = studio(t);
  f.a.status = "idle";
  const message = "画一张蓝色猫咪";
  const condition = "画完了再告诉我";
  const steps = [
    call("plan_commitments", { work: { ref: f.a.key, message, report: { when: "completion", condition } } }),
    call("commit_plan", {}), call("finish_turn", {}),
  ];
  f.hooks.script = async () => steps.shift() ?? text('{"verdict":"ok"}');
  f.assistant.say("请给会话发消息" + message + "。" + condition, owner);
  await f.advance(1);
  const action = f.assistant.state().items.find(i => i.action?.kind === "send")!.action!;
  await f.assistant.decide(action.id, "confirm", owner.id);
  assert.equal(f.submissions.length, 1);
  f.pages.get(f.a.key)!.push(
    { kind: "user_message", id: "original", text: message, turnId: "ours", session: f.a.sessionKey!, ts: f.now },
    { ...f.row, id: "delivered", turnId: "ours", ts: f.now, text: "蓝猫画好了。", artifacts: [art("blue")] });
  f.publish({ updatedAt: f.now + 1 });
  await f.advance(2500);
  assert.deepEqual(f.loads, ["blue"]);
  assert.equal(f.notices[0]?.service, "reply");
  assert.equal(f.notices[0]?.images?.[0]?.source?.event, "delivered");
  assert.deepEqual(f.last().sources?.map(s => s.event), ["original", "delivered"]);
});

test("the supervisor receives inspected pixels before its decision, and its cited report includes them", async t => {
  const f = studio(t);
  const steps = [
    call("start_supervision", { agent: f.a.key, goal: "检查两张海报", acceptance: "两张齐全", hours: 1, check_minutes: 10 }),
    call("finish_turn", {}), f.read(),
    text('{"verdict":"review","review":{"assessment":"两张样图都已交付","next":"等你选定"}}'),
  ];
  f.hooks.script = async () => steps.shift()!;
  f.assistant.say("托管一下两张海报", owner);
  await f.advance(1);
  const action = f.assistant.state().items.find(i => i.action?.kind === "supervise")!.action!;
  await f.assistant.decide(action.id, "confirm", owner.id);
  await f.advance(10 * 60_000);
  assert.equal(f.history.at(-1)!.images?.length, 2, JSON.stringify(f.history.at(-1)?.messages));
  assert.equal(f.notices[0]?.supervisionId, action.supervisionDraft!.id);
  assert.equal(f.notices[0]?.images?.length, 2);
  assert.deepEqual(f.submissions, []);
});
