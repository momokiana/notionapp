import assert from "node:assert/strict";
import { atOwnerPosition } from "./work-choice-fixture.ts";
import test from "node:test";
import type { LlmRequest } from "../src/assistant/llm.ts";
import type { SourceRef } from "../src/assistant/personal-proposal.ts";
import { commit, finish, fixture, plan, stamp, time, tool, viewer } from "./commitment-fixture.ts";

const first = "取围巾", second = "买面包", replacement = "收快递";
const life = (text: string, conditions?: string[]) => ({ purpose: "life", text, conditions });
const defer = (...parts: ReturnType<typeof life>[]) => tool("ask_owner", { need: "defer", parts });
const current = (req: LlmRequest) => JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!)[0];
const last = (req: LlmRequest, failed = false) => {
  const content = req.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
  assert.equal(!!content[0].is_error, failed, content[0].content);
  return content[0].content;
};
const result = (req: LlmRequest, failed = false) => JSON.parse(last(req, failed));

for (const all of [false, true]) {
  test("an omitted dismissal choice changes nothing until Astra selects exact jobs · all=" + all, async t => {
    const f = fixture(t, []);
    f.enqueue(defer(life(first, ["十点"]), life(second)));
    await f.send("十点取围巾，买面包待定，都先放着。");
    const before = f.assistant.state(viewer.id).works!;
    f.enqueue(req => tool("dismiss_request", { target: current(req).id }), req => {
      const { code, target, options } = result(req, true);
      assert.equal(code, "work_dismissal_required");
      assert.deepEqual(f.assistant.state(viewer.id).works, before);
      assert.deepEqual(options.map((o: { text: string }) => o.text), [first, second]);
      const source = all ? [options[1].source, options[0].source] : options[1].source;
      return tool("dismiss_request", { target, source });
    }, req => {
      const { pending } = result(req);
      if (all) assert.deepEqual(pending, []);
      else assert.equal(pending[0].parts[0].conditions[0].authored, "十点");
      return finish();
    });
    const answer = await f.send(all ? "都取消吧。" : "第二件算了，第一件留着。");
    assert.equal(f.pending(), 0, answer.text);
    assert.match(answer.text, /已放下委托.*买面包/);
    assert.equal(answer.text.includes(first), all);
    const after = f.assistant.state(viewer.id).works!;
    assert.deepEqual(after.map(w => w.state), [all ? "cancelled" : "open", "cancelled"]);
    if (!all) assert.deepEqual(after[0], before[0]);
  });
}

test("a second same-title appointment needs a different live source and keeps its own time", async t => {
  const f = fixture(t, []);
  f.enqueue(defer(life(first, ["十点"]), life(first, ["十一点"])));
  await f.send("十点取围巾，十一点再取围巾，两项都先等我确认。");
  let addition: { snapshot: string; request: string };
  const reminder = (hour: number, source: SourceRef, citation: { item: string; authored: string }, retain?: unknown[]) => plan({
    life: [{ op: "reminder", text: first, at: time(hour), source, retain, resume: "这两项分别设好，两个时间都要。",
      ...(retain && { addition }),
      basis: [{ item: citation.item, authored: citation.authored }] }],
  });
  let original: SourceRef, next: SourceRef;
  let ten: { item: string; authored: string }, eleven: typeof ten;
  let retained: { target: string; version: number };
  f.enqueue(req => {
    const part = current(req).parts[0];
    original = part.source;
    ten = part.conditions[0];
    assert.equal(ten.authored, "十点");
    return reminder(10, original, ten);
  }, commit(), req => {
    const { pending, records, planning } = result(req);
    addition = { snapshot: planning.additions.reminder.snapshot, request: "这两项分别设好，两个时间都要。" };
    const part = pending[0].parts[0];
    eleven = part.conditions[0];
    assert.equal(eleven.authored, "十一点");
    next = part.source;
    assert.notEqual(original.id, next.id);
    return tool("read_execution", { target: records.life[0].target, version: records.life[0].version });
  }, req => {
    const { target, version } = result(req);
    retained = { target, version };
    return reminder(11, original, eleven, [retained]);
  }, req => {
    assert.match(last(req, true), /处理记录|变化/);
    return reminder(10, next, ten);
  }, req => {
    last(req, true);
    const state = f.assistant.state(viewer.id);
    assert.equal(state.affairs!.length, 1);
    assert.equal(state.works!.find(w => w.id === next.id)?.state, "open");
    return reminder(11, next, eleven, [retained]);
  }, commit(), req => {
    const { pending, status } = result(req);
    assert.equal(status, "applied");
    assert.deepEqual(pending, []);
    return finish();
  });
  const answer = await f.send("这两项分别设好，两个时间都要。");
  assert.equal(f.pending(), 0, answer.text);
  assert.match(answer.text, /10:00/);
  assert.match(answer.text, /11:00/);
  const state = f.assistant.state(viewer.id);
  assert.deepEqual(state.affairs!.map(a => [a.text, a.dueAt]), [[first, stamp(10)], [first, stamp(11)]]);
  assert.deepEqual(state.works!.map(w => w.state), ["completed", "completed"]);
});

test("an immediate source repair cannot transfer the first time to a second identical title", async t => {
  const f = fixture(t, []);
  f.enqueue(defer(life(first), life(second)));
  await f.send("先记下取围巾和买面包。");
  const a = life(replacement, ["十点"]), b = life(replacement, ["十一点"]);
  f.enqueue(defer(a, b), req => {
    const { choices } = result(req, true);
    const options = choices[0].options;
    const chosen = (text: string, index: number) => {
      const match = options.find((o: { text: string }) => o.text === text);
      const position = match.positions.find((p: { kind: string; index: number }) => p.kind === "owner" && p.index === index);
      assert.ok(position);
      return { source: match.source, position };
    };
    return tool("update_work", { parts: [{ ...b, ...chosen(second, 2) }, { ...a, ...chosen(first, 1) }] });
  }, req => {
    const { pending } = result(req);
    const [x, y] = pending[0].parts;
    assert.deepEqual(x.conditions.map((c: { authored: string }) => c.authored), ["十点"]);
    assert.deepEqual(y.conditions.map((c: { authored: string }) => c.authored), ["十一点"]);
    return finish();
  });
  const answer = await f.send("第一件改成十点收快递，第二件也改成十一点收快递。");
  assert.equal(f.pending(), 0, answer.text);
  assert.match(answer.text, /委托内容已更新/);
  assert.deepEqual(f.assistant.state().affairs, []);
});

for (const split of [false, true]) {
  test("Astra assigns repeated corrections by owner utterance, never by identical title · split=" + split, async t => {
    const f = fixture(t, []);
    f.enqueue(defer(life(first), life(second)));
    await f.send("先记下取围巾和买面包。");
    const old = f.assistant.state(viewer.id).works!;
    const earlier = "第一件改成十点收快递。";
    const later = split ? "第二件也改成十一点收快递。" : "第一件还是收快递，改成十一点。";
    for (const [words, when] of [[earlier, "十点"], [later, "十一点"]] as const) {
      f.enqueue(defer(life(replacement, [when])), finish());
      await f.send(words);
    }
    const held = f.assistant.state(viewer.id).works!;
    const update = (...parts: unknown[]) => tool("update_work", { parts });
    let a: SourceRef, one: string, two: string;
    f.enqueue(req => {
      const rows = current(req).parts;
      a = rows[0].source;
      assert.deepEqual(rows[0].unresolved.map((r: { conditions: string[] }) => r.conditions), [["十点"], ["十一点"]]);
      return update({ ...life(replacement), source: a });
    }, req => {
      const { code, options } = result(req, true);
      assert.equal(code, "work_excerpt_required");
      assert.deepEqual(f.assistant.state(viewer.id).works, held);
      one = options[0].item;
      two = options[1].item;
      const items = f.assistant.state().items;
      assert.equal(items.find(i => i.id === one)?.text, earlier);
      assert.equal(items.find(i => i.id === two)?.text, later);
      return split ? update(
        { ...life(replacement), ...atOwnerPosition(req, second, 2), resolves: { item: two } },
        { ...life(replacement), ...atOwnerPosition(req, first, 1), resolves: { item: one } },
      ) : update({ ...life(replacement), ...atOwnerPosition(req, first, 1), resolves: { item: two, supersedes: [one] } });
    }, req => {
      const { pending } = result(req);
      const [x, y] = pending[0].parts;
      assert.deepEqual([x.source.id, y.source.id], old.map(w => w.id));
      assert.deepEqual([x.text, y.text], [replacement, split ? replacement : second]);
      assert.deepEqual([x.unresolved, y.unresolved, pending[0].reference], [undefined, undefined, undefined]);
      assert.equal(x.from.item, split ? one : two);
      const details = (row: typeof x) => row.conditions.map((c: { item: string; authored: string }) => [c.item, c.authored]);
      assert.deepEqual(details(x), split ? [[one, "十点"]] : [[two, "十一点"]]);
      assert.deepEqual(details(y), split ? [[two, "十一点"]] : []);
      return finish();
    });
    const answer = await f.send(split ? "两项都改成收快递，时间要分开。" : "第一件改成收快递，以后一次的时间为准。");
    assert.equal(f.pending(), 0, answer.text);
    assert.match(answer.text, /委托内容已更新/);
    assert.deepEqual(f.assistant.state().affairs, []);
    assert.deepEqual([f.sends, f.reads], [[], []]);
  });
}
