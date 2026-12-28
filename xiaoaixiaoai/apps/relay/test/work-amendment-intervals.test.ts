import assert from "node:assert/strict";
import test from "node:test";
import { changeAt, measuredExcerpt, verifiedChange } from "../src/assistant/work-time-amendments.ts";
import type { Job } from "../src/assistant/work-book.ts";
import { compareTimeLiteral, timeExcerpt, timeLiteral } from "../src/assistant/work-time-literal.ts";

test("only attributed times can be recovered between consecutive amendments, with or without separators", () => {
  const item = "current", previous = "取相片", title = "寄胶片", sibling = "还书";
  const job: Job = {
    source: { id: "job", version: 2 }, state: "open", body: { purpose: "life", text: title },
    from: { item: "previous", at: 1 }, grants: [], conditions: [], updatedAt: 2,
  };
  const inspect = (raw: string, others = [sibling]) => {
    const incoming = changeAt(job, previous, raw, item, others);
    return {
      carry: verifiedChange([], { raw, incoming }, true, false, "2026-04-01T15:00", [], item),
      quoted: measuredExcerpt(incoming, { item, at: 2, authored: raw }, "下午四点"),
    };
  };
  for (const mark of ["", " ", "，", "。", "、", "：", "\n"]) {
    const named = sibling + mark + previous + "改到下午四点" + title;
    assert.deepEqual(inspect(named), { carry: false, quoted: true }, named);
    const unclear = sibling + mark + "下午四点" + previous + "改成" + title;
    assert.deepEqual(inspect(unclear), { carry: false, quoted: false }, unclear);
    assert.deepEqual(inspect(unclear, [sibling, "下午四点"]), { carry: true, quoted: false }, unclear);
  }
});

for (const [text, parts, minutes] of [
  ["1小时30分钟后", ["1小时", "30分钟后", "0分钟后"], 90],
  ["一小时三十分钟后", ["一小时", "三十分钟后", "十分钟后"], 90],
  ["1 hour 30 minutes", ["1 hour", "30 minutes"], 90],
  ["１小時３０分鐘後", ["１小時", "３０分鐘後"], 90],
  ["1小时 30分钟 20秒", ["1小时 30分钟", "30分钟 20秒", "20秒"], 90 + 1 / 3],
  ["一个半小时后", ["半小时后", "一个半小时后再"], 90],
  ["1.5小时后", ["5小时后", ".5小时后"], 90],
] as const) {
  test("a measured amendment cannot select part of a duration · " + text, () => {
    const raw = "改成寄出胶片，" + text + "再提醒。";
    for (const part of parts) assert.equal(timeExcerpt(raw, part), false, part);
    assert.equal(timeExcerpt(raw, text), true);
    const basis = [{ authored: text }];
    assert.equal(compareTimeLiteral({ in_minutes: minutes }, basis), "consistent");
    assert.equal(compareTimeLiteral({ in_minutes: minutes - 1 }, basis), "conflict");
    assert.deepEqual(timeLiteral(basis), { kind: "duration", milliseconds: Math.round(minutes * 60000) });
  });
}

test("only a whole measurement outside the previous and new titles is selectable", () => {
  const title = "下午四点的那班车", after = "改成取相片。就下午四点，下午四点。";
  const raw = title + after;
  const spans: [number, number][] = [[title.length, raw.length]];
  assert.ok(timeExcerpt(raw, "下午四点", spans));
  assert.equal(timeExcerpt(raw, "四点", spans), false);
  assert.equal(timeExcerpt(raw, "下午四点", [[title.length, title.length + 6]]), false);
  for (const [text, clipped] of [
    ["明天下午四点", "下午四点"], ["下午四点一刻", "下午四点"], ["16:10:30", "16:10"],
    ["16:10 UTC", "16:10"], ["4:10 pm", "4:10"], ["下午四点二十三分", "下午四点二十"],
  ] as const) assert.equal(timeExcerpt(text, clipped), false, text);
});
