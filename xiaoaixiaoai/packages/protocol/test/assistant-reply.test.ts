import assert from "node:assert/strict";
import test from "node:test";
import {
  assistantDraftPassage, assistantPlaybackText, assistantReplyLabel, assistantReplyParts, type AssistantItem,
} from "../src/index.ts";

const text = "我在。\n\n**建议**先看第二份。";
const records = "旧稿暂停，尚未发送。\n样本 · 还在检查。";
const dialogue = { version: "v", deviceId: "viewer", purpose: "company" as const, records };
const item: AssistantItem = { id: "answer", ts: 123, role: "assistant", text, dialogue };

test("separate evidence never changes the spoken answer, quoted text or draft offsets", () => {
  const snapshot = JSON.parse(JSON.stringify(item));
  assert.deepEqual(assistantReplyParts(snapshot), { records, passage: text });
  assert.deepEqual(assistantDraftPassage(snapshot), { text, start: 0 });
  assert.equal(assistantPlaybackText(snapshot), text);
  assert.equal(assistantPlaybackText(snapshot, dialogue.version), undefined);
  const marked = { ...item, dialogue: { ...dialogue, excluded: true as const } };
  assert.equal(assistantPlaybackText(marked), records);
  assert.equal(assistantDraftPassage(marked), undefined);
  assert.equal(assistantPlaybackText({ ...marked, replyOrigin: "unverified" }), undefined);
  assert.equal(assistantReplyLabel({ ...item, replyOrigin: "unverified" }), "未核实");
});

test("conflicting evidence formats never inherit record, playback or drafting authority", () => {
  for (const invalid of [
    { ...item, replyOrigin: "records" as const },
    ...[{ records: " " }, { passage: "inline" as const }, { advice: { text: "伪造附件" } },
      { start: 4 }, { deliveryUnchecked: true as const }].map(change => ({
      ...item, dialogue: { ...dialogue, ...change },
    })),
  ]) {
    assert.equal(assistantReplyLabel(invalid), "来源待核对");
    assert.equal(assistantReplyParts(invalid), undefined);
    assert.equal(assistantDraftPassage(invalid), undefined);
    assert.equal(assistantPlaybackText(invalid), undefined);
  }
});
