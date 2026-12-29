import type {
  BriefSource,
  ImageSource,
  ArtworkImage,
  Agent,
  AssistantAction,
  AssistantItem,
  AssistantConfirm,
  LogEntry,
  Device,
  Notice,
  RpcMethod,
  RpcParams,
  RpcResult,
  ServerFrame,
  Supervision,
} from "@xiaoaixiaoai/protocol";
import type { EventQuery, Store } from "../store.ts";
import type { EventInput } from "../eventlog.ts";
import type { LedgerService } from "../ledger/service.ts";
import type { ProjectScope } from "./project-scope.ts";
import type { ProjectCatalog } from "./project-catalog.ts";
import type { Llm, Msg } from "./llm.ts";
import type { Occasion } from "./prompts.ts";
import type { AppointmentScope } from "./appointment-scope.ts";
import type { AppointmentSlot } from "./personal-schedule.ts";
import type { SourceChoice } from "./personal-proposal.ts";
import type { VoiceMood } from "./speech.ts";
import type { Consultation, PublicationLinks } from "./conversation-timeline.ts";
import type { NoticeHeading, NoticeReply, ReviewedNotice } from "./notice-evidence.ts";
import type { SupervisionReview } from "./supervision-review.ts";
import type { SupervisionHistoryScope } from "./permissions.ts";

export interface AssistantHost {
  devices(): Device[];
  agents(): Agent[];
  call<M extends RpcMethod>(
    deviceId: string,
    method: M,
    params: RpcParams<M>,
    timeoutMs?: number,
  ): Promise<RpcResult<M>>;
  toViewers(frame: ServerFrame): void;
  log(msg: string): void;
  /** Structured event log (journal + table); falls back to `log`. */
  event?(e: EventInput): void;
  /** Reads the event log, for the `read_logs` tool. */
  logs?(q: EventQuery): LogEntry[];
  /** The host verifies the exact event and its content-addressed output. */
  image?(agent: Agent, event: string, id: string, version: number): Promise<{ image: ArtworkImage; data: string }>;
  /** Optional WeChat bill & savings budget planning plugin. */
  ledger?: LedgerService;
}

export interface AssistantOptions {
  store: Store;
  host: AssistantHost;
  /** Text model; without it the assistant explains that it is not set up. */
  llm?: Llm;
  model?: string;
  name?: string;
  /** Optional style material; cannot replace the fixed tool/permission/fact rules. */
  persona?: string;
  /** Live calls configured on the relay (`MOSS-Live` / `openai-realtime` / `local`). */
  voice?: boolean;
  /** Local host GPU ASR/TTS available for normal chat dual-track & push-to-talk (`provider === "local"`). */
  chatVoice?: boolean;
  /** Legacy option ignored. A send always requires an authenticated tap. */
  confirm?: AssistantConfirm;
  /** A separately authenticated delivery pipeline can submit release reports. */
  releaseReportsEnabled?: boolean;
  /** Times are tunable for tests. */
  blockedDelayMs?: number;
  doneDelayMs?: number;
  noticeGapMs?: number;
  reminderTickMs?: number;
  supervisionTickMs?: number;
  supervisionTimeoutMs?: number;
  turnTimeoutMs?: number;
  /** A turn shorter than this is not worth a wake-up (a quick question and answer). */
  minTurnMs?: number;
  /** A turn that ended already seen on the desktop counts only when it ran at least this long. */
  deskTurnMs?: number;
  /** This many agents stopping within the window are reported once, together. */
  batchSize?: number;
  batchWindowMs?: number;
  wakeTimeoutMs?: number;
  blockedWakeTimeoutMs?: number;
  wakesPerHour?: number;
  wakesPerDay?: number;
  /** History before this is not given to the model; tests set 0. */
  promptEpoch?: number;
  now?: () => number;
}

/** Sink for proactive notices: phone push channel and an open voice call. */
export type NoticeSink = (notice: Notice) => void;

/** One live call's hooks into the assistant. */
export interface VoiceSink {
  notice(notice: Notice): void;
  /** Agent statuses changed: the snapshot the voice answers from is stale. */
  board?(): void;
}

/** What the voice gets back from a task: the line to say and silent notes for follow-ups. */
export interface Script {
  say: string;
  keep: string;
}

/** Who asked, for the log. */
export interface Asker {
  id: string;
  name: string;
}

/** One run of the model: what it is for and what it really did. */
export interface Turn {
  /** Set by the verified handoff read, never by model prose. */
  supervisionRef?: Pick<Supervision, "id" | "agent" | "session">;
  supervisionHistory?: SupervisionHistoryScope;
  recordSupervisionRead?: SupervisionReview["read"];
  recordSupervisionReview?: SupervisionReview["assess"];
  reminder?: {
    authorize: (text: string, slot?: AppointmentSlot) => (id: string) => void;
    appointments: AppointmentScope;
    source?: SourceChoice;
  };
  /** Captured at admission. A later grant is for a new request only. */
  versions: ReadonlyMap<string, number>;
  /** Authenticated foreground input, never a model-provided identifier. */
  question?: AssistantItem;
  /** Foreground cancellation and handoff expiry also apply after an async read. */
  signal?: AbortSignal;
  /** Valid only for the recipients present when the model saw its board. */
  recipients?: Map<string, () => void>;
  projectScope?: ProjectScope & { projects: ProjectCatalog };
  /** Clickable references seen in this foreground read. Not send receipts. */
  sources?: BriefSource[];
  consulted?: Map<string, Consultation>;
  vision?: import('./image-scope.ts').ImageScope;
  noticeReplies?: Map<string, NoticeReply>;
  occasion: Occasion;
  actions: Pick<AssistantAction, "kind" | "state">[];
  userText?: string;
  supervision?: Supervision;
}

export type PublishNotice = (
  notice: Omit<Notice, "id" | "ts">,
  session?: string,
  sources?: BriefSource[],
) => Promise<void>;
export type Proposal = Omit<AssistantAction, "id" | "state" | "createdAt">;
export type RunModel = (
  messages: Msg[],
  opts: {
    occasion: Occasion;
    question?: AssistantItem;
    imageRef?: ImageSource;
    userText?: string;
    owner?: string;
    presentation?: Pick<AssistantItem, "draftNote">;
    delegated?: boolean;
    signal?: AbortSignal;
    onDraft?: (text: string, steps: string[]) => void;
    /** Only these tools exist for this run. */
    allow?: Set<string>;
    proactive?: {
      targets: { agent: Agent; version: number }[];
      current: () => boolean;
      evidenceOnly?: boolean;
      event: string;
      heading?: NoticeHeading;
      reply?: NoticeReply;
    };
    maxRounds?: number;
    supervision?: Supervision;
    supervisionReview?: SupervisionReview;
  },
) => Promise<{
  supervisionId?: string;
  text: string;
  steps: string[];
  tools: string[];
  sources?: BriefSource[];
  images?: ArtworkImage[];
  imageSources?: ImageSource[];
  notice?: ReviewedNotice;
  revisitMinutes?: number;
  replyOrigin?: AssistantItem["replyOrigin"];
  publication?: PublicationLinks;
  consulted?: Consultation[];
  dialogue?: AssistantItem["dialogue"];
  mood?: VoiceMood;
  /** Recheck the quoted source at deferred voice transcript publication. */
  citationCurrent?: () => boolean;
  /** Exact generated passage, including advice attached separately from speech. */
  aside?: string;
  /** Explicit provider notes. Never taken from a structured reply. */
  keep?: string;
  actions: Turn["actions"];
}>;
