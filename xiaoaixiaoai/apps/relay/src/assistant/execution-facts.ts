import {
  isRuntimeId, isRuntimeRequestId, type Affair, type Agent, type AssistantAction,
  type AssistantItem, type BriefSource, type Reminder,
} from "@xiaoaixiaoai/protocol";
import type { ActionCards } from "./action-cards.ts";
import { followHistory, sameOrigin } from "./affairs.ts";
import { appointmentTime, appointmentVersion } from "./personal-schedule.ts";
import { appointmentConditions, appointmentHistory, appointmentNames, appointmentOrigins, priorAppointments } from "./appointment-history.ts";
import { fmtTime } from "./assistant-format.ts";
import type { lifeReceipts } from "./work-history.ts";
import { retiredRows, withdrawnTimes } from "./retired-conditions.ts";
import type { StoredAffair } from "./agenda.ts";
import type { AssistantHost } from "./assistant-ports.ts";
import type { DraftControls } from "./draft-controls.ts";
import { deliveryInventory } from "./delivery-inventory.ts";
import type { ToolDef } from "./llm.ts";
import { isCredential } from "./memory.ts";
import type { Permissions, SupervisionHistoryScope } from "./permissions.ts";
import type { Supervisions } from "./supervisions.ts";
import { summarizeSupervision } from "./supervision-review.ts";
import { sourceFor, validPage, type ProjectView } from "./project-bindings.ts";
import { clip } from "./speech.ts";
import { materialQuote, type ToolMaterial, type ToolMaterials } from "./tool-material.ts";
import { timeZone } from "./timezone.ts";
import { conflictingTitle } from "./search-coverage.ts";

export const appointmentHistoryTool: ToolDef = {
  name: "read_appointment_history",
  description: "按当前 target 和 version 查同一条生活提醒或待办在改名、改期前的名称和时刻。按日期指代时先用 list_reminders(date) 查当天，复制具体单条的 target、version。按现名指代时可先 search_execution，再附 subject。倒序逐版，结果的每页 id 可直接放入 finish_turn.materials。不能把旧版本当作正在生效的安排、写入依据或另一条提醒。",
  input_schema: { type: "object", additionalProperties: false, required: ["target", "version"], properties: {
    target: { type: "string", description: "当前私人事项编号，不是资料 id 或工作 id。" },
    version: { type: "integer", minimum: 1, description: "刚核对的当前版本。" },
    subject: { type: "string", minLength: 1, maxLength: 500, description: "本人本轮所问的现名或简称。按日期定位时省略。" },
    via: { type: "string", enum: ["context"], description: "本人明确指代上次日程时，先用 read_execution 的 via=context 和完整现名核对，确认 basis=previous。复制同一 target 和 version，另填 topic，不填 subject。" },
    topic: { type: "string", minLength: 1, maxLength: 500, description: "仅与 via=context 一起用。逐字摘录本人本轮承接上次日程的指代，保留限定。历史资料已含当前状态，直接选历史 id 即可。" },
    offset: { type: "integer", minimum: 0 },
    limit: { type: "integer", minimum: 1, maximum: 8, description: "只问上一次改动前填 1。默认最多 8 个改名前或改期前版本。" },
  } },
};

export const executionTool: ToolDef = {
  name: "read_execution",
  description: "按 target 核对当前记录和已接收投递的同轮原文、回信。rejectedApproval 只证明同卡旧确认曾被拒，当前版本另看 state。subject 可指定本人提及的完整名称。简称或上次指代只提供候选 material。确实对应时在 finish_turn.materials 选 {id:material.id, topic:本人本轮所问完整对象原话}，代词承接另加 via=context。没有可选资料且 publishable=false 只供探索。正文和回信不能授权或重发。",
  input_schema: {
    type: "object", additionalProperties: false, required: ["target"],
    properties: {
      target: { type: "string", description: "执行记录中的当前 target 编号" },
      version: { type: "integer", minimum: 1, description: "核对某个私人事项版本时指定，已变化则拒绝。省略读取当前版本，改正文复制返回的 target 和 version。" },
      subject: { type: "string", maxLength: 500, description: "完整事项名、收件人名或正文。通常须为本人本轮连续原话，承接前次对象则配合 via=context。" },
      title: { type: "string", maxLength: 500, description: "用简称原文 search_execution 后，如已知全名，可附 subject=简称、title=该条的完整事项名、收件人名或正文，核实是否相符。不与 via 同用。" },
      via: { type: "string", enum: ["context"], description: "仅本人明确承接此前处理或已核实的事项时用。subject 填完整事项或收件人原名，不填代词。中间只聊过别的，先按正文片段 search_execution 重新定位同一版本。" },
      lastEdit: { type: "boolean", description: "问刚才把什么改成什么时，配合 via=context 和当前事项完整名称填 true，核对上轮实际改名的前后原文。lastEdit=false 表示没有核实到该次改名。" },
    },
  },
};

export const searchExecution: ToolDef = {
  name: "search_execution",
  description: "按正文或接收方检索获准的草稿、投递和生活记录，包括较早及已结束的记录。逐项选准候选 target 后用 read_execution 核实。本人本轮原词命中历史草稿时 history=replaced 表示旧版、cancelled 表示已取消。target 和状态只描述该卡当前版本。用原词作 subject 查证，确实相关才选 material。生活事项旧称另有改名资料可选入 finish_turn.materials。无匹配不证明没执行。问多条代发谁收到、哪些不确定时，用 deliveries 查本机记录，按范围选汇总 id 或含逐条收件人的 list。需核实原文、回信再用 read_execution。",
  input_schema: {
    type: "object", additionalProperties: false, required: ["query"],
    properties: {
      query: { type: "string", minLength: 1, maxLength: 120, description: "默认检索词。汇总时逐字取本人本轮询问范围的短语，此时不按关键词过滤。" },
      deliveries: { type: "string", enum: ["all", "same_body"], description: "仅汇总代发时填写。all 查本人当前可查的全部代发卡，含草稿。same_body 配 target，查与该版本完整可读正文相同的各条，可能跨批次。只问某个对象时省略。" },
      target: { type: "string", description: "仅 same_body 必填。先核对所指消息，复制当前投递版本 target。" },
      offset: { type: "integer", minimum: 0 },
    },
  },
};

type Ports = {
  handoffs?: Supervisions["visible"];
  permissions: Pick<Permissions, "owner" | "check">;
  drafts: Pick<DraftControls, "belongsTo" | "priorApprovals" | "rejectedApprovalAt" | "historicalMatch">;
  cards: Pick<ActionCards, "findAction" | "paused" | "readback" | "archived" | "forViewer">;
  items: () => readonly AssistantItem[];
  affairs: () => readonly StoredAffair[];
  reminders: () => readonly Reminder[];
  view: ProjectView;
  ask?: AssistantHost["call"];
  now: () => number;
};
type DeliveryState = Exclude<AssistantAction["state"], "done"> | "paused" | "accepted" | "rejected";
export type DeliveryFact = {
  kind: "send";
  // card survives correction. target is the exact version used by the tools.
  card: string;
  target: string;
  recipient: string;
  agent: string;
  state: DeliveryState;
  /** This version superseded earlier confirmations of this card only. */
  priorApprovals?: "invalidated";
  /** Last rejected confirmation on this card. Independent of current delivery. */
  rejectedApproval?: { at: number; reason: "superseded"; submitted: false };
  /** A prior, unsent body is available for this owner to inspect. */
  archived?: true;
  createdAt: number;
  dueAt?: number;
  turnId?: string;
  originalId?: string;
  replyId?: string;
  window: "unverified";
};
type LifeFact = Pick<Affair, "state" | "createdAt" | "dueAt" | "reportedAt"> & {
  kind: "reminder" | "todo";
  target: string;
  version?: number;
  agent?: string;
  until?: Reminder["until"];
};
type Detail = (DeliveryFact & { readback?: "reply" | "original" | "unverified" | "unavailable"; reply?: string }
  | LifeFact) & { body?: string };

function deliveryFact(it: AssistantItem, paused: boolean, agent: Agent): DeliveryFact {
  const a = it.action!;
  const d = a.delivery;
  const fact: DeliveryFact = {
    kind: "send", card: it.id, target: a.id, agent: agent.key, recipient: a.agentTitle || agent.title || agent.key,
    createdAt: a.createdAt, dueAt: a.dueAt, state: "unknown", window: "unverified",
  };
  if (paused) fact.state = "paused";
  else if (a.state === "cancelled") fact.state = "cancelled";
  else if (a.state === "pending" || a.state === "expired" || a.state === "running") fact.state = a.state;
  else if (a.state === "failed") fact.state = d?.status === "rejected" ? "rejected" : "failed";
  else if (a.state === "queued" && d?.status === "queued") fact.state = "queued";
  else if (a.state === "done" && d?.status === "accepted" && isRuntimeRequestId(d.requestId) && isRuntimeId(d.turnId)) {
    fact.state = "accepted";
    fact.turnId = d.turnId;
    const event = (id?: string) => typeof id === "string" && !!id.trim() && id.length <= 256 &&
      id !== a.replyToEventId && id !== a.after;
    if (event(d.originalId)) {
      fact.originalId = d.originalId;
      if (event(d.replyId) && d.replyId !== d.originalId) fact.replyId = d.replyId;
    }
  }
  return fact;
}

type Appointment = Affair & Pick<Reminder, "until">;

function lifeFact(a: Appointment): LifeFact {
  return {
    kind: a.kind === "todo" ? "todo" : "reminder", target: a.id, state: a.state,
    createdAt: a.createdAt, dueAt: a.dueAt, reportedAt: a.reportedAt,
    ...(a.agent ? { agent: a.agent, until: a.until } : { version: appointmentVersion(a) }),
  };
}

const safeBody = (body?: string) => body && !isCredential(body) ? body : undefined;

/** A view of live domain records, with no history parser or parallel ledger.
 * Listing never reads a host or attaches an appointment body. The owning
 * device and the admitted read grants remain outside model control. */
export class ExecutionFacts {
  private readonly p: Ports;
  constructor(p: Ports) { this.p = p; }

  private recipient(owner: string, it: AssistantItem, versions: ReadonlyMap<string, number>) {
    if (!this.p.drafts.belongsTo(owner, it)) return;
    const act = it.action!;
    const agent = this.p.view.agents().find(a => a.key === act.agent);
    if (agent && act.origin && sameOrigin(act.origin, agent) && agent.deviceId === act.device &&
        agent.sessionKey && agent.sessionKey === it.agentSessionKey && act.grantVersion !== undefined &&
        versions.get(agent.key) === act.grantVersion) return agent;
  }

  /** Project the very same page as the viewer, including the old,
   * inactive version during review. No inspection or implicit approval. */
  visibleSends(owner: string, items: readonly AssistantItem[], versions: ReadonlyMap<string, number>) {
    if (!this.p.permissions.owner(owner)) return [];
    return items.flatMap(it => this.recipient(owner, it, versions) ? [it.action!.id] : []);
  }

  /** Same owner, version and displayed card as the phone. No hidden
   * provisional revision, cached text, read-back or approval token. */
  timelineCard(owner: string, item: AssistantItem, versions: ReadonlyMap<string, number>) {
    const shown = this.p.cards.forViewer(item);
    const agent = this.recipient(owner, shown, versions);
    if (agent) return deliveryFact(shown, this.p.cards.paused(shown), agent);
  }

  open(owner: string, versions: ReadonlyMap<string, number>, check: () => void, history?: SupervisionHistoryScope) {
    const p = this.p;
    const archives = new Map<string, AssistantItem>();
    // Reading can be exploratory. Only an explicitly selected version may
    // contribute evidence or become a referent for the next turn.
    const reading = (row: Detail, current: () => boolean) => ({
      row, current: () => { verify(); return current(); },
    });
    const verify = () => {
      check();
      if (!p.permissions.owner(owner)) throw new Error("本人身份已变化，未读取记录。");
    };
    const locate = (it: AssistantItem) => {
      const agent = this.recipient(owner, it, versions);
      const act = it.action!;
      if (!agent || p.permissions.check(agent, "read", act.grantVersion) === undefined) return;
      const current = p.cards.findAction(act.id);
      if (current.id !== it.id || current.action?.id !== act.id) return;
      const fact = deliveryFact(current, p.cards.paused(current), agent);
      const prior = p.drafts.priorApprovals(current);
      if (prior) fact.priorApprovals = prior;
      const at = p.drafts.rejectedApprovalAt(owner, current);
      if (at !== undefined) fact.rejectedApproval = { at, reason: "superseded", submitted: false };
      if (fact.state === "expired" && p.cards.archived(owner, current)) fact.archived = true;
      return { it: current, agent: { ...agent }, fact };
    };
    // A choice about an existing confirmation must identify the exact
    // visible control. Unpublished restorations never had a live button.
    const pendingDrafts = (agent: string) => {
      verify();
      return p.items().flatMap(it => {
        const a = it.action;
        if (a?.agent !== agent || a.kind !== "send" || a.state !== "pending") return [];
        const row = locate(it);
        if (row?.it !== it || (row.fact.state !== "pending" && row.fact.state !== "paused")) return [];
        return [{ item: it, fact: row.fact, provisional: p.cards.forViewer(it).action?.id !== a.id }];
      });
    };
    // A read of the latest project reply can return the very event
    // against which a draft was composed. It cannot be its answer. Bind
    // this relation by original event, session, owner and current grant.
    const precedesDraft = (source: BriefSource) => {
      verify();
      if (!source.event || !source.session) return false;
      return p.items().some(item => {
        const action = item.action;
        if (!action || action.kind !== "send" || action.agent !== source.agent ||
            item.agentSessionKey !== source.session ||
            (action.replyToEventId ?? action.after) !== source.event) return false;
        const row = locate(item);
        return row?.fact.state === "paused" || row?.fact.state === "pending" || row?.fact.archived;
      });
    };
    const personal = () => {
      const entries: Appointment[] = p.affairs().filter(a => !a.agent && (a.kind === "reminder" || a.kind === "todo"));
      for (const r of p.reminders()) {
        if (!r.agent || !r.until || !r.grantVersion || versions.get(r.agent) !== r.grantVersion) continue;
        const agent = p.view.agents().find(a => a.key === r.agent);
        if (agent && p.permissions.check(agent, "read", r.grantVersion) !== undefined)
          entries.push({ ...r, kind: "reminder", state: "waiting" });
      }
      return entries.sort((a, b) => a.createdAt - b.createdAt);
    };
    // A prompt is paged. The runtime's privacy and publication decisions
    // must also see a current card outside that page.
    const exposure = () => {
      verify();
      return p.items().flatMap(it => locate(it)?.fact ?? []);
    };
    // Never infer a target from recency. The signed assignment survives
    // interruptions and a restart. Detailed reads use the same record.
    const handoffs = () => p.handoffs?.(versions, history) ?? [];
    const handoffIndex = (entry: ReturnType<typeof handoffs>[number]) => {
      const s = summarizeSupervision(entry);
      return { id: s.id, agent: s.agent, goal: clip(s.goal, 220),
        ...(entry.historyOnly && { historyOnly: true, availability: "仅可回顾已存交接，当前无法核实原会话最新进展" }),
        assignment: entry.assignment && { project: entry.assignment.project, role: entry.assignment.role },
        confirmedAt: s.confirmedAt, expiresAt: s.expiresAt, endedAt: s.endedAt, endReason: s.endReason,
        ...(s.handover && { handover: { state: s.handover.state,
          ...("decision" in s.handover && { decision: s.handover.decision }) } }),
        ...(entry.legacyReceiptOnly ? { legacyReceiptOnly: true } :
          { reads: s.reads, reviews: s.reviews, missed: s.missed, failed: s.failed }),
        detail: "list_supervisions" };
    };
    const snapshot = () => {
      const deliveries = exposure();
      const life = personal().map(lifeFact);
      const watches = handoffs();
      return {
        checkedAt: p.now(),
        ...(watches.length && { handoffs: watches.slice(0, 8).map(handoffIndex), moreHandoffs: watches.length > 8 }),
        deliveries: deliveries.slice(-20), life: life.slice(-20),
        omitted: { deliveries: Math.max(0, deliveries.length - 20), life: Math.max(0, life.length - 20) },
      };
    };
    // Scope membership is checked against exactly the same owner, grant,
    // original conversation and current version as an individual read.
    // Never export the message bodies to an inventory, even for equality.
    const inventory = (input: Record<string, unknown>, raw: string) => deliveryInventory(input, raw, target => {
      const collect = () => {
        verify();
        const rows = new Map<string, NonNullable<ReturnType<typeof locate>>>();
        for (const item of p.items()) {
          const row = locate(item);
          if (row) rows.set(row.fact.target, row);
        }
        if (!target) return [...rows.values()];
        const visibleBody = ({ fact, it }: NonNullable<ReturnType<typeof locate>>) =>
          fact.state === "cancelled" || (fact.state === "expired" && !fact.archived)
            ? undefined : safeBody(it.action!.text);
        const anchor = rows.get(target);
        const body = anchor && visibleBody(anchor);
        return body?.trim() ? [...rows.values()].filter(row => visibleBody(row) === body) : [];
      };
      const rows = collect();
      if (target && !rows.length) throw new Error("未核实这版消息的可读正文，无法查同文投递。");
      const facts = rows.map(r => r.fact);
      const current = () => {
        const latest = collect();
        return latest.length === rows.length && latest.every(({ it, fact }, i) =>
          it === rows[i]!.it && JSON.stringify(fact) === JSON.stringify(rows[i]!.fact));
      };
      return { facts, current };
    });
    // History can help locate the exact card, never supply a body or a
    // receipt. Recheck the same grant, session and version at publication.
    const historical = (target: string, query: string) => {
      verify();
      const item = p.items().find(i => i.action?.id === target);
      const row = item && locate(item);
      if (row) return p.drafts.historicalMatch(owner, row.it, query.trim());
    };
    const search = ({ query, offset = 0 }: Record<string, unknown>, raw: string) => {
      verify();
      if (typeof query !== "string" || !query.trim() || query.length > 120 || typeof offset !== "number" ||
        !Number.isSafeInteger(offset) || offset < 0) throw new Error("请提供检索原文和有效位置。");
      const matches = (text?: string) => safeBody(text)?.toLowerCase().includes(query.trim().toLowerCase());
      const rows = [
        ...personal().filter(a => matches(a.text)).map(lifeFact),
        ...p.items().flatMap(it => {
          const row = locate(it);
          if (!row) return [];
          const { fact } = row;
          const visible = fact.archived || (fact.state !== "expired" && fact.state !== "cancelled");
          if (matches(fact.recipient) || (visible && matches(row.it.action!.text))) return [fact];
          if (!raw.includes(query)) return [];
          const history = p.drafts.historicalMatch(owner, row.it, query.trim());
          return history ? [{ ...fact, history }] : [];
        }),
      ].sort((a, b) => b.createdAt - a.createdAt);
      const found = handoffs().filter(s => [s.goal, s.scope, s.assignment?.project, s.assignment?.role,
        s.handoff?.acceptance].some(matches));
      return { candidates: rows.slice(offset, offset + 20),
        ...(found.length && { handoffs: found.slice(offset, offset + 20).map(handoffIndex) }),
        nextOffset: Math.max(rows.length, found.length) > offset + 20 ? offset + 20 : undefined };
    };
    // A contextual question can name neither endpoint. Only the two
    // adjoining owner citations of the just-applied edit may answer it.
    // Merely listing the row later does not confer access to the old name.
    const lastEdit = (target: string, previous: (origin: string) => boolean) => {
      verify();
      const entry = p.affairs().find(a => a.id === target && !a.agent && (a.kind === "todo" || a.kind === "reminder"));
      if (!entry) return;
      const pair = () => {
        verify();
        if (!p.affairs().includes(entry)) return;
        const [after, before] = appointmentNames(entry, owner, p.items());
        if (!after || !before?.ref.following || after.ref.version !== appointmentVersion(entry) ||
            !previous(after.ref.item)) return;
        return { before, after };
      };
      const found = pair();
      if (!found) return;
      const text = "上次将" + materialQuote(found.before.text) + "改成了" + materialQuote(found.after.text) + "。";
      return { text, current: () => {
        const now = pair();
        return now?.before.ref === found.before.ref && now.after.ref === found.after.ref;
      } };
    };
    // This is a separate read from the preflight witness. It cannot
    // authorize an edit, publish the target by default or select a job.
    const revisions = ({ target, version, subject, offset = 0, limit = 8 }: Record<string, unknown>,
      raw: string, menu: Pick<ToolMaterials, "listedOnDay">, savedLife: () => ReturnType<typeof lifeReceipts>,
      context?: { topic: string; current: () => boolean }) => {
      verify();
      if (typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0 ||
          typeof limit !== "number" || !Number.isSafeInteger(limit) || limit < 1 || limit > 8)
        throw new Error("请按 nextOffset 续查，每页最多 8 个旧版本。");
      const entry = p.affairs().find(a => a.id === target && !a.agent && (a.kind === "reminder" || a.kind === "todo"));
      if (!entry || version !== appointmentVersion(entry) || !safeBody(entry.text))
        throw new Error("未核对到这个私人事项版本，请重新读取当前记录。");
      const named = context ? undefined : subject ?? (raw.includes(entry.text) ? entry.text : undefined);
      const day = !context && named === undefined && menu.listedOnDay(entry.id, version);
      if (context) {
        if (isCredential(context.topic) || !context.current())
          throw new Error("上次的日程还未核实，请重新核对。");
        // A known old title or a different appointment cannot become a
        // pronoun just because its exact spelling is in this turn.
        const mentions = (s: string) => !!s.trim() && context.topic.includes(s);
        const { names } = appointmentOrigins(entry, owner, p.items(), savedLife().get(entry.id));
        if (names.some(n => n.text !== entry.text && mentions(n.text)) ||
            p.affairs().some(a => !a.agent && (a.kind === "reminder" || a.kind === "todo") &&
              a.text !== entry.text && safeBody(a.text) && mentions(a.text)))
          throw new Error("请按本人提到的名称另查 search_execution，再核对所问事项。");
      }
      if (!context && !day && (typeof named !== "string" || !named.trim() || !raw.includes(named) || named.length > 500 ||
          isCredential(named) || !entry.text.includes(named) || conflictingTitle(raw, entry.text, named)))
        throw new Error("按现名或简称填本轮原话 subject。按日期先用 list_reminders(date) 核对当天单条。按指代先用 read_execution 配合现名和 via=context 核实 basis=previous，再复制 target、version，填 via=context 和 topic=本轮本人指代原话。");
      const inspect = () => priorAppointments(entry, owner, p.items());
      const records = inspect();
      const rows = records.slice(offset, offset + limit);
      // A first saved reminder can have an earlier, explicitly withdrawn
      // owner request. Keep its quotations out of the saved-version log.
      const beforeSaving = () => {
        if (entry.version !== 1 || entry.kind !== "reminder" || entry.dueAt === undefined ||
            entry.titles || entry.revisions || offset) return [];
        const items = p.items();
        const { jobs } = appointmentOrigins(entry, owner, items, savedLife().get(entry.id));
        return jobs.flatMap(({ job }) => withdrawnTimes(entry, job, owner, items)).slice(-8);
      };
      const withdrawn = beforeSaving();
      const times = withdrawn.map(({ old }) => materialQuote(old));
      const next = offset + rows.length;
      const page = { target, version, previous: rows.map(({ version, title, dueAt }) =>
        ({ version, title: materialQuote(title), dueAt })), nextOffset: next < records.length ? next : undefined };
      if (!rows.length && !times.length) return { page: { ...page, instruction: "没有核实到这段旧版本。不能据此认定没有改过。旧称可按本人原话另查 search_execution。" } };
      const zone = timeZone();
      const current = () => {
        verify();
        if (zone !== timeZone() || !p.affairs().includes(entry) || (day && !day()) ||
            (context && !context.current()) ||
            (withdrawn.length && JSON.stringify(beforeSaving()) !== JSON.stringify(withdrawn))) return false;
        const latest = inspect();
        return rows.every((row, i) => {
          const observed = latest[offset + i];
          return observed?.version === row.version && observed.title === row.title && observed.dueAt === row.dueAt;
        });
      };
      const dated = rows.filter(row => row.dueAt !== undefined);
      const dates = dated.map(({ title, dueAt }) =>
        materialQuote(title) + (dueAt === null ? "（未定时间）" : "（" + appointmentTime(dueAt!) + "）"));
      const names = rows.slice(dated.length).map(row => materialQuote(row.title));
      const head = renderExecution({ ...lifeFact(entry), body: entry.text });
      const qualifier = context ? "如果你说的" + materialQuote(context.topic) + "指的是上次那一项，" :
        typeof named === "string" && named !== entry.text ? "如果你说的" + materialQuote(named) + "指的是这一项，" : "";
      const detail = (times.length ? "这是这条提醒首次保存的时间。你之前提过的" + times.join("、") + "在保存前已撤回。" : "") +
        (dates.length ? (offset ? "再往前的安排为" : "上次改动前是") + dates.join("，再往前是") + "。" : "") +
        (names.length ? "更早的旧称有" + names.join("、") + "，当时的时间未核实。" : "");
      const text = qualifier + head + detail;
      return { page: { ...page, ...(times.length && { withdrawnBeforeSave: times,
        instruction: "只有当前版本已保存。withdrawnBeforeSave 是保存前已撤回的原话，不能作为旧提醒、响铃或写入依据。" }) },
        material: { rows: [{ text, current, work: typeof named === "string" ? named : undefined,
          ...(context && { execution: entry.id, timeline: { topic: context.topic, detail } }),
          key: JSON.stringify(["appointment-history", target, version, offset, limit]) }] } };
    };
    // A former name can explain this particular row, never select an
    // executable target or make a same-name sibling disappear. Historical
    // matches are deliberately separate from current search candidates.
    const lifeHistory = ({ query, offset = 0, history: mode }: Record<string, unknown>, raw: string,
      savedLife: () => ReturnType<typeof lifeReceipts>, source: "work" | "execution",
      unfinished?: ToolMaterial): ToolMaterial | undefined => {
      verify();
      if (typeof query !== "string" || !query.trim() || query.length > (source === "work" ? 500 : 120) || !raw.includes(query) ||
          typeof offset !== "number" || !Number.isSafeInteger(offset) || offset < 0) return;
      if (mode === "retired" && source === "work") {
        const completed = retiredRows(owner, raw, query, p.items, selected => {
          verify();
          const receipts = savedLife();
          return p.affairs().flatMap(entry => {
            if (entry.agent || (entry.kind !== "reminder" && entry.kind !== "todo") ||
                (selected && entry !== selected.entry)) return [];
            const jobs = receipts.get(entry.id)?.filter(job => job.retired?.length && (!selected || job === selected.job));
            if (!jobs?.length) return [];
            const origins = appointmentOrigins(entry, owner, p.items(), jobs);
            const aliases = origins.names.filter(n => !n.job).map(n => n.text);
            return origins.jobs.map(({ job }) => ({ job, entry, aliases }));
          });
        });
        const rows = [...unfinished?.rows ?? [], ...completed];
        return { rows: rows.slice(offset, offset + 12), replaces: "retired:" + query + ":" + offset };
      }
      const rows = [];
      const items = p.items();
      const receipts = savedLife();
      let matched = false;
      const term = query.trim().toLowerCase();
      for (const entry of p.affairs()) {
        if (entry.agent || (entry.kind !== "reminder" && entry.kind !== "todo")) continue;
        const origins = appointmentOrigins(entry, owner, items, receipts.get(entry.id));
        const history = origins.names;
        const earlierWork = new Set(history.filter(n => n.job).map(n => n.text));
        const reported = new Set([entry.text]);
        for (const { text, ref, job } of history) {
          if (reported.has(text) || !text.toLowerCase().includes(term)) continue;
          reported.add(text);
          const current = () => {
            verify();
            return p.affairs().includes(entry) &&
              appointmentHistory(entry, owner, p.items(), job && savedLife().get(entry.id))
                .some(n => n.ref === ref && n.text === text && n.job === job);
          };
          const { label, status, when } = appointmentStatus(lifeFact(entry));
          // Several selected names may belong to one row. Group by its
          // identity, never by the current title or the matching fragment.
          const summarize = (former: string[], includeCurrent: boolean) => {
            const titles = former.map(name => materialQuote(name)).join("、");
            const statusLine = includeCurrent ? "这条" + label + status + when + "。" : "";
            if (former.some(name => earlierWork.has(name))) {
              // An earlier request is not proof that an appointment with
              // that title was ever scheduled, let alone cancelled.
              const changed = former.length === 1 ? "这项委托从" + titles + "改为" :
                titles + "都对应同一条" + label + "，现已改为";
              return changed + materialQuote(entry.text) + "，旧版本不再等待办理。" + statusLine;
            }
            const change = former.length > 1 ? titles + "是同一条" + label + "的旧称，现已改为" :
              label + titles + "已在原记录上改为";
            return change + materialQuote(entry.text) + "，旧版不再生效。" + statusLine;
          };
          rows.push({ work: query, current, revision: {
            target: entry.id, version: appointmentVersion(entry), former: text, summarize },
            text: summarize([text], true) });
        }
        if (source !== "work") continue;
        if (origins.jobs.length && entry.text.toLowerCase().includes(term)) matched = true;
        for (const { job, evidence, match, former } of appointmentConditions(entry, origins, items, raw, query)) {
          const current = () => {
            verify();
            if (!p.affairs().includes(entry)) return false;
            const transcript = p.items();
            const record = appointmentOrigins(entry, owner, transcript, savedLife().get(entry.id));
            return appointmentConditions(entry, record, transcript, raw, query)
              .some(n => n.job === job && n.evidence === evidence && n.match === match);
          };
          const { label, status, when } = appointmentStatus(lifeFact(entry));
          const topic = former ? "关于旧称" + materialQuote(former) + "对应的委托，" : "";
          rows.push({ work: query, current,
            key: JSON.stringify(["condition", entry.id, job.source.id, evidence.item, evidence.authored]),
            text: topic + "你在 " + fmtTime(evidence.at) + " 说过" + materialQuote(evidence.authored) + "。",
            condition: { target: entry.id, version: appointmentVersion(entry), title: match,
              status: "当前" + label + materialQuote(entry.text) + status + when + "。" } });
        }
      }
      return { rows: rows.slice(offset, offset + 12), matched, replaces: "life-history:" + source + ":" + query + ":" + offset };
    };
    // Keep other messages in the domain layer. A scoped lookup can test a
    // complete, visible body, but does not put sibling bodies on the wire.
    const related = (row: DeliveryFact) => p.items().flatMap(it => {
      const found = locate(it);
      if (!found || (found.fact.agent !== row.agent && found.fact.recipient !== row.recipient)) return [];
      const { fact } = found;
      return [{ target: fact.target, body: (fact.state === "expired" && !fact.archived) || fact.state === "cancelled"
        ? undefined : safeBody(found.it.action!.text) }];
    });
    // A list, an older turn or a guessed version cannot witness an edit.
    // Reading does not select this row as an answer or authorize a write.
    const appointments = new Map<string, Affair>();
    const appointmentRead = (entry: Affair) => {
      verify();
      return appointments.get(entry.id) === entry && p.affairs().includes(entry);
    };
    const archiveRead = (item: AssistantItem) => {
      verify();
      return !!item.action && archives.get(item.action.id) === item && p.cards.archived(owner, item);
    };
    const read = async (target: unknown, sources: BriefSource[], version?: unknown) => {
      verify();
      const missing = "没有找到获准查看的当前记录，暂时无法核实。";
      if (typeof target !== "string" || !target.trim()) throw new Error(missing);
      const entry = personal().find(a => a.id === target);
      appointments.delete(target);
      archives.delete(target);
      if (version !== undefined && (!entry || entry.agent || version !== appointmentVersion(entry)))
        throw new Error("未核对到这个私人事项版本，请重新读取当前记录。");
      if (entry) {
        const fact = lifeFact(entry);
        const body = safeBody(entry.text);
        if (!entry.agent && body) appointments.set(target, entry);
        return reading({ ...fact, body }, () => {
          const latest = personal().find(a => a.id === target);
          return !!latest && latest.text === entry.text && JSON.stringify(lifeFact(latest)) === JSON.stringify(fact);
        });
      }
      const item = p.items().find(it => it.action?.id === target);
      const row = item && locate(item);
      if (!row) throw new Error(missing);
      const { it, agent, fact } = row;
      const body = (fact.state === "expired" && !fact.archived) || fact.state === "cancelled" ? undefined : safeBody(it.action!.text);
      if (fact.archived && body) archives.set(target, it);
      const capture = (record: AssistantItem, detail: Detail & { kind: "send" }) =>
        reading(detail, () => {
          const current = p.items().includes(record) && locate(record);
          return !!current && current.it === record && current.fact.state === detail.state &&
            current.fact.rejectedApproval?.at === detail.rejectedApproval?.at;
        });
      if (fact.state !== "accepted") return capture(it, { ...fact, body });
      const verifyCard = () => {
        verify();
        if (!p.items().includes(it) || locate(it)?.it !== it) throw new Error("投递记录已变化，请重新核对。");
      };
      const follow = p.affairs().find(f => f.actionId === fact.target && f.agent === fact.agent &&
        f.session === agent.sessionKey && f.turnId === fact.turnId);
      const ask = p.ask;
      let page;
      try {
        page = await p.view.read(agent);
        if (ask && follow) page = await followHistory(follow, page, before => {
          verifyCard();
          return ask(agent.deviceId, "session.events", { agent: agent.key, before, limit: 100 }, 3000);
        });
      } catch {
        verifyCard();
        return capture(it, { ...fact, body, readback: "unavailable" });
      }
      verifyCard();
      if (!validPage(agent, p.view.agents().find(a => a.key === fact.agent), page))
        throw new Error("原会话已变化，未采用这次回读。");
      const evidence = p.cards.readback(it, agent, page);
      verify();
      const updated = locate(evidence.item);
      if (!updated || updated.it !== evidence.item) throw new Error("投递记录已变化，请重新核对。");
      const { originalId, reply } = evidence;
      const add = (event: string, label: string, at?: number) => {
        if (!sources.some(s => s.agent === agent.key && s.session === agent.sessionKey && s.event === event))
          sources.push(sourceFor(agent, fact.recipient + " · " + label, event, at));
      };
      if (originalId) add(originalId, "本次原文", page.events.find(e => e.id === originalId)?.ts);
      if (reply) add(reply.id, "同轮回信", reply.ts);
      const text = safeBody(reply?.text);
      const detail: Detail = {
        ...updated.fact, body, readback: reply ? "reply" : originalId ? "original" : "unverified",
        reply: text ? clip(text, 4000) : undefined,
      };
      return capture(updated.it, detail);
    };
    return {
      precedesDraft, pendingDrafts,
      snapshot, search, inventory, historical, lastEdit, revisions, lifeHistory, related, read, appointmentRead, archiveRead, forget: (target: string) => {
        archives.delete(target);
        appointments.delete(target);
      },
    };
  }
}

function appointmentStatus(row: LifeFact) {
  const label = row.kind === "todo" ? "待办" : "提醒";
  const status = row.state === "cancelled" ? "已取消" : row.state === "paused" ? "已暂停" :
    row.state === "done" ? row.reportedAt ? "已到期并记录提醒" : "已标记完成" : "已保存";
  const when = row.until === "blocked" ? "，等会话需要你处理时提醒" : row.until === "finished"
    ? "，等会话停止工作时提醒" : row.dueAt ? "，约定时间为 " + appointmentTime(row.dueAt) : "";
  return { label, status, when };
}

/** Receives only the internal read() result, never an argument or model prose. */
export function renderExecution(row: Detail): string {
  if (row.kind !== "send") {
    const { label, status, when } = appointmentStatus(row);
    return label + (row.body ? materialQuote(row.body) : "") + status + when + "。";
  }
  // The receipt is for one message, even when its recipient has only one
  // visible card. Never make the recipient itself the scope of the claim.
  const excerpt = row.body ? materialQuote(row.body, 48) : "";
  const recipient = appointmentTime(row.createdAt) + " 创建的消息" + excerpt + "（收件人" + materialQuote(row.recipient) + "），";
  const rejection = row.rejectedApproval
    ? "你点过这张卡的旧确认，" + appointmentTime(row.rejectedApproval.at) + " 被拒绝了，那次点击未发送消息。" : "";
  if (row.state !== "accepted") {
    const status = {
      pending: row.priorApprovals === "invalidated"
        ? "同一张卡的旧确认已失效，只有这版草稿等待你确认，尚未发送。"
        : "草稿等待你确认，尚未发送。",
      paused: "草稿已暂停，旧确认失效，尚未发送。",
      cancelled: "草稿已取消，未发送。", expired: row.archived ? "旧确认已失效，草稿还在，未发送，也没有待执行的发送操作。" : "旧草稿已失效，未发送。",
      running: "正在提交，尚未核实接收，请勿重发。", queued: "电脑已排队，尚未核实接收，请勿重发。",
      unknown: "接收结果未知，请核对原会话，避免重复发送。",
      rejected: "请求被拒绝，未送出。", failed: "提交出错，未核实接收，请先核对原会话。",
    };
    // A draft which never crossed the submit boundary has no original
    // turn to which a reply could belong. Say this for this message only.
    const beforeSubmit = row.state === "pending" || row.state === "paused" ||
      row.state === "cancelled" || row.state === "expired";
    return recipient + status[row.state] + rejection + (beforeSubmit ? "这条消息没有可核实的同轮回信。" : "");
  }
  const read = row.readback === "reply"
    ? "原文已回读。" + (row.reply ? "同轮回信摘录为" + materialQuote(row.reply, 4000) + "。" : "已核实同轮回信，请在原会话查看正文。")
    : row.readback === "original" ? "原文已回读，这次没有核实到完整的同轮回信。"
    : row.readback === "unavailable" ? "本次读取失败，无法核对原文和回信。"
    : "本次还没核实到完整原文和同轮回信。";
  return recipient + "原会话已接收，电脑窗口显示未核实。" + read + rejection;
}
