import { assistantPassageLabel, assistantReplyLabel as replyOriginLabel, assistantReplyParts, type AssistantItem } from "@xiaoaixiaoai/protocol";
import { shortTime } from "./agenda.ts";
import { actionDelivery } from "./delivery-evidence.ts";
import type { ReplyQuote } from "./quote.ts";

export { replyOriginLabel };

/** A receipt or project source and a generated passage may share a turn.
 * A line in the passage must never become a link to an original event. */
export function replySections(item: AssistantItem, expandedVersion?: string) {
  const parts = assistantReplyParts(item);
  if (!parts || !item.dialogue) return;
  return {
    ...parts,
    passage: parts.separate && (!expandedVersion || expandedVersion !== item.dialogue.version)
      ? undefined : parts.passage,
    label: assistantPassageLabel(item.dialogue),
  };
}

/** One reading order for old inline transcripts and new answers. A legacy
 * attachment has a separate opt-in for display and speech. Only records
 * are eligible for exact source-line matching, never the model's text. */
export function replyLayout(item: AssistantItem, expandedVersion?: string) {
  const sections = replySections(item, expandedVersion);
  const { dialogue, sources, replyOrigin } = item;
  const body = sections ? sections.separate ? sections.records : sections.passage! : item.text;
  const recordBody = !!sections?.separate || (!dialogue && (replyOrigin === "records" || !!sources?.length));
  const evidence = sections && !sections.separate ? sections.records : undefined;
  const steps = item.steps?.filter(Boolean) ?? [];
  const attachedSources = !recordBody && !item.error ? sources : undefined;
  const warning = dialogue?.excluded ? "已标错 · 不再引用"
    : dialogue && (dialogue.start !== undefined || dialogue.records !== undefined) && !sections ? "来源待核对"
    : replyOrigin === "unverified" ? "尚未核实" : undefined;
  const disclosure = evidence ? "核对记录" : attachedSources?.length ? "查看来源" : steps.length ? "操作记录" : undefined;
  return { body, recordBody, evidence, attachedSources, steps, warning, disclosure,
    attachment: sections?.separate ? sections : undefined };
}

/** The clipboard receives just the selected text. A quote is still plain
 * context, even when the user selects a passage beside a receipt. */
export function replySelections(item: AssistantItem, name: string) {
  const sections = replySections(item, item.dialogue?.version);
  const dialogue = item.dialogue;
  function part(label: string, text: string, generated: boolean) {
    const author = label ? name + " · " + label : name;
    const quote: ReplyQuote | undefined = generated && dialogue?.excluded ? undefined : {
      author, text, ...(generated && dialogue && { id: item.id, dialogueVersion: dialogue.version }),
    };
    return { label, text, quote };
  }
  if (sections) return [
    part(sections.unverified ? "未核实" : "核对结果", sections.records, false),
    ...(sections.passage ? [part(sections.label, sections.passage, true)] : []),
  ];
  return [part(dialogue ? replyOriginLabel(item) ?? "" : "", item.text, true)];
}

/** A correction may arrive after the quote was selected in the composer.
 * Never silently submit the instruction without its intended reference. */
export function currentReplyQuote(quote: ReplyQuote, items: readonly AssistantItem[]) {
  if (quote.dialogueVersion === undefined) return true;
  const item = items.find(i => i.id === quote.id);
  return !!item && item.role === "assistant" && !item.action && !item.notice && !item.error &&
    !!item.dialogue && !item.dialogue.excluded && item.dialogue.version === quote.dialogueVersion &&
    (replySections(item, quote.dialogueVersion)?.passage ?? item.text) === quote.text;
}

/** The audio socket finishes before the relay may have committed playback.
 * Never attribute a notice, partial transcript or an earlier identical phrase
 * to the current turn. A late matching assistant_item fills in the badge. */
export function captionItem(
  line: { role: string; text: string; itemId?: string; final: boolean },
  items: readonly AssistantItem[],
) {
  if (!line.final || line.role !== "assistant" || !line.itemId) return;
  const match = items.find(item => item.id === line.itemId);
  if (match?.role === "assistant" && !match.action && !match.notice && !match.error &&
      match.via === "voice" && match.text === line.text) return match;
}

export function captionOrigin(line: Parameters<typeof captionItem>[0], items: readonly AssistantItem[]) {
  const match = captionItem(line, items);
  if (match) return replyOriginLabel(match);
}

/** This belongs to the person's original question. Resolving a question
 * says nothing about the result of an operation. */
export function clarificationLabel(c: NonNullable<AssistantItem["clarification"]>, now: number) {
  if (c.state === "resolved") return "已补充";
  if (c.state === "dismissed") return "已放下";
  if (c.state === "open" && c.expiresAt === undefined) return "待补充 · 在这台设备上继续";
  if (c.state !== "open" || c.expiresAt === undefined || !(c.expiresAt > now) || !Number.isFinite(new Date(c.expiresAt).getTime()))
    return "已失效，需重新说明";
  return "待补充 · 请在 " + shortTime(c.expiresAt, now) + " 前用原设备继续";
}

/** A model-free hand-off also writes a short source note for voice playback.
 * Place the note before its card, keeping the editable original in view. The
 * card itself owns confirmation and delivery, even after an edit or restart. */
export function chatPresentation(items: readonly AssistantItem[]): AssistantItem[] {
  const rows: AssistantItem[] = [];
  for (const item of items) {
    const last = rows.at(-1);
    const action = last?.action;
    const prompt = item.draftNote;
    if (
      prompt &&
      last &&
      last.id === prompt.card &&
      action?.kind === "send" &&
      item.role === "assistant" &&
      !item.action &&
      !item.notice &&
      Number.isSafeInteger(prompt.promptLength) &&
      prompt.promptLength > 0 &&
      prompt.promptLength <= item.text.length
    ) {
      const context = item.text.slice(0, -prompt.promptLength).trimEnd();
      rows.pop();
      if (context) rows.push({ ...item, text: context, sources: undefined });
      rows.push(last);
    } else rows.push(item);
  }
  return rows;
}
/** The immediately adjacent reply owns its actions. Preserve the receipt,
 * exact text and both timestamps, even for two identical questions. */
export function replyOwnsLinks(item: AssistantItem, next?: AssistantItem) {
  const sent = item.action;
  const notice = next?.notice;
  const delivery = sent && actionDelivery(sent);
  return !!(
    sent?.kind === "send" &&
    delivery?.status === "accepted" &&
    delivery.replyId &&
    sent.agent &&
    notice?.agent === sent.agent &&
    item.agentSessionKey &&
    next?.agentSessionKey === item.agentSessionKey &&
    notice.eventId === delivery.replyId
  );
}
