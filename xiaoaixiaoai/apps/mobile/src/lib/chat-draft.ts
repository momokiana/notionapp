import type { ReplyQuote } from "./quote";

// Track edits independently. Deleting and retyping identical text is a new draft,
// as is explicitly quoting the same message again while a send is pending.
export interface ChatDraft {
  text: string;
  quote: ReplyQuote | null;
  textVersion: number;
  quoteVersion: number;
}

export const emptyChatDraft: ChatDraft = { text: "", quote: null, textVersion: 0, quoteVersion: 0 };

export function editChatText(draft: ChatDraft, text: string): ChatDraft {
  return { ...draft, text, textVersion: draft.textVersion + 1 };
}

export function editChatQuote(draft: ChatDraft, quote: ReplyQuote | null): ChatDraft {
  return { ...draft, quote, quoteVersion: draft.quoteVersion + 1 };
}

export function chatSubmission(draft: ChatDraft, shortcut?: string) {
  return shortcut === undefined
    ? { text: draft.text, quote: draft.quote, submitted: draft }
    : { text: shortcut, quote: null, submitted: null };
}

export function acknowledgeChat(current: ChatDraft, submitted: ChatDraft | null): ChatDraft {
  if (!submitted) return current;
  const next = current.textVersion === submitted.textVersion ? editChatText(current, "") : current;
  return submitted.quote && current.quoteVersion === submitted.quoteVersion ? editChatQuote(next, null) : next;
}
