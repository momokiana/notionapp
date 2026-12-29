import type { ConversationReference } from "./conversation-context.ts";
import type { ScheduleDecision } from "./work-schedule.ts";
import type { DraftScope } from "./draft-instruction.ts";

/** Times and references are decisions of Astra. None of these fields can
 * select an identity, a grant, a send authorization or a remote session key. */
export type SourceRef = { id: string; version: number };
/** For a large set, new is only the bounded preview. The assistant must
 * echo the complete offer, including its turn-local snapshot. */
export type Addition = { new: SourceRef[]; snapshot?: string; request?: string };
export type SourceChoice = SourceRef | "new" | Addition;
export type Report = { at: string; when: "report" | "noReply" | "noResult" } |
  { when: "completion"; condition: string; append?: boolean };
export type AppointmentRef = { target: string; version: number };
export type AppointmentAddition = { snapshot: string; request: string };
export type AppointmentChoice = { retain?: AppointmentRef[] | string; addition?: AppointmentAddition };

/** Both a new pending job and an immediate command can preserve a live
 * appointment. A read of a specific row does not replace the owner's
 * separate instruction to create, or the other way around. */
export function isAppointmentChoice(x: unknown): x is AppointmentChoice & Record<string, unknown> {
  if (!x || typeof x !== "object" || Array.isArray(x)) return false;
  const { retain, addition } = x as AppointmentChoice;
  const valid = (s: unknown, n: number) => typeof s === "string" && !!s.trim() && s.length <= n;
  if (addition !== undefined && (!addition || typeof addition !== "object" ||
    Object.keys(addition).length !== 2 || !valid(addition.snapshot, 240) || !valid(addition.request, 2000))) return false;
  return retain === undefined || (typeof retain === "string" && valid(retain, 240)) ||
    (Array.isArray(retain) && retain.length > 0 && retain.length <= 12 &&
    retain.every(r => r && typeof r === "object" && Object.keys(r).length === 2 && valid(r.target, 240) &&
      Number.isSafeInteger(r.version) && r.version > 0));
}

export type LifeOperation =
  | ({ op: "reminder" | "todo"; text: string; source?: SourceChoice; at?: string;
      basis?: ScheduleDecision["basis"]; resume?: string } & AppointmentChoice)
  | ({ op: "edit"; text: string; at?: string; basis?: ScheduleDecision["basis"] } & AppointmentRef)
  | ({ op: "cancel" | "done" | "pause" | "resume" | "reschedule"; at?: string;
      basis?: ScheduleDecision["basis"] } & AppointmentRef);

export type DraftContent = DraftScope & { source?: SourceChoice; message?: string; instruction?: string; reference?: ConversationReference };
export type WorkOrder = DraftContent & {
  ref: string; report?: Report;
  image?: string;
  /** Set only by the turn's authorized image reader, never accepted as a tool argument. */
  attachment?: import("@xiaoaixiaoai/protocol").ArtworkImage;
  separate?: { snapshot: string; request: string };
};
export interface PersonalProposal {
  continuation?: string;
  work?: WorkOrder | WorkOrder[];
  revision?: DraftContent & { target: string; op?: DraftControl["op"]; report?: Report | null };
  life?: LifeOperation[];
  quietUntil?: string | null;
  briefing?: string | null;
}

export type DraftControl = { target: string; op: "pause" | "cancel" | "resume" };
