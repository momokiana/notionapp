import assert from "node:assert/strict";
import test from "node:test";
import { finish, fixture, start, tool } from "./commitment-fixture.ts";
import { listedMaterials } from "./material-fixture.ts";

const query = "给妈妈打电话";
const search = (term: string, offset = 0) => tool("search_execution", { query: term, offset });
const work = (term: string, offset = 0) => tool("search_work", { query: term, offset });
const unknown = () => tool("finish_turn", { unverified: [query] });
const ask = query + "已经设好时间了吗？";

test("question, empty scoped lookup and actual negative evidence are three different answers", async t => {
  const f = fixture(t);
  await f.assistant.manage({ op: "create", kind: "reminder", text: "给爸爸打电话", dueAt: start + 1800000 });
  f.enqueue(unknown());
  assert.equal((await f.send(ask)).text, "「给妈妈打电话」未核实。");
  f.enqueue(search("妈妈"), work("妈妈"), search("电话"), work("妈妈"), unknown());
  const result = await f.send(ask);
  assert.equal(result.text, "「给妈妈打电话」未核实。按「妈妈」查了本机代发和生活记录、委托，在可查范围内没找到匹配项。");
  assert.equal(result.replyOrigin, "unverified");
  assert.ok(!result.sources && !result.text.includes("爸爸"));
  await f.schedule("给档案捎个话，明天见。", { work: { ref: f.agent.key, message: "明天见。" } });
  f.enqueue(search("档案"), tool("read_execution", { subject: "档案", target: f.draft()!.id }), finish());
  const checked = await f.send("档案收到没？");
  assert.equal(checked.replyOrigin, "records");
  assert.match(checked.text, /等待你确认，尚未发送/);
  assert.doesNotMatch(checked.text, /没找到匹配项/);
  assert.deepEqual(f.sends, []);
});

test("a later empty page, a guessed term or a related hit cannot assert absence", async t => {
  const f = fixture(t, []);
  await f.assistant.manage({ op: "create", kind: "reminder", text: query + "确认", dueAt: start + 1800000 });
  for (const calls of [[work(query, 1)], [search(query, 1)], [search("母亲")],
    [search(query), search(query, 20)], [work("父亲")]]) {
    f.enqueue(...calls, unknown());
    const answer = await f.send(ask);
    assert.equal(answer.text, "「给妈妈打电话」未核实。");
  }
});

test("changes before publication invalidate just the affected empty lookup", async t => {
  const f = fixture(t, []);
  f.enqueue(search(query), work(query), async () => {
    await f.assistant.manage({ op: "create", kind: "reminder", text: query, dueAt: start + 1800000 });
    return unknown();
  });
  const result = await f.send(ask);
  assert.equal(result.text, "「给妈妈打电话」未核实。按原词查了委托，在可查范围内没找到匹配项。");
  assert.equal(f.assistant.state().affairs!.length, 1);
  assert.equal(f.pending(), 0);
});

test("a name change found by the work provider is never called an empty result", async t => {
  const f = fixture(t, []);
  const text = "拿围巾", updated = "还钥匙";
  f.enqueue(tool("ask_owner", { need: "time", parts: [{ purpose: "life", text }] }));
  await f.send(text + "到时提醒我。");
  const { id, version } = f.assistant.state("admin").works![0]!;
  f.enqueue(tool("update_work", { parts: [{ purpose: "life", text: updated, source: { id, version }, conditions: [] }] }), finish());
  await f.send(text + "改成" + updated + "。");
  f.enqueue(work(text), tool("finish_turn", { unverified: [text] }));
  const pending = await f.send(text + "呢？");
  assert.doesNotMatch(pending.text, /没找到匹配项/);
  f.enqueue(work(text), req => tool("finish_turn", { materials: listedMaterials(req).map(r => r.id) }));
  const selected = await f.send(text + "呢？");
  assert.match(selected.text, /拿围巾.*改为.*还钥匙/);
  assert.doesNotMatch(selected.text, /没找到匹配项|未核实/);
  assert.equal(f.pending(), 0);
});

test("unknown owner questions do not inherit misses from another phrase or another turn", async t => {
  const f = fixture(t, []);
  f.enqueue(search("妈妈"), unknown());
  const answer = await f.send("妈妈的那一件不用管。帮我查" + query + "。");
  assert.match(answer.text, /「给妈妈打电话」未核实。\n「妈妈」未核实。按原词查了本机代发和生活记录/);
  f.enqueue(unknown());
  assert.equal((await f.send(ask)).text, "「给妈妈打电话」未核实。");
});
