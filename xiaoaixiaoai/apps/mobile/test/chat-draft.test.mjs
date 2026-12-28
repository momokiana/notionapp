import assert from "node:assert/strict";
import test from "node:test";
import { acknowledgeChat, chatSubmission, editChatQuote, editChatText, emptyChatDraft } from "../src/lib/chat-draft.ts";

const quote = { author: "爱弥斯", text: "要继续吗？" };
const draft = editChatQuote(editChatText(emptyChatDraft, "继续"), quote);

test("a successful send consumes only the submitted text and quote", () => {
  const { text, quote: attached, submitted } = chatSubmission(draft);
  assert.equal(text, "继续");
  assert.equal(attached, quote);
  const cleared = acknowledgeChat(draft, submitted);
  assert.equal(cleared.text, "");
  assert.equal(cleared.quote, null);
  assert.equal(draft.text, "继续");
  assert.equal(draft.quote, quote);
});

test("editing text or picking a quote in flight protects that field independently", () => {
  const { submitted } = chatSubmission(draft);
  const edited = acknowledgeChat(editChatText(draft, "第二条消息"), submitted);
  assert.equal(edited.text, "第二条消息");
  assert.equal(edited.quote, null);
  const nextQuote = { author: "我", text: "第二条原话" };
  const changed = acknowledgeChat(editChatQuote(draft, nextQuote), submitted);
  assert.equal(changed.text, "");
  assert.equal(changed.quote, nextQuote);
});

test("retyping the same text and selecting the same quote still count as new edits", () => {
  const { submitted } = chatSubmission(draft);
  const retyped = editChatText(editChatText(draft, ""), draft.text);
  const current = editChatQuote(editChatQuote(retyped, null), quote);
  assert.equal(acknowledgeChat(current, submitted), current);
});

test("suggestions send without a draft quote and cannot clear any existing or newly edited draft", () => {
  for (const message of ["项目简报", draft.text]) {
    const { text, quote: attached, submitted } = chatSubmission(draft, message);
    assert.equal(text, message);
    assert.equal(attached, null);
    assert.equal(acknowledgeChat(draft, submitted), draft);
    const next = editChatText(draft, "继续写");
    assert.equal(acknowledgeChat(next, submitted), next);
  }
});
