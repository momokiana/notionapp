import assert from "node:assert/strict";
import test from "node:test";
import { reconcileDelivery, type ConvEvent, type Delivery } from "../src/index.ts";

const session = "conversation";
const turnId = "expected";
const receipt: Delivery = { status: "accepted", requestId: "request", turnId };
const question: ConvEvent = { kind: "user_message", ts: 100, id: "q", text: "核对清单", session, turnId };
const answer: ConvEvent = { kind: "assistant_message", ts: 110, id: "a", text: "有四项", session, turnId };
const check = (events: ConvEvent[], d = receipt) => reconcileDelivery(d, session, question.text, events);

test("only one complete input from the accepted turn may anchor a readback", () => {
  const before = { ...answer, id: "older", turnId: "previous" };
  for (const invalid of [
    { ...question, partial: true }, { ...question, truncated: true }, { ...question, synthetic: true },
    { ...question, turnId: "different" }, { ...question, session: "different" }, { ...question, text: "另一条" },
    { ...question, id: " " }, { ...question, id: "x".repeat(257) },
  ]) assert.deepEqual(check([before, invalid, answer]), receipt);
  for (const extra of [
    { ...question, id: "echo" }, { ...before, id: question.id }, { ...answer, id: question.id },
  ]) assert.deepEqual(check([extra, question, answer]), receipt);
  for (const status of ["rejected", "queued", "unknown"] as const) {
    const d = { ...receipt, status };
    assert.deepEqual(check([question, answer], d), d);
  }
  assert.deepEqual(check([before, question, answer]), { ...receipt, originalId: "q", replyId: "a" });
});

test("an ambiguous, earlier, partial or unrelated response never becomes a reply link", () => {
  const read = { ...receipt, originalId: question.id };
  for (const invalid of [
    { ...answer, turnId: "other" }, { ...answer, session: "other" }, { ...answer, text: " " },
    { ...answer, id: "" }, { ...answer, id: "x".repeat(257) },
    { ...answer, truncated: true }, { ...answer, partial: true },
  ]) assert.deepEqual(check([question, invalid]), read);
  assert.deepEqual(check([answer, question]), read);
  assert.deepEqual(check([question, answer, { ...answer, turnId: "other" }]), read);
  assert.deepEqual(check([{ ...question, id: "replacement" }, answer], read), read);
  const verified = check([question, answer]);
  assert.deepEqual(check([], verified), verified);
  assert.deepEqual(check([question, { ...answer, partial: true }], verified), verified);
});
