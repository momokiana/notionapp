import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Assistant } from "../src/assistant/assistant.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { SourceChoice, SourceRef } from "../src/assistant/personal-proposal.ts";
import type { WorkSession } from "../src/assistant/work-context.ts";
import { Store } from "../src/store.ts";
import { commit, finish, plan, stamp, start, time, tool, viewer } from "./commitment-fixture.ts";
import { amendedIn, atQuestionPosition, choiceFor, replaceIn } from "./work-choice-fixture.ts";
import type { WorkPosition } from "../src/assistant/work-positions.ts";

const first = "取胶片", second = "寄包裹", next = "还相机", detail = "带上退货码";
const correction = "按你刚才列的顺序，第一件改成还相机。";
type Step = LlmResult | ((request: LlmRequest) => LlmResult);
type Groups = WorkSession["visible"];

// Keep only SQLite across restart. Model input comes from public tool results,
// never the viewer projection or a saved job inspected by the test.
async function listed(t: TestContext) {
  const store = new Store(":memory:");
  const steps: Step[] = [], failures: unknown[] = [];
  let now = start;
  const open = () => new Assistant({
    store, now: () => now,
    llm: async request => {
      try {
        const step = steps.shift();
        assert.ok(step, "unexpected model call");
        return typeof step === "function" ? step(request) : step;
      } catch (error) {
        failures.push(error);
        throw error;
      }
    },
    host: { agents: () => [], devices: () => [], log() {}, toViewers() {},
      async call() { const err = Error("unexpected host call"); failures.push(err); throw err; } },
  });
  let assistant = open();
  t.after(() => { assistant.close(); store.close(); });
  const jobs = () => assistant.state(viewer.id).works!.toSorted((a, b) => a.id.localeCompare(b.id));
  const reminders = () => assistant.state().affairs!.map(a => [a.text, a.dueAt]);
  const send = async (text: string, ...script: Step[]) => {
    steps.push(...script);
    assistant.say(text, viewer);
    await setImmediate();
    if (failures.length) throw failures[0];
    const reply = assistant.state().items.at(-1)!;
    assert.equal(reply.role, "assistant");
    assert.equal(steps.length, 0, reply.text);
    now += 1000;
    return reply;
  };
  const restart = () => {
    const before = jobs();
    assistant.close();
    now += 3_600_000;
    assistant = open();
    assert.deepEqual(jobs(), before);
    assert.deepEqual(reminders(), []);
  };
  // Both the original utterance and the stored batch have the opposite order.
  const question = await send("提醒我寄包裹，要带上退货码。还要取胶片。", tool("ask_owner", {
    need: "times", options: [first, second], parts: [
      { purpose: "life", text: second, conditions: [detail] },
      { purpose: "life", text: first, conditions: [] },
    ],
  }));
  assert.ok(question.text.includes(first) && question.text.indexOf(first) < question.text.indexOf(second));
  assert.equal(jobs().length, 2);
  return { jobs, reminders, send, restart };
}

function output(req: LlmRequest, failed = false) {
  const blocks = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(blocks) && blocks[0]?.type === "tool_result");
  assert.equal(!!blocks[0].is_error, failed, blocks[0].content);
  return blocks[0].content;
}

const searched = (req: LlmRequest): Groups => JSON.parse(output(req).split("\n")[0]!);
function find(groups: Groups, text: string) {
  const matches = groups.flatMap(g => g.parts).filter(p => p.text === text);
  assert.equal(matches.length, 1, text);
  return matches[0]!;
}
const ask = (source: SourceChoice, position?: WorkPosition) => tool("ask_owner", {
  ...(source === "new" || "new" in source ? { mode: "new" } : {}), need: "time", focus: next,
  parts: [{ purpose: "life", text: next, source, position, conditions: [] }],
});
const schedule = (text: string, source: SourceRef) =>
  plan({ life: [{ op: "reminder", text, at: time(15), source, basis: [{ authored: "下午三点" }] }] });

for (const separate of [false, true]) {
  test("explicit new after an ordered question requires a current source · " +
    (separate ? "preserve both and add" : "replace the first displayed item"), async t => {
    const f = await listed(t);
    const before = f.jobs();
    let order: string[], prior: SourceRef[], create: { new: SourceRef[] }, edited: SourceRef;
    let position: WorkPosition;
    await f.send(separate ? "刚才那两件都留着，再加一件还相机。" : correction,
      tool("search_work"), req => {
        const groups = searched(req);
        order = groups[0]!.order!.options;
        assert.deepEqual(order, [first, second]);
        position = atQuestionPosition(groups, first, 1);
        prior = order.map(text => find(groups, text).source);
        return ask("new");
      }, req => {
        const row = choiceFor(req, next);
        assert.deepEqual(row.options.map(o => o.text).sort(), [...order].sort());
        assert.ok(row.create);
        create = row.create;
        edited = replaceIn(req, order[0]!, next);
        assert.deepEqual(create.new.toSorted((a, b) => a.id.localeCompare(b.id)),
          f.jobs().map(({ id, version }) => ({ id, version })));
        for (const old of prior) assert.ok(create.new.some(s => s.id === old.id && s.version > old.version));
        assert.deepEqual(f.jobs().map(w => [w.id, w.title]), before.map(w => [w.id, w.title]));
        assert.deepEqual(f.reminders(), []);
        return ask("new");
      }, req => {
        assert.deepEqual(choiceFor(req, next).create, create);
        // Retry with a genuine pre-conflict version, then use the new reply.
        return ask(separate ? { new: prior, request: "刚才那两件都留着，再加一件还相机。" } : prior[0]!);
      }, req => {
        output(req, true);
        assert.equal(f.jobs().length, 2);
        return separate ? ask({ ...create, request: "刚才那两件都留着，再加一件还相机。" }) : ask(edited, position);
      });
    const expected = before.map(w => [w.id, !separate && w.title === first ? next : w.title, "open", w.details]);
    const after = f.jobs();
    const original = after.filter(w => before.some(b => b.id === w.id));
    assert.deepEqual(original.map(w => [w.id, w.title, w.state, w.details]), expected);
    assert.deepEqual(after.filter(w => !original.includes(w)).map(w => [w.title, w.state]),
      separate ? [[next, "open"]] : []);
    assert.deepEqual(f.reminders(), []);
    await f.send("还相机定在下午三点。", tool("search_work"), req => {
      const groups = searched(req);
      assert.ok(groups.every(g => g.parts.every(p => !p.unresolved)));
      return schedule(next, find(groups, next).source);
    }, commit(), req => {
      assert.equal(JSON.parse(output(req)).status, "applied");
      return finish();
    });
    assert.deepEqual(f.reminders(), [[next, stamp(15)]]);
    assert.deepEqual(f.jobs().filter(w => w.state === "open").map(w => w.title).sort(),
      separate ? [first, second].sort() : [second]);
  });
}

test("unresolved explicit new survives restart and prevents both timer and plan on the old wording", async t => {
  const f = await listed(t);
  await f.send(correction, ask("new"), req => {
    choiceFor(req, next);
    return finish();
  });
  f.restart();
  const held = f.jobs();
  let selected: string, old: SourceRef, updated: SourceRef;
  let position: WorkPosition;
  await f.send("刚改过的那一件，下午三点提醒我。", tool("search_work"), req => {
    const groups = searched(req);
    const ref = groups.flatMap(g => g.reference ?? []).find(r => r.authored.includes(next));
    selected = ref!.order!.options[0]!;
    position = atQuestionPosition(groups, first, 1);
    assert.equal(selected, first);
    old = find(groups, selected).source;
    assert.equal(find(groups, selected).unresolved?.[0]?.text, next);
    return tool("set_reminder", { text: selected, source: old, in_minutes: 300, basis: [{ authored: "下午三点" }] });
  }, req => {
    choiceFor(req, next);
    return schedule(selected, old);
  }, req => {
    choiceFor(req, next);
    return commit();
  }, req => {
    output(req, true);
    assert.deepEqual(f.jobs(), held);
    assert.deepEqual(f.reminders(), []);
    return tool("update_work", { parts: [{ purpose: "life", text: next, source: old, position, conditions: ["下午三点"] }] });
  }, req => {
    updated = amendedIn(req, selected, next);
    assert.equal(updated.id, old.id);
    assert.ok(updated.version > old.version);
    return schedule(selected, old);
  }, req => {
    output(req, true);
    return schedule(selected, updated);
  }, req => {
    output(req, true);
    assert.deepEqual(f.reminders(), []);
    return schedule(next, updated);
  }, commit(), req => {
    const { status, pending } = JSON.parse(output(req));
    assert.equal(status, "applied");
    assert.deepEqual(find(pending, second).conditions.map(c => c.authored), [detail]);
    return finish();
  });
  assert.deepEqual(f.reminders(), [[next, stamp(15)]]);
  assert.deepEqual(f.jobs().map(w => [w.id, w.title, w.state, w.details]), held.map(w => w.title === first
    ? [w.id, next, "completed", ["下午三点"]] : [w.id, second, "open", [detail]]));
});

test("a held addition without a repeated title needs both current versions after pause and resume", async t => {
  const f = await listed(t);
  await f.send("再单独记一件还相机。", ask("new"), finish());
  f.restart();
  const before = f.jobs();
  let text: string, previous: { new: SourceRef[] }, current: SourceRef;
  const add = (source: SourceChoice) => tool("update_work", {
    parts: [{ purpose: "life", text, source, conditions: ["下午三点"] }],
  });
  await f.send("先把列表第二件暂停再恢复。原来两件都保留，刚才另外说的那件下午三点提醒我。",
    tool("search_work"), req => {
      const groups = searched(req);
      const order = groups[0]!.reference![0]!.order!.options;
      const job = find(groups, order[1]!);
      assert.equal(job.text, second);
      text = job.unresolved![0]!.text;
      assert.equal(text, next);
      return add("new");
    }, req => {
      const row = choiceFor(req, text);
      assert.ok(row.create);
      previous = row.create;
      assert.equal(previous.new.length, 2);
      return tool("control_work", { op: "pause", ...replaceIn(req, second, text) });
    }, req => {
      const paused = find(JSON.parse(output(req)).pending, second);
      assert.equal(paused.state, "paused");
      return tool("control_work", { op: "resume", ...paused.source });
    }, req => {
      const resumed = find(JSON.parse(output(req)).pending, second);
      assert.equal(resumed.state, "open");
      current = resumed.source;
      assert.ok(previous.new.some(s => s.id === current.id && s.version < current.version));
      return add(previous);
    }, req => {
      output(req, true);
      assert.equal(f.jobs().length, 2);
      assert.deepEqual(f.reminders(), []);
      return add("new");
    }, req => {
      const row = choiceFor(req, text);
      assert.ok(row.create);
      assert.equal(row.create.new.length, 2);
      assert.deepEqual(row.create.new.find(s => s.id === current.id), current);
      return add({ ...row.create, request: "原来两件都保留，刚才另外说的那件下午三点提醒我。" });
    }, req => {
      const added = find(JSON.parse(output(req)).pending, text);
      assert.ok(!before.some(w => w.id === added.source.id));
      return schedule(added.text, added.source);
    }, commit(), req => {
      assert.equal(JSON.parse(output(req)).status, "applied");
      return finish();
    });
  assert.deepEqual(f.reminders(), [[next, stamp(15)]]);
  assert.deepEqual(f.jobs().filter(w => w.state === "open").map(w => [w.id, w.title, w.details]),
    before.map(w => [w.id, w.title, w.title === second ? [detail] : undefined]));
});
