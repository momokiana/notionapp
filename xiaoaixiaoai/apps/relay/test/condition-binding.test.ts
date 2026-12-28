import assert from "node:assert/strict";
import test from "node:test";
import type { LlmRequest } from "../src/assistant/llm.ts";
import { commit, finish, fixture, plan, tool, viewer } from "./commitment-fixture.ts";
import { atOwnerPosition } from "./work-choice-fixture.ts";
import type { WorkSession } from "../src/assistant/work-context.ts";

const scarf = "取围巾", bread = "买面包", parcel = "收快递", condition = "今晚19:23";
const life = (text: string) => ({ purpose: "life", text });
function result(req: LlmRequest) {
  const content = req.messages.at(-1)!.content;
  assert.ok(Array.isArray(content) && content[0]?.type === "tool_result");
  return content[0];
}

for (const toolName of ["ask_owner", "update_work"])
  for (const via of ["ordinal", "rename", "name"] as const)
    test("a deferred condition stays with its chosen source after removing a sibling · " + toolName + " · " + via, async t => {
      const f = fixture(t, []);
      f.enqueue(tool("ask_owner", { need: "defer", mode: "new", parts: [life(scarf), life(bread)] }));
      await f.send("先记下取围巾和买面包，几点晚点说。");
      const work = () => f.assistant.state(viewer.id).works!;
      const [first, second] = work();
      const source = { id: first!.id, version: first!.version };
      const text = via === "rename" ? parcel : scarf;
      const request = (req: LlmRequest, conditions?: string[]) => tool(toolName, {
        parts: [{ ...life(text), ...(via === "rename" ? atOwnerPosition(req, scarf, 1) : { source }), conditions }],
        ...(toolName === "ask_owner" && { need: "defer" }),
      });
      let repaired = false;
      f.enqueue(req => request(req), req => {
        const response = result(req);
        assert.ok(response.is_error);
        const feedback = JSON.parse(response.content);
        assert.equal(feedback.code, "work_conditions_required");
        assert.deepEqual(feedback.parts, [{ index: 0, source }]);
        assert.deepEqual(work(), [first, second]);
        repaired = true;
        return request(req, [condition]);
      });
      if (toolName === "update_work") f.enqueue(finish());
      const about = via === "ordinal" ? "第一件" : via === "rename" ? "第一件换成收快递" : scarf;
      const response = await f.send(about + "就" + condition + "，先别设。");
      assert.ok(repaired, response.text);
      assert.equal(f.pending(), 0);
      assert.equal(work()[0]!.id, first!.id);
      assert.equal(work()[0]!.title, text);
      assert.ok(work()[0]!.details?.some(d => d.includes(condition)));
      assert.deepEqual(work()[1], second);
      assert.deepEqual(f.assistant.state().affairs, []);
      f.enqueue(tool("control_work", { op: "cancel", id: second!.id, version: second!.version }), finish());
      await f.send("第二件取消。");
      const [remaining] = work();
      assert.ok(remaining!.details?.some(d => d.includes(condition)));
      const current = { id: remaining!.id, version: remaining!.version };
      let sawTime = false;
      f.enqueue(req => {
        const visible: WorkSession["visible"] = JSON.parse(req.system.split("按 parts 取原文）")[1]!.split("\n")[0]!);
        const saved = visible.flatMap(g => g.parts).find(p => p.source.id === current.id)!;
        const basis = saved.conditions.filter(c => c.authored === condition).map(({ item, authored }) => ({ item, authored }));
        sawTime = basis.length === 1;
        return plan({ life: [{ op: "reminder", at: "2026-01-05T19:23", text, source: current, basis, resume: "第一件就按说过的时间办吧。" }] });
      }, commit(), finish());
      const done = await f.send("第一件就按说过的时间办吧。");
      assert.ok(sawTime);
      assert.match(done.text, /19:23/);
      assert.deepEqual(f.assistant.state().affairs?.map(a => a.text), [text]);
      assert.deepEqual(work().map(w => w.state), ["completed", "cancelled"]);
      assert.deepEqual(f.sends, []);
    });
