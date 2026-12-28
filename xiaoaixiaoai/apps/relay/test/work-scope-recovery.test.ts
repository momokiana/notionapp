import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import { setImmediate } from "node:timers/promises";
import { Assistant } from "../src/assistant/assistant.ts";
import type { LlmRequest, LlmResult } from "../src/assistant/llm.ts";
import type { SourceRef } from "../src/assistant/personal-proposal.ts";
import type { WorkSession } from "../src/assistant/work-context.ts";
import { commit, finish, fixture, plan, stamp, start, time, tool, viewer } from "./commitment-fixture.ts";
import { atOwnerPosition, atQuestionPosition, choiceFor } from "./work-choice-fixture.ts";
import type { WorkPosition } from "../src/assistant/work-positions.ts";
import { additionFor } from "./appointment-choice-fixture.ts";

const first = "去驿站取雨衣", replacement = "给幼苗浇水", sibling = "给花店送伞";
const constraint = "等店主在店里", when = "下午五点三十五分";
const at = "2026-01-05T17:35";
const life = (text: string, conditions: string[] = []) => ({ purpose: "life", text, conditions });
// The viewer lists recently updated work first. Compare identities without
// letting display order enter the model's choice of subject.
const jobs = (a: Assistant) => a.state(viewer.id).works!.toSorted((x, y) => x.id.localeCompare(y.id));
const schedule = (text: string, source: SourceRef) => plan({ life: [{ op: "reminder", text, source, at }] });
type Pending = WorkSession["visible"];
type Step = LlmResult | ((req: LlmRequest) => LlmResult);
type Fixture = ReturnType<typeof fixture>;

function result(req: LlmRequest, failed = false) {
  const content = req.messages.at(-1)?.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
  assert.equal(!!content[0].is_error, failed, content[0].content);
  return content[0].content;
}

// search_work may append a separate menu of quotable records.
const searched = (req: LlmRequest): Pending => JSON.parse(result(req).split("\n")[0]!);

function find(groups: Pending, text: string) {
  const matches = groups.flatMap(g => g.parts).filter(p => p.text === text);
  assert.equal(matches.length, 1, text);
  return matches[0]!;
}

// Recreate the entire assistant over the same isolated SQLite store. Only
// tool observations from this instance can supply a source to the new script.
function restart(t: TestContext, f: Fixture) {
  const held = jobs(f.assistant);
  f.assistant.close();
  const steps: Step[] = [];
  const failures: unknown[] = [];
  const a = new Assistant({
    store: f.store, now: () => start + 3_600_000,
    llm: async req => {
      try {
        const step = steps.shift();
        assert.ok(step, "unexpected model call");
        return typeof step === "function" ? step(req) : step;
      } catch (error) {
        // A provider error is normally contained by the assistant. Never
        // allow it to hide a failed assertion in the controlled model.
        failures.push(error);
        throw error;
      }
    },
    host: { agents: () => [], devices: () => [], toViewers() {}, log() {},
      async call() { const error = Error("unexpected host call"); failures.push(error); throw error; } },
  });
  t.after(() => a.close());
  assert.deepEqual(jobs(a), held);
  assert.deepEqual(a.state().affairs, []);
  const send = async (text: string, ...script: Step[]) => {
    steps.push(...script);
    a.say(text, viewer);
    await setImmediate();
    if (failures.length) throw failures[0];
    const reply = a.state().items.at(-1)!;
    assert.equal(reply.role, "assistant");
    assert.equal(steps.length, 0, reply.text);
    return reply;
  };
  return { a, send };
}

async function pair(f: Fixture, split: boolean) {
  const a = life(first), c = life(sibling, [constraint]);
  if (split) {
    for (const part of [c, a]) {
      f.enqueue(req => {
        const source = part === c ? "new" : {
          new: (JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!) as Pending)
            .flatMap(g => g.parts.map(p => p.source)), request: "另外提醒我去驿站取雨衣。",
        };
        return tool("ask_owner", { need: "defer", parts: [{ ...part, source }] });
      });
      await f.send(part === c ? "提醒我给花店送伞，要等店主在店里。" : "另外提醒我去驿站取雨衣。");
      f.advance(1000);
    }
    f.enqueue(tool("search_work"), req => {
      const pending = searched(req);
      return tool("ask_owner", { need: "times", options: [first, sibling],
        parts: [c, a].map(({ text }) => ({ ...life(text), source: find(pending, text).source })) });
    });
    const reply = await f.send("还没定时间的是哪两件？");
    assert.equal(reply.text, "「去驿站取雨衣」和「给花店送伞」，分别想定在几点？");
  } else {
    // Persist the model's batch in reverse order. The owner named A first.
    f.enqueue(tool("ask_owner", { mode: "new", need: "defer", parts: [c, a] }));
    await f.send("提醒我去驿站取雨衣、给花店送伞。第二件要等店主在店里。");
  }
  assert.deepEqual(jobs(f.assistant).map(w => [w.title, w.state, w.details]).sort(),
    [[sibling, "open", [constraint]], [first, "open", undefined]].sort());
  f.advance(1000);
}

async function hold(f: Fixture, text: string) {
  const before = jobs(f.assistant);
  f.enqueue(tool("ask_owner", { need: "time", mode: "new", parts: [{ purpose: "life", text: replacement }] }), finish());
  await f.send(text);
  const held = jobs(f.assistant);
  assert.deepEqual(held.map(w => [w.id, w.title, w.state]), before.map(w => [w.id, w.title, w.state]));
  assert.equal(f.pending(), 0, "mode cannot decide that this is an independent job");
  const choice = choiceFor(f.requests.at(-1)!, replacement);
  assert.deepEqual(choice.options.map(o => o.text).sort(), [first, sibling].sort());
  for (const { text, source } of choice.options) {
    const old = before.find(w => w.title === text)!;
    assert.equal(source.id, old.id);
    assert.ok(source.version > old.version);
    assert.equal(source.version, held.find(w => w.id === old.id)!.version);
  }
  assert.deepEqual([f.assistant.state().affairs, f.reads, f.sends], [[], [], []]);
}

for (const split of [false, true]) {
  test("mode new leaves an ordinal correction unresolved across restart · " +
    (split ? "last displayed order across groups" : "original order within a reversed batch"), async t => {
    const f = fixture(t, []);
    await pair(f, split);
    await hold(f, (split ? "按你刚才列的顺序，" : "") + "第一件改成给幼苗浇水。");
    const { a, send } = restart(t, f);
    const before = jobs(a);
    let original: SourceRef, other: SourceRef, current: SourceRef, position: WorkPosition;
    const answer = await send("就刚改过那件，下午五点三十五分办。",
      tool("search_work", { query: replacement }), req => {
        const pending = searched(req);
        assert.equal(pending.length, split ? 2 : 1);
        const refs = pending.flatMap(g => g.reference ?? []);
        assert.ok(refs.some(r => r.authored.includes("第一件改成" + replacement)));
        // The scripted model chooses the relevant order. Runtime order of
        // storage, versions or last focus cannot make that language decision.
        const selected = split ? refs.find(r => r.order)?.order?.options[0]
          : pending.flatMap(g => g.parts).find(p => p.ordinal?.index === 1)?.text;
        assert.equal(selected, first);
        position = split ? atQuestionPosition(pending, first, 1) : atOwnerPosition(req, first, 1).position;
        original = find(pending, selected).source;
        other = find(pending, sibling).source;
        assert.deepEqual(find(pending, sibling).conditions.map(c => c.authored), [constraint]);
        return schedule(replacement, other);
      }, req => {
        assert.equal(JSON.parse(result(req, true)).code, "work_amendment_required");
        return commit();
      }, req => {
        assert.match(result(req, true), /没有可提交/);
        return tool("set_reminder", { text: replacement, in_minutes: 455, source: other });
      }, req => {
        assert.equal(JSON.parse(result(req, true)).code, "work_amendment_required");
        return schedule(first, original);
      }, req => {
        choiceFor(req, replacement);
        return commit();
      }, req => {
        assert.match(result(req, true), /没有可提交/);
        assert.deepEqual(jobs(a), before);
        assert.deepEqual(a.state().affairs, []);
        return tool("update_work", { parts: [{ ...life(replacement, [when]), source: original, position,
          schedule: { at, basis: [{ authored: when }] } }] });
      }, req => {
        const { pending, changes } = JSON.parse(result(req));
        const changed = find(pending, replacement);
        current = changed.source;
        assert.equal(current.id, original.id);
        assert.ok(current.version > original.version);
        assert.deepEqual(changes, [{ source: current, text: replacement, previous: first, created: false }]);
        assert.deepEqual(changed.conditions.map(c => c.authored), [when]);
        assert.deepEqual(find(pending, sibling).conditions.map(c => c.authored), [constraint]);
        assert.doesNotMatch(JSON.stringify(pending), /去驿站取雨衣|unresolved/);
        assert.deepEqual(a.state().affairs, []);
        other = find(pending, sibling).source;
        return schedule(replacement, other);
      }, req => {
        result(req, true);
        return schedule(replacement, original);
      }, req => {
        result(req, true);
        return schedule(replacement, current);
      }, req => {
        assert.match(result(req), /暂存/);
        assert.deepEqual(a.state().affairs, []);
        return commit();
      }, req => {
        const { status, pending } = JSON.parse(result(req));
        assert.equal(status, "applied");
        assert.deepEqual(find(pending, sibling).source, other);
        assert.deepEqual(find(pending, sibling).conditions.map(c => c.authored), [constraint]);
        assert.deepEqual(a.state().affairs!.map(r => [r.text, r.dueAt]), [[replacement, Date.parse(at + "+08:00")]]);
        return finish();
      });
    assert.match(answer.text, /给幼苗浇水[\s\S]*17:35|17:35[\s\S]*给幼苗浇水/);
    assert.doesNotMatch(answer.text, /[？?]|未能完成/);
    assert.deepEqual(jobs(a).map(w => [w.id, w.title, w.state, w.details]), before.map(w => w.title === sibling
      ? [w.id, sibling, "open", [constraint]] : [w.id, replacement, "completed", [when]]));
    const saved = a.state().affairs;
    await send("刚才那件已经好了吗？", plan({ life: [{ op: "reminder", text: first, at }] }), req => {
      result(req, true);
      return schedule(first, other!);
    }, req => {
      result(req, true);
      return finish();
    });
    assert.deepEqual(a.state().affairs, saved);
    await send("剩下那件定在晚上六点。", tool("search_work"), req => {
      const pending = searched(req);
      assert.deepEqual(pending.flatMap(g => g.parts.map(p => p.text)), [sibling]);
      const remaining = find(pending, sibling);
      assert.deepEqual(remaining.source, other);
      assert.deepEqual(remaining.conditions.map(c => c.authored), [constraint]);
      return plan({ life: [{ op: "reminder", text: sibling, source: remaining.source, at: time(18),
        basis: [{ authored: "晚上六点" }],
        addition: additionFor(req, "reminder", "剩下那件定在晚上六点") }] });
    }, commit(), req => {
      const receipt = JSON.parse(result(req));
      assert.equal(receipt.status, "applied");
      assert.deepEqual(receipt.pending, []);
      return finish();
    });
    assert.deepEqual(jobs(a).map(w => [w.id, w.state]), before.map(w => [w.id, "completed"]));
    assert.deepEqual(a.state().affairs!.map(r => [r.text, r.dueAt]).sort(),
      [[replacement, Date.parse(at + "+08:00")], [sibling, stamp(18)]].sort());
  });
}

test("repeating the held wording on a later turn cannot silently overwrite a sibling", async t => {
  const f = fixture(t, []);
  await pair(f, false);
  await hold(f, "第一件改成给幼苗浇水。");
  const { a, send } = restart(t, f);
  const before = jobs(a);
  let refusal: LlmRequest | undefined;
  await send("就刚改过那件（给幼苗浇水），下午五点三十五分办。", tool("search_work"), req => {
    const pending = searched(req);
    return schedule(replacement, find(pending, sibling).source);
  }, req => {
    refusal = req;
    return commit();
  }, finish());
  assert.deepEqual(a.state().affairs, []);
  assert.deepEqual(jobs(a), before);
  assert.equal(JSON.parse(result(refusal!, true)).code, "work_amendment_required");
});

test("a repeated excerpt already assigned by update_work cannot be spent on the other current source", async t => {
  const f = fixture(t, []);
  await pair(f, true);
  await hold(f, "按你上次的顺序，第一件改成给幼苗浇水。");
  const { a, send } = restart(t, f);
  const before = jobs(a);
  let refusal: LlmRequest | undefined;
  await send("就刚改过那件（给幼苗浇水），下午五点三十五分办。", tool("search_work"), req => {
    const pending = searched(req);
    return tool("update_work", { parts: [{ ...life(replacement, [when]), source: find(pending, first).source,
      position: atQuestionPosition(pending, first, 1) }] });
  }, req => {
    const { pending, changes } = JSON.parse(result(req));
    assert.equal(changes[0].previous, first);
    assert.deepEqual(changes[0].source, find(pending, replacement).source);
    return schedule(replacement, find(pending, sibling).source);
  }, req => {
    refusal = req;
    return commit();
  }, finish());
  // A wrong commit displays exactly the requested time and title. Compare
  // both original identities and their conditions, as well as the calendar.
  assert.deepEqual({
    jobs: jobs(a).map(w => [w.id, w.title, w.state, w.details]), affairs: a.state().affairs,
  }, {
    jobs: before.map(w => w.title === first
      ? [w.id, replacement, "open", [when]] : [w.id, sibling, "open", [constraint]]), affairs: [],
  });
  const feedback = JSON.parse(result(refusal!, true));
  assert.equal(feedback.code, "work_amendment_required");
  assert.equal(feedback.parts[0].current, sibling);
  assert.equal(feedback.parts[0].source.id, before.find(w => w.title === sibling)!.id);
});

test("a direct timer can recover in the same turn using only the edited source", async t => {
  const f = fixture(t, []);
  await pair(f, false);
  await hold(f, "第一件改成给幼苗浇水。");
  const { a, send } = restart(t, f);
  const before = jobs(a);
  const timer = (source: SourceRef) => tool("set_reminder", {
    text: replacement, in_minutes: 30, source, basis: [{ authored: "半小时后" }],
  });
  let original: SourceRef, updated: SourceRef;
  const reply = await send("刚改的给幼苗浇水，半小时后提醒。", tool("search_work"), req => {
    const pending = searched(req);
    original = find(pending, first).source;
    return timer(original);
  }, req => {
    assert.equal(JSON.parse(result(req, true)).code, "work_amendment_required");
    assert.deepEqual(jobs(a), before);
    assert.deepEqual(a.state().affairs, []);
    return tool("update_work", { parts: [{ ...life(replacement, ["半小时后"]), ...atOwnerPosition(req, first, 1) }] });
  }, req => {
    const { pending } = JSON.parse(result(req));
    updated = find(pending, replacement).source;
    assert.equal(updated.id, original.id);
    assert.ok(updated.version > original.version);
    return timer(find(pending, sibling).source);
  }, req => {
    const feedback = JSON.parse(result(req, true));
    assert.equal(feedback.code, "work_amendment_required");
    assert.equal(feedback.parts[0].current, sibling);
    assert.deepEqual(a.state().affairs, []);
    return timer(updated);
  }, req => {
    assert.match(result(req), /10:30/);
    return finish();
  });
  assert.match(reply.text, /10:30/);
  assert.deepEqual(a.state().affairs!.map(r => [r.text, r.dueAt]), [[replacement, stamp(10) + 30 * 60_000]]);
  assert.deepEqual(jobs(a).map(w => [w.id, w.title, w.state, w.details]), before.map(w => w.title === sibling
    ? [w.id, sibling, "open", [constraint]] : [w.id, replacement, "completed", ["半小时后"]]));
});

test("two explicit updates to the same wording remain separately executable after recovery", async t => {
  const f = fixture(t, []);
  await pair(f, true);
  await hold(f, "按上次的顺序，第一件改成给幼苗浇水。");
  const { a, send } = restart(t, f);
  const before = jobs(a);
  await send("两件都改成给幼苗浇水，第一件下午五点三十五分，第二件晚上六点，原来的条件保留。",
    tool("search_work"), req => {
      const pending = searched(req);
      return tool("update_work", { parts: [
        { ...life(replacement, ["晚上六点"]), source: find(pending, sibling).source, retireConditions: [],
          position: atQuestionPosition(pending, sibling, 2) },
        { ...life(replacement, [when]), source: find(pending, first).source,
          position: atQuestionPosition(pending, first, 1) },
      ] });
    }, req => {
      const { changes } = JSON.parse(result(req));
      assert.deepEqual(changes.map((c: { previous: string }) => c.previous), [sibling, first]);
      assert.deepEqual(a.state().affairs, []);
      return plan({ life: [
        { op: "reminder", text: replacement, at, source: changes[1].source, basis: [{ authored: when }] },
        { op: "reminder", text: replacement, at: time(18), source: changes[0].source, basis: [{ authored: "晚上六点" }] },
      ] });
    }, req => {
      assert.match(result(req), /暂存/);
      return commit();
    }, req => {
      const { status, pending } = JSON.parse(result(req));
      assert.equal(status, "applied");
      assert.deepEqual(pending, []);
      return finish();
    });
  assert.deepEqual(jobs(a).map(w => [w.id, w.title, w.state, w.details]), before.map(w =>
    [w.id, replacement, "completed", w.title === first ? [when] : [constraint, "晚上六点"]]));
  assert.deepEqual(a.state().affairs!.map(r => [r.text, r.dueAt]).sort(),
    [[replacement, Date.parse(at + "+08:00")], [replacement, stamp(18)]].sort());
});

test("an explicit third job keeps both prior sources and requires their full current versions after a hold", async t => {
  const f = fixture(t, []);
  await pair(f, true);
  await hold(f, "还有给幼苗浇水。");
  const { a, send } = restart(t, f);
  const before = jobs(a);
  const add = (source: unknown) => tool("update_work", { parts: [{ ...life(replacement, [when]), source,
    schedule: { at, basis: [{ authored: when }] } }] });
  let retain: SourceRef[];
  await send("原来两件都留着，刚提的那件是另加的，下午五点三十五分办。",
    add("new"), req => {
      const choice = choiceFor(req, replacement);
      assert.ok(choice.create);
      retain = choice.create.new;
      assert.deepEqual(retain.toSorted((x, y) => x.id.localeCompare(y.id)), before.map(({ id, version }) => ({ id, version })));
      return add({ new: retain.slice(1) });
    }, req => {
      result(req, true);
      return add({ new: retain.map((r, i) => i ? r : { ...r, version: r.version - 1 }) });
    }, req => {
      result(req, true);
      assert.deepEqual(jobs(a), before);
      return add({ new: retain.toReversed(), request: "原来两件都留着，刚提的那件是另加的" });
    }, req => {
      const { pending, changes } = JSON.parse(result(req));
      const added = find(pending, replacement);
      assert.equal(before.some(w => w.id === added.source.id), false);
      assert.deepEqual(changes, [{ text: replacement, source: added.source, created: true }]);
      assert.deepEqual(added.conditions.map(c => c.authored), [when]);
      assert.doesNotMatch(JSON.stringify(pending), /unresolved/);
      assert.deepEqual(a.state().affairs, []);
      return schedule(replacement, added.source);
    }, commit(), req => {
      const { status, pending } = JSON.parse(result(req));
      assert.equal(status, "applied");
      assert.deepEqual(find(pending, sibling).conditions.map(c => c.authored), [constraint]);
      assert.deepEqual(find(pending, first).conditions, []);
      return finish();
    });
  assert.deepEqual(jobs(a).filter(w => w.state === "open").map(w => [w.id, w.title]),
    before.map(w => [w.id, w.title]));
  assert.deepEqual(jobs(a).filter(w => w.state === "completed").map(w => w.title), [replacement]);
  assert.deepEqual(a.state().affairs!.map(r => [r.text, r.dueAt]), [[replacement, Date.parse(at + "+08:00")]]);
});

test("a fresh explicitly attributed addition requires no extra exchange or change to existing jobs", async t => {
  const f = fixture(t, []);
  await pair(f, false);
  const before = jobs(f.assistant);
  f.enqueue(req => tool("ask_owner", { need: "time", mode: "new", focus: replacement,
    parts: [{ ...life(replacement), source: { new: [atOwnerPosition(req, first, 1).source,
      atOwnerPosition(req, sibling, 2).source], request: "再单独加一件给幼苗浇水。" } }] }));
  const answer = await f.send("再单独加一件给幼苗浇水。");
  assert.equal(answer.text, "「给幼苗浇水」想定在几点？");
  const after = jobs(f.assistant);
  assert.equal(after.length, 3);
  assert.deepEqual(after.filter(w => w.title !== replacement), before);
  const added = after.find(w => w.title === replacement)!;
  assert.ok(added && !before.some(w => w.id === added.id));
  assert.equal(added.state, "open");
  assert.equal(added.details, undefined);
  assert.deepEqual(f.assistant.state().affairs, []);
});
