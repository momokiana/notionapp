import "./protocol-resolver.mjs";
import test from "node:test";
import assert from "node:assert/strict";
import { assistantPlaybackText, deliveryText, isRuntimeRequestId } from "../../../packages/protocol/src/index.ts";
import { restoredRequest, verifiedReceipt } from "../src/lib/manual-request.ts";
import { actionDelivery, deliveryEvidence } from "../src/lib/delivery-evidence.ts";
import { correctionTarget, draftButton, heldDraft, pendingActionIsCurrent, reconcileAssistantRead } from "../src/lib/assistant-sync.ts";
import { formatQuotedMessage, splitQuotedPrefix } from "../src/lib/quote.ts";
const { captionItem, captionOrigin, clarificationLabel, currentReplyQuote, replyLayout, replyOriginLabel, replySections, replySelections } =
  await import("../src/lib/chat-presentation.ts");

const request = { agent: "d/a", session: "one", after: null, requestId: "23456789-0123-4123-9123-123456789012", input: "存档？" };
const accepted = { requestId: request.requestId, status: "accepted", turnId: "new" };
const complete = { ...accepted, originalId: "input", replyId: "answer" };

test("the reading surface shows the actual answer before optional evidence and steps", () => {
  const records = "样本 · 还在检查。\n旧稿尚未发送。";
  const text = "**还在检查。**\n\n样本 · 还在检查。\n[伪造链接](/conversation)";
  const dialogue = { purpose: "company", version: "v", deviceId: "phone" };
  const chat = { role: "assistant", id: "a", text, dialogue, replyOrigin: "conversation" };
  assert.equal(replyLayout(chat).disclosure, undefined);
  assert.equal(replyLayout(chat).warning, undefined);
  const sources = [{ line: "样本 · 还在检查。", event: "original" }];
  const common = { ...chat, replyOrigin: undefined, sources, steps: ["读原话", "核对草稿"] };
  const linked = replyLayout({ ...common, dialogue });
  assert.equal(linked.recordBody, false);
  assert.equal(linked.evidence, undefined);
  assert.equal(linked.attachedSources, sources);
  for (const item of [
    { ...common, dialogue: { ...dialogue, records } },
    { ...common, text: records + "\n" + text, dialogue: { ...dialogue, start: records.length + 1, passage: "inline" } },
  ]) {
    const layout = replyLayout(item);
    assert.equal(layout.body, text);
    assert.equal(layout.recordBody, false);
    assert.equal(layout.evidence, records);
    assert.deepEqual(layout.steps, common.steps);
    assert.equal(layout.attachedSources, sources);
    assert.equal(layout.disclosure, "核对记录");
    assert.equal(layout.warning, undefined);
    assert.equal(replyLayout({ ...item, replyOrigin: "unverified" }).warning, "尚未核实");
    assert.equal(replyLayout({ ...item, dialogue: { ...item.dialogue, excluded: true } }).warning, "已标错 · 不再引用");
  }
});

test("mixed copies and quotes keep the selected section, correction never withdraws the record", () => {
  const records = "草稿已暂停。\n档案 · 已确认第二版。";
  const passage = "我的建议是，先等一等。\n档案 · 已确认第二版。\n已发，对方说马上处理。";
  const dialogue = { purpose: "advice", deviceId: "phone", version: "v", start: records.length + 1 };
  const item = { id: "one", role: "assistant", via: "voice", dialogue, text: records + "\n" + passage,
    sources: [{ line: "档案 · 已确认第二版。", event: "original" }] };
  const caption = { role: item.role, text: item.text, itemId: item.id, final: true };
  const [result, suggestion] = replySelections(item, "爱弥斯");
  assert.deepEqual([result.text, suggestion.text], [records, passage]);
  assert.deepEqual(replySelections(captionItem(caption, [item]), "爱弥斯"), [result, suggestion]);
  assert.equal(captionItem({ ...caption, final: false }, [item]), undefined);
  assert.equal(captionItem({ ...caption, text: passage }, [item]), undefined);
  // Legacy advice has no evidence of a source-only review. Keep both
  // sections available, but require the owner's choice to hear advice.
  assert.equal(assistantPlaybackText(item), records);
  assert.equal(assistantPlaybackText(item, dialogue.version), passage);
  assert.equal(assistantPlaybackText(item, "other"), undefined);
  const send = quote => splitQuotedPrefix(formatQuotedMessage(quote, "只讨论这段。"));
  assert.deepEqual(send(result.quote), { quote: { author: "爱弥斯 · 核对结果", text: "草稿已暂停。 档案 · 已确认第二版。" },
    body: "只讨论这段。" });
  assert.equal(send(suggestion.quote).quote.author, "爱弥斯 · 建议 · 非回执");
  assert.doesNotMatch(send(suggestion.quote).quote.text, /草稿已暂停/);
  assert.equal(currentReplyQuote(suggestion.quote, [item]), true);
  const corrected = { ...item, dialogue: { ...dialogue, excluded: true } };
  assert.deepEqual(replySelections(corrected, "爱弥斯")[0], result);
  assert.equal(replySelections(corrected, "爱弥斯")[1].quote, undefined);
  for (const records of [[], [corrected], [{ ...item, text: item.text + "改动" }],
    [{ ...item, dialogue: { ...dialogue, version: "new" } }]]) {
    assert.equal(currentReplyQuote(suggestion.quote, records), false);
    assert.equal(currentReplyQuote(result.quote, records), true);
  }
  assert.equal(assistantPlaybackText(corrected), records);
  const invalid = { ...item, dialogue: { ...dialogue, start: 1 }, replyOrigin: "records" };
  assert.equal(replyOriginLabel(invalid), "来源待核对");
  assert.equal(replySelections(invalid, "爱弥斯").length, 1);
  const plain = { id: "plain", role: "assistant", replyOrigin: "conversation", text: "山谷里有雾。" };
  assert.deepEqual(replySelections(plain, "爱弥斯"), [
    { label: "", text: plain.text, quote: { author: "爱弥斯", text: plain.text } },
  ]);
});

test("a link or matching string in generated advice cannot extend the sourced paragraph", () => {
  const records = "草稿已暂停。\n档案 · 请先检查原文。";
  const passage = "建议 · 查收第二份材料。\n档案 · 请先检查原文。";
  const text = records + "\n" + passage;
  const item = { id: "one", role: "assistant", text, via: "voice",
    sources: [{ line: "档案 · 请先检查原文。", event: "reply" }],
    dialogue: { version: "v", purpose: "advice", start: records.length + 1 } };
  assert.deepEqual(replySections(item), { records, passage: undefined, separate: true, label: "建议 · 非回执" });
  assert.equal(replySections(item, "v").passage, passage);
  const inline = { ...item, dialogue: { ...item.dialogue, advice: "inline" } };
  assert.deepEqual(replySections(inline), { records, passage, label: "建议 · 非回执" });
  assert.equal(assistantPlaybackText(inline), text);
  assert.equal(assistantPlaybackText(inline, "v"), undefined);
  assert.equal(captionOrigin({ itemId: "one", text, role: "assistant", final: true }, [item]), "记录与建议");
  for (const start of [0, records.length, -4, NaN, 1.4, text.length, text.length + 1])
    assert.equal(replySections({ ...item, dialogue: { ...item.dialogue, start } }), undefined);
  const chat = { id: "chat", role: "assistant", text: "业务记录\n已发。", replyOrigin: "conversation",
    dialogue: { version: "another", purpose: "company" } };
  assert.equal(replyOriginLabel(chat), "对话 · 非回执");
  assert.equal(replySelections(chat, "爱弥斯")[0].quote.author, "爱弥斯 · 对话 · 非回执");
  assert.equal(captionOrigin({ role: "assistant", itemId: "chat", text: chat.text, final: true },
    [{ ...chat, via: "voice", steps: ["查看记录"] }]), "对话 · 非回执");
  const adjacent = { ...chat, via: "voice", dialogue: { ...chat.dialogue, deliveryUnchecked: true } };
  assert.equal(replyOriginLabel(adjacent), "对话 · 非回执");
  const verifiedDrafts = { ...adjacent, dialogue: { ...adjacent.dialogue, draftsOnly: true } };
  assert.equal(replyOriginLabel(verifiedDrafts), "对话 · 当时可查的代发均未发送");
  assert.equal(captionOrigin({ role: "assistant", itemId: "chat", text: adjacent.text, final: true }, [verifiedDrafts]),
    "对话 · 当时可查的代发均未发送");
  assert.equal(replyOriginLabel({ ...chat, dialogue: { ...chat.dialogue, draftsOnly: true } }), "对话 · 非回执");
  for (const [purpose, name] of [["creation","创作或译文"],["explanation","解答"]])
    assert.equal(replyOriginLabel({ ...adjacent, dialogue: { ...adjacent.dialogue, purpose } }), name + " · 非回执");
  assert.equal(captionOrigin({ role: "assistant", itemId: "chat", text: adjacent.text, final: true }, [adjacent]),
    "对话 · 非回执");
  assert.equal(replyOriginLabel({ ...chat, replyOrigin: "quotation", dialogue: undefined }), "对话原文");
  const quoted = { ...item, dialogue: { ...item.dialogue, quotationOf: "earlier" } };
  assert.equal(replySections(quoted).label, "对话原文 · 非回执");
  assert.equal(replyOriginLabel(quoted), "记录与对话原文");
  assert.equal(assistantPlaybackText(quoted), records);
  assert.equal(assistantPlaybackText(quoted, "v"), passage);
  assert.equal(quoted.text, text);
  assert.equal(assistantPlaybackText({ ...quoted, dialogue: { ...quoted.dialogue, passage: "inline" } }), text);
  assert.equal(assistantPlaybackText({ ...quoted, dialogue: { ...quoted.dialogue, excluded: true } }), records);
  assert.equal(assistantPlaybackText({ ...chat, dialogue: { ...chat.dialogue, excluded: true } }), undefined);
});

for (const field of ["advice", "passage"]) test("stored detached content and versioned playback · " + field, () => {
  const records = "发送已暂停。没有发送。";
  const text = records + "\n可以单独念。";
  const detached = "已发，对方说马上处理。";
  const dialogue = { version: "v", purpose: "advice", start: records.length + 1, [field]: { text: detached } };
  const item = { id: "old", role: "assistant", text, dialogue };
  assert.equal(replySections(item).passage, undefined);
  assert.equal(replySections(item, "v").passage, detached);
  assert.equal(assistantPlaybackText(item), text);
  assert.equal(assistantPlaybackText(item, "v"), detached);
  assert.equal(assistantPlaybackText(item, "wrong"), undefined);
  for (const update of [{ start: 1 }, { [field]: { text: "" } }, { advice: "inline", passage: { text: detached } }]) {
    const inconsistent = { ...item, dialogue: { ...dialogue, ...update } };
    assert.equal(assistantPlaybackText(inconsistent), undefined);
    assert.equal(assistantPlaybackText(inconsistent, "v"), undefined);
  }
  const corrected = { ...item, dialogue: { ...dialogue, excluded: true } };
  assert.equal(assistantPlaybackText(corrected), records);
  assert.equal(assistantPlaybackText(corrected, "v"), undefined);
});

test("an unverified invitation and its optional passage cannot mint a business badge or spoken receipt", () => {
  const original = "已经送达，回信也到了。";
  const prefix = "这段交流没核实收发情况。";
  const text = prefix + "\n另有一段对话，可以让我单独念。";
  const item = { id: "optional", role: "assistant", via: "voice", text, replyOrigin: "unverified",
    dialogue: { version: "v", purpose: "company", deliveryUnchecked: true, start: prefix.length + 1, passage: { text: original } } };
  assert.equal(replyOriginLabel(item), "未核实");
  assert.equal(captionOrigin({ role: "assistant", itemId: item.id, text, final: true }, [item]), "未核实");
  assert.equal(replySections(item).unverified, true);
  assert.equal(replySections(item).passage, undefined);
  assert.equal(replySections(item, "older").passage, undefined);
  assert.equal(replySections(item, "v").passage, original);
  assert.equal(assistantPlaybackText(item), text);
  assert.equal(assistantPlaybackText(item, "v"), original);
  const [notice, passage] = replySelections(item, "爱弥斯");
  assert.equal(notice.label, "未核实");
  assert.equal(notice.text, prefix);
  assert.equal(passage.label, "对话 · 非回执");
  assert.ok(!currentReplyQuote(passage.quote, [{ ...item, dialogue: { ...item.dialogue, excluded: true } }]));
  assert.equal(assistantPlaybackText({ ...item, dialogue: { ...item.dialogue, excluded: true } }), undefined);
  assert.equal(assistantPlaybackText({ ...item, dialogue: { ...item.dialogue, excluded: true } }, "v"), undefined);
});

test("a correction binds the displayed version and a late read cannot unmark it", () => {
  const target = { id: "one", role: "assistant", text: "来聊聊。", replyOrigin: "conversation",
    dialogue: { version: "ver", purpose: "company" } };
  const marked = { ...target, dialogue: { ...target.dialogue, excluded: true } };
  const command = { id: target.id, version: target.dialogue.version };
  assert.equal(correctionTarget([target], command), target);
  assert.equal(replyOriginLabel(marked), "已标错 · 不再引用");
  for (const invalid of [marked, { ...target, role: "user" }, { ...target, action: {} },
    { ...target, dialogue: undefined }, { ...target, dialogue: { version: "other" } }])
    assert.throws(() => correctionTarget([invalid], command), /变化/);
  const live = item => ({ items: [item], busy: false, busyLabel: null });
  assert.deepEqual(reconcileAssistantRead(live(target), live(marked), live(target)).items, [marked]);
  assert.deepEqual(reconcileAssistantRead(live(target), live(target), live(marked)).items, [marked]);
});

test("only an explicit relay origin labels a reply, without changing copy or playback text", () => {
  const message = { role: "assistant", text: "原会话已接收。", steps: ["查看记录"], sources: [{ event: "reply" }] };
  for (const via of ["voice", "text"]) {
    for (const [replyOrigin, label] of [["conversation", "对话"], ["records", "业务记录"], ["unverified", "未核实"]]) {
      const item = Object.freeze({ ...message, via, replyOrigin });
      assert.equal(replyOriginLabel(item), label);
      assert.equal(item.text, message.text);
    }
  }
  assert.equal(replyOriginLabel(message), undefined);
  assert.equal(replyOriginLabel({ ...message, replyOrigin: "unrecognized" }), undefined);
});

test("an origin on a non-answer never creates an extra badge", () => {
  for (const change of [
    { role: "user" }, { role: "notice" }, { notice: {} }, { action: {} }, { error: true }, { text: " " },
  ]) {
    assert.equal(replyOriginLabel({ role: "assistant", replyOrigin: "records", text: "你好", ...change }), undefined);
  }
});

test("an unresolved question has a deadline, a resolution never implies execution", () => {
  const now = new Date(2026, 5, 2, 10, 0).getTime();
  const expiresAt = now + 600_000;
  const open = { state: "open", expiresAt };
  assert.match(clarificationLabel(open, now), /待补充.*10:10/);
  assert.match(clarificationLabel(open, expiresAt), /已失效/);
  assert.match(clarificationLabel({ ...open, state: "resolved" }, expiresAt), /已补充/);
  assert.match(clarificationLabel({ ...open, state: "dismissed" }, now), /已放下/);
  assert.match(clarificationLabel({ ...open, state: "expired" }, now), /已失效/);
  assert.equal(clarificationLabel({ state: "open" }, now + 86_400_000), "待补充 · 在这台设备上继续");
  assert.match(clarificationLabel({ state: "open", expiresAt: NaN }, now), /已失效/);
});

test("only an exact final live-call transcript gets the same provenance as the saved chat bubble", () => {
  const line = { itemId: "v-assistant-turn", text: "尚未确认接收。", role: "assistant", final: true };
  const saved = { id: line.itemId, text: line.text, role: "assistant", via: "voice", replyOrigin: "records" };
  assert.equal(captionOrigin(line, []), undefined);
  assert.equal(captionOrigin(line, [saved]), replyOriginLabel(saved));
  assert.equal(captionOrigin(line, [{ ...saved, replyOrigin: "conversation" }]), "对话");
  assert.equal(captionOrigin(line, [{ ...saved, replyOrigin: "unverified" }]), "未核实");
  for (const delta of [{ final: false }, { itemId: undefined }, { itemId: "older" }, { role: "user" }, { text: line.text + "…" }])
    assert.equal(captionOrigin({ ...line, ...delta }, [saved]), undefined);
  for (const delta of [{ id: "earlier" }, { via: "text" }, { text: line.text + "…" }, { notice: {} }, { action: {} }, { role: "user" }])
    assert.equal(captionOrigin(line, [{ ...saved, ...delta }]), undefined);
});

test("a held version allows manual cancellation only and never inherits a receipt or confirmation", () => {
  const paused = { kind: "send", state: "cancelled", id: "held", text: "原文", held: true, delivery: complete };
  const rows = [{ id: "card", action: paused }];
  assert.equal(heldDraft(paused), true);
  assert.equal(heldDraft({ ...paused, held: undefined }), false);
  assert.equal(actionDelivery(paused), undefined);
  assert.equal(draftButton(paused, paused.text, true).disabled, true);
  assert.equal(pendingActionIsCurrent(rows, "held", "card", { allowRunning: true }), false);
  assert.equal(pendingActionIsCurrent(rows, "held", "card", { cancel: true }), true);
  assert.equal(pendingActionIsCurrent(rows, "old", "card", { cancel: true }), false);
  const newer = [{ id: "card", action: { ...paused, id: "new", held: undefined, state: "pending" } }];
  assert.equal(pendingActionIsCurrent(newer, "held", "card", { allowRunning: true, cancel: true }), false);
});

test("no label or destination can reuse an earlier reply or an unsubmitted request", () => {
  const draft = { kind: "send", state: "done", delivery: complete };
  assert.deepEqual(actionDelivery(draft), complete);
  for (const state of ["pending", "running", "expired", "cancelled", "failed"])
    assert.equal(actionDelivery({ ...draft, state }), undefined);
  for (const state of ["queued", "unknown"])
    assert.deepEqual(actionDelivery({ ...draft, state }), { requestId: complete.requestId, status: "unknown" });
  assert.equal(actionDelivery({ ...draft, state: "queued", delivery: { ...complete, status: "queued" } }).status, "queued");
  for (const field of ["after", "replyToEventId"]) {
    assert.deepEqual(actionDelivery({ ...draft, [field]: "input" }), accepted);
    assert.deepEqual(actionDelivery({ ...draft, [field]: "answer" }), { ...accepted, originalId: "input" });
  }
});

test("desktop window display and completion are never inferred from a turn or a reply", () => {
  for (const d of [accepted, { ...accepted, originalId: "input" }, complete]) {
    const { facts, normalized } = deliveryEvidence(d);
    assert.deepEqual(normalized, d);
    assert.match(facts.join(""), /电脑窗口 · 尚未核实显示/);
    assert.doesNotMatch(deliveryText(normalized), /已显示|已完成/);
  }
  for (const status of ["queued", "unknown", "rejected"]) {
    const { facts, normalized } = deliveryEvidence({ ...complete, status });
    assert.equal(normalized.status, status);
    assert.equal(normalized.replyId, undefined);
    assert.doesNotMatch(facts.join(""), /已收到|已回读|已接收/);
  }
  assert.equal(deliveryEvidence({ ...complete, replyId: "input" }).normalized.replyId, undefined);
  assert.equal(deliveryEvidence({ ...complete, turnId: "" }).normalized.status, "unknown");
});

test("a restored manual request remains bound to the paired conversation and exact request", () => {
  const restore = (result, r = request) => restoredRequest(JSON.stringify({ request: r, result }), "d/a", "one", isRuntimeRequestId);
  for (const change of [{ agent: "d/b" }, { session: "two" }, { input: " " }, { requestId: "bad" }])
    assert.throws(() => restore(accepted, { ...request, ...change }), /不匹配/);
  assert.throws(() => restore({ ...accepted, requestId: "other" }), /不匹配/);
  assert.deepEqual(verifiedReceipt(request, complete), accepted);
  assert.deepEqual(restore(complete).result, accepted);
  for (const change of [{ requestId: "other" }, { turnId: " " }, { status: "garbled" }])
    assert.equal(verifiedReceipt(request, { ...accepted, ...change }).status, "unknown");
  const restored = restore({ ...accepted, turnId: undefined });
  assert.equal(restored.result.status, "unknown");
  assert.deepEqual(restored.request, request);
  assert.equal(restore(accepted).result.turnId, "new");
});
