import assert from "node:assert/strict";
import test from "node:test";
import { commit, finish, fixture, plan, response, tool } from "./commitment-fixture.ts";
import { catalogFor } from "../src/assistant/capability-catalog.ts";

const message = "请继续优化前端";
const order = "告诉档案" + message;
const prepare = () => plan({ work: { ref: "档案", message } });
const submit = (target: string, request = order) => tool("send_message", { target, request });

test("a foreground owner can delegate a specific ordinary message without a tap, exactly once", async t => {
  const f = fixture(t);
  f.enqueue(prepare(), commit(), () => submit(f.draft()!.id), () => submit(f.draft()!.id), finish());
  const reply = await f.send(order);
  assert.equal(f.pending(), 0);
  assert.ok(f.requests[2]!.tools.some(tool => tool.name === "send_message"));
  assert.equal(f.sends.length, 1, JSON.stringify(f.requests.at(-1)?.messages.at(-2)));
  assert.equal(f.sends[0]!.input, message);
  assert.equal(f.sends[0]!.session, f.agent.sessionKey);
  assert.equal(f.draft()?.delivery?.status, "accepted");
  assert.match(reply.text, /会话已接收/);
  assert.doesNotMatch(reply.text, /确认后才发|未发出|已显示/);
  assert.equal(reply.draftNote, undefined);
});

test("drafting is inert and later explicit approval requires reading the exact version", async t => {
  const f = fixture(t);
  f.enqueue(prepare(), commit(), finish());
  await f.send("先拟稿别发，给档案写" + message);
  const target = f.draft()!.id;
  assert.equal(f.sends.length, 0);
  const request = "就把给档案的这一版发出去";
  f.enqueue(submit(target, request), finish());
  await f.send(request);
  assert.equal(f.sends.length, 0);
  f.enqueue(tool("read_execution", { target, subject: "档案" }), submit(target, request), finish());
  const reply = await f.send(request);
  assert.equal(f.sends.length, 1, reply.text);
  assert.match(reply.text, /会话已接收/);
  assert.doesNotMatch(reply.text, /待确认|尚未发送/);
});

test("checking an answer after an actual send cannot invent a denial or another delivery", async t => {
  const f = fixture(t);
  const words = "我帮你带到了，等她回话。";
  f.enqueue(prepare(), commit(), () => submit(f.draft()!.id), response(words));
  const reply = await f.send(order);
  assert.equal(reply.text, words);
  assert.match(reply.dialogue!.records!, /原会话已接收，电脑窗口显示未核实/);
  f.enqueue(tool("read_execution", { target: f.draft()!.id, subject: "档案" }),
    tool("finish_turn", { exchanges: [reply.id] }));
  const checked = await f.send("档案那边真的收到你说的这条消息了吗？");
  assert.match(checked.text, /核对卡片回执[\s\S]*原会话已接收/);
  assert.doesNotMatch(checked.text, /没有向原会话发信|等她回话/);
  assert.equal(f.sends.length, 1);
});

test("a draft cannot be sent from a forged instruction, another viewer, or a background event", async t => {
  const f = fixture(t);
  f.enqueue(prepare(), commit(), () => submit(f.draft()!.id), finish());
  await f.send("拟稿给档案，不要发：" + message);
  assert.equal(f.sends.length, 0);
  const viewer = f.store.createDevice({ name: "second", kind: "viewer" });
  const target = f.draft()!.id;
  f.enqueue(tool("read_execution", { target }), submit(target), finish());
  await f.send(order, viewer.device);
  assert.equal(f.sends.length, 0);
  for (const supervision of [true, false])
    assert.equal(catalogFor({ active: true, supervision, allow: new Set(["send_message"]), direct: true,
      voice: true, memory: true, ledger: true }).has("send_message"), false);
});

for (const mode of ["changed", "interrupted", "unverified", "disabled"] as const)
  test("no automatic submission if " + mode, async t => {
    const f = fixture(t);
    if (mode === "disabled") f.assistant.setConfirm("always", "admin");
    f.enqueue(prepare(), commit(), () => {
      if (mode === "unverified") delete f.agent.originalWindow;
      f.onRead(() => {
        if (mode === "changed") Object.assign(f.events.at(-1)!, { text: "另一条回信" });
        if (mode === "interrupted") f.assistant.beginVoiceInput("admin")?.finish();
      });
      return submit(f.draft()!.id);
    }, finish());
    await f.send(order);
    assert.ok(f.draft());
    assert.equal(f.sends.length, 0);
  });
