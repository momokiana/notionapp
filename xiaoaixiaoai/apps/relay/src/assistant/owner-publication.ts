import { randomUUID } from "node:crypto";
import { type AssistantItem, type BriefSource } from "@xiaoaixiaoai/protocol";
import type { OwnerPlanning } from "./owner-planning.ts";
import type { MaterialTopic, ToolMaterials } from "./tool-material.ts";
import { extractVoiceMood, noEmoji, type VoiceMood } from "./speech.ts";
import type { ProjectSuggestion } from "./project-consultation.ts";
import type { PublicationLinks } from "./conversation-timeline.ts";

export type Ending = "chat" | "question" | "records" | "quote";
type Passage = NonNullable<AssistantItem["dialogue"]>;
export type Speech = {
  text: string;
  mood?: VoiceMood;
  purpose?: Passage["purpose"];
  citation?: Passage;
  citationCurrent?: () => boolean;
};
type Publication = Pick<AssistantItem, "text" | "replyOrigin" | "dialogue"> & {
  publication?: PublicationLinks;
  mood?: VoiceMood;
  aside?: string; citationCurrent?: () => boolean;
};
type Context = {
  owner: OwnerPlanning;
  deviceId: string;
  sources: BriefSource[];
  materials: ToolMaterials;
  reads: ReadonlySet<string>;
  immediate: string[];
  presentation?: Pick<AssistantItem, "draftNote">;
};
const join = (...lines: (string | undefined)[]) => lines.filter(Boolean).join("\n");

// A model's words are always a conversation. Only the service may supply
// the preceding records, their exact boundary and any original-event links.
export function conversation(raw: unknown): Speech {
  if (typeof raw !== "string") throw new Error("请提供答复正文。");
  const { text, mood } = extractVoiceMood(raw);
  const body = noEmoji(text).trim();
  if (!body) throw new Error("请提供非空的交流内容。");
  return { text: body, mood, purpose: "company" };
}

function compose(records: string, missing: string, speech: Speech | undefined, c: Context): Publication {
  const prefix = join(records, missing);
  if (!prefix && !speech) {
    const read = c.reads.size ? "本轮只查阅了" + [...c.reads].join("、") + "。" : "";
    return { text: join(read, "本轮没有核实到对应的执行记录，暂时无法确认。"), replyOrigin: "unverified" };
  }
  const uncertain = !!missing || c.owner.failed || c.owner.staged;
  if (!speech) return { text: prefix, replyOrigin: !records ? "unverified" : uncertain ? undefined : "records" };
  if (!speech.purpose && !speech.citation) return { text: join(prefix, speech.text) };
  const passage = speech.citation ?? { version: randomUUID(), purpose: speech.purpose!, deviceId: c.deviceId };
  const lead = !prefix || speech.citation ? "" : passage.purpose === "advice" ? "我的建议是，" : "我想说，";
  return {
    text: join(prefix, lead + speech.text),
    mood: prefix ? undefined : speech.mood,
    replyOrigin: prefix ? (uncertain ? "unverified" : undefined) : speech.citation ? "quotation" : "conversation",
    dialogue: { ...passage, ...(prefix && { start: prefix.length + 1, passage: "inline" as const }) },
    aside: prefix ? speech.text : undefined,
    citationCurrent: speech.citationCurrent,
  };
}

/** Resolve every selection before acknowledging a provisional draft. Nothing
 * here can apply a plan. A report, a citation, and a conversation have
 * different authority even when they are presented in the same bubble. */
export function publish(c: Context, kind: Ending, speech?: Speech, input: Record<string, unknown> = {}): Publication {
  const { owner, sources, materials, reads, immediate, presentation } = c;
  const appointments: { target: string; title: string }[] = [];
  const displayedCards: string[] = [];
  const changes = new Set<string>(), recordsToShow = new Map<string, MaterialTopic | undefined>();
  let suggestion: ProjectSuggestion | undefined;
  const extracts = materials.render(input.materials, {
    onSuggestion: value => { suggestion = value; },
    onDeliveryCard: card => displayedCards.push(card),
    onAppointment: a => appointments.push(a), onWork: term => changes.add(term),
    appointmentPrefix: (title, choice) => owner.answers.appointmentPrefix(title, choice),
    onExecution: (target, choice) => recordsToShow.set(target, choice),
    shown: target => owner.answers.has(target),
  });
  if (input.text !== undefined) {
    if (suggestion || typeof input.text !== "string" || input.text.length > 4000)
      throw new Error("请选择一段建议或直接附上答复。");
    speech = conversation(input.text);
  }
  const selected = owner.present(sources, kind === "records", kind === "quote" ? { sources: [] } : input,
    appointments, changes, recordsToShow, suggestion);
  if (selected.advice) speech = { text: selected.advice, purpose: "advice" };
  const more = join(selected.more, ...extracts);
  const question = kind === "question";
  if (!question) owner.acknowledge();
  const missing = selected.missing();
  const receipts = owner.receipts;
  const records = join(...receipts, more);
  const note = presentation?.draftNote;
  if (note && presentation && (more || speech?.text || missing || !owner.endsWithDraft(note.card)))
    delete presentation.draftNote;
  const answer = compose(records, missing, speech, c);
  const focus = owner.focus(appointments, displayedCards);
  if (question || records || missing || !answer.dialogue) {
    answer.publication = {
      kind: question ? "clarification" : focus.cards.length || focus.appointments.length || receipts.length ? "receipt" : "report",
      cards: focus.cards, appointments: focus.appointments,
    };
  }
  owner.session.record({
    reads: [...reads], immediate, ...focus,
    outcome: question ? "clarification" : receipts.length || owner.attempted ? "check_records" : "no_commit",
  }, answer.replyOrigin === "conversation" || answer.replyOrigin === "quotation");
  return answer;
}
