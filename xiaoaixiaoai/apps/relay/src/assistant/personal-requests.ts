import type {
  Agent, Affair, AffairCommand, AssistantAction, AssistantItem,
} from "@xiaoaixiaoai/protocol";
import type { ActionCards } from "./action-cards.ts";
import type { StoredAffair } from "./agenda.ts";
import { active, followsTarget } from "./affairs.ts";
import { ACTION_TTL_MS, fmtTime } from "./assistant-format.ts";
import type { DraftControls } from "./draft-controls.ts";
import type { DraftTargets } from "./draft-targets.ts";
import { draftControl } from "./owner-tools.ts";
import type { Permissions } from "./permissions.ts";
import type { PersonalProposal } from "./personal-proposal.ts";
import type { ProjectConsultation } from "./project-consultation.ts";
import type { ConversationReference, DraftMaterial } from "./conversation-context.ts";
import {
  applyAppointment, personalSchedule, reportTerms, scheduleTime, UnverifiedWrite,
} from "./personal-schedule.ts";
import { savedEdit, type SavedEdit } from "./appointment-history.ts";
import { appointmentScope, type AppointmentScope } from "./appointment-scope.ts";
import type { ExecutionFacts } from "./execution-facts.ts";
import { DraftWithheld, rewriteDraft } from "./reply-draft.ts";
import { draftInstruction } from "./draft-instruction.ts";
import type { Llm } from "./llm.ts";
import { isCredential } from "./memory.ts";
import type { ProjectDesk } from "./project-desk.ts";
import type { WorkSession, Selection } from "./work-context.ts";
import { reportLabel, reportReceipt, type RecipientRouting } from "./recipient-routing.ts";

interface Ports {
  now: () => number;
  closed: () => boolean;
  items: () => readonly AssistantItem[];
  affairs: () => readonly StoredAffair[];
  llm: () => Llm | undefined;
  preferences: ProjectDesk["preferences"];
  agentByKey: (key: string) => Agent | undefined;
  manage: (command: AffairCommand) => Promise<void>;
  applyLife: (command: AffairCommand, owner: string) => Promise<Affair | undefined>;
  editLife: (command: SavedEdit) => Affair;
  saveAffair: (a: StoredAffair) => void;
  permissions: Permissions;
  work: RecipientRouting;
  cards: Pick<ActionCards, "reviseDraft" | "halt" | "paused" | "resume" | "renew" | "findAction" | "archived" | "cancel" |
    "sendRequested" | "settleRestoration" | "receiptCurrent" | "supersedeRestoration" | "retireApproval">;
  drafts: Pick<DraftControls, "reviewer" | "owner" | "owned" | "current" | "belongsTo" | "referenced" | "draftProof" | "restoration" | "completionFor">;
}

export type DraftReceipt = {
  note: string; card: string; id: string; recipient?: string; current: () => boolean; observed?: () => void;
};
type Versions = ReadonlyMap<string, number>;
type Plan = ReturnType<PersonalRequests["prepare"]>["plan"];

export class PersonalRequests {
  private readonly ports: Ports;
  private generation = 0;

  constructor(ports: Ports) {
    this.ports = ports;
  }

  clear() {
    this.generation++;
  }

  checkInput(item: AssistantItem) {
    if (!this.ports.drafts.current(item)) throw new Error("已收到新的要求，旧安排不再继续。");
  }

  async sendRequested(owner: string, question: AssistantItem, target: string, versions: Versions, check: () => void) {
    const { drafts, cards } = this.ports;
    const reviewer = drafts.reviewer(question);
    const item = drafts.owned(owner).find(i => i.action?.id === target);
    if (!item || drafts.owner(question) !== owner || !this.visible(item.action!, versions))
      throw new Error("未找到你当前可发送的草稿，未投递。");
    const result = await cards.sendRequested(item, owner, reviewer, () => {
      check();
      this.checkInput(question);
    });
    const action = result.action!;
    return { card: item.id, target, recipient: action.agentTitle, state: action.state,
      status: action.delivery?.status, result: action.result };
  }

  waiting(current: AssistantItem) {
    const owner = this.ports.drafts.owner(current);
    if (!owner || !this.ports.permissions.owner(owner)) return "";
    const live = this.ports.drafts.owned(owner).filter(i => i.action?.state === "pending" &&
      i.action.createdAt + ACTION_TTL_MS > this.ports.now());
    return live.length ? "还有 " + live.length + " 份待确认草稿，未发送。可在卡片上直接取消。" : "";
  }

  private personal(includeClosed = false) {
    return this.ports.affairs().filter(a => !a.agent && (a.kind === "reminder" || a.kind === "todo") &&
      (includeClosed || active(a)));
  }

  appointments(owner: string, raw: string, session: WorkSession, read: AppointmentScope["read"], current: AssistantItem) {
    const entries = this.ports.items();
    const index = entries.indexOf(current);
    const prior = index > 0 ? entries.slice(0, index).findLast(i => i.role === "user")?.id : undefined;
    return appointmentScope({ owner, raw, entries: () => this.personal(true), items: this.ports.items,
      receipts: session.savedLife, read, prior, addressed: session.addressed });
  }

  private visible(item: Pick<AssistantAction, "agent" | "grantVersion">, versions: Versions) {
    const a = item.agent && this.ports.agentByKey(item.agent);
    return !!a && versions.get(a.key) === item.grantVersion &&
      this.ports.permissions.check(a, "read", item.grantVersion) !== undefined;
  }

  /** Carry bodies from this operation's own receipts. Other drafts are
   * references only, retrievable through the scoped execution reader. */
  planningContext(owner: string, versions: Versions, changed?: ReadonlySet<string>) {
    if (!this.ports.permissions.owner(owner)) throw new Error("本人身份已变化，未读取草稿。");
    const drafts = this.ports.drafts.owned(owner).flatMap(it => {
      const action = it.action!;
      if (!this.visible(action, versions) || action.createdAt + ACTION_TTL_MS <= this.ports.now()) return [];
      return [{
        target: action.id, recipient: action.agentTitle,
        ...(changed?.has(it.id) && action.text && !isCredential(action.text) && { body: action.text }),
        state: this.ports.cards.paused(it) ? "paused" : "pending", report: reportLabel(action),
      }];
    });
    const follow = this.ports.affairs().flatMap(f =>
      f.kind === "follow" && active(f) && this.visible(f, versions)
        ? [{ target: f.id, recipient: f.target, state: f.state, report: f.reportedAt ? "" : reportLabel(f) }] : []);
    const { quietUntil, briefing } = this.ports.preferences();
    return { drafts, follow: follow.slice(-20), quietUntil, briefing };
  }

  version(owner: string, except?: string) {
    return JSON.stringify([
      this.generation,
      this.ports.preferences(),
      this.ports.drafts.owned(owner).map(i => [i.action?.id, i.action?.state]),
      this.personal().filter(f => f.id !== except).map(f =>
        [f.id, f.version, f.kind, f.state, f.text, f.dueAt, f.reportedAt]),
      this.ports.affairs().filter(f => f.agent && active(f)).map(f =>
        [f.id, f.state, f.dueAt, f.onlyIfNoReply, f.onlyIfPending, f.onCompletion, f.completionGoal?.version,
          f.reportedAt, f.grantVersion]),
    ]);
  }

  private receipt(item: AssistantItem, note: string, observed?: () => void): DraftReceipt {
    const id = item.action!.id;
    return { note, card: item.id, id, recipient: item.action!.agentTitle, observed,
      current: () => this.ports.cards.receiptCurrent(item) };
  }

  private restoration(question: AssistantItem, item: AssistantItem, note: string) {
    const observed = this.ports.drafts.restoration(question, accepted =>
      this.ports.cards.settleRestoration(item, accepted));
    return this.receipt(item, note, observed);
  }

  private revision(choice: PersonalProposal, owner: string, versions: Versions,
    now: number, selection: Selection, review: ProjectConsultation, archiveRead: (it: AssistantItem) => boolean,
    targets: DraftTargets, material?: DraftMaterial) {
    const change = choice.revision!;
    const archive = this.ports.items().find(i => i.action?.id === change.target && this.ports.cards.archived(owner, i));
    if (archive && change.op !== "cancel" && change.op !== "pause" && (!(change.message || change.instruction) || !archiveRead(archive)))
      throw new Error("需要先用 read_execution 核对旧稿，再按本人本轮要求改写正文。重新确认原稿请用 renew_draft。");
    const draft = archive ?? this.ports.drafts.owned(owner).find(i => i.action?.id === change.target &&
      (change.op || change.message || change.instruction || i.action.state === "pending"));
    if (draft) this.ports.cards.supersedeRestoration(draft);
    const follow = this.ports.affairs().find(f => f.kind === "follow" && f.id === change.target && active(f));
    const subject = draft?.action ?? follow;
    if (!subject?.agent || !this.visible(subject, versions) || ((change.message || change.instruction) && !draft))
      throw new Error("请指定现有工作草稿或跟进的当前编号。");
    const claim = selection.claimDraft(change, subject.agent);
    if (claim && draft?.action?.state === "pending") {
      // The approval is for a specific body. Losing the rest of this plan
      // must not reinstate that approval. Bind the owner's words first,
      // keeping private excerpts separate even on a rejected schedule.
      selection.checkSources([
        ...(choice.life ?? []).flatMap(op => "text" in op ? [{ purpose: "life" as const, text: op.text }] : []),
        ...(change.report?.when === "completion" ? [{ purpose: "notification" as const, text: change.report.condition }] : []),
      ]);
      this.ports.cards.retireApproval(owner, draft);
      targets.observe(draft);
    }
    const terms = change.report === undefined ? {} : reportTerms(change.report, now, selection.quoteCondition,
      draft ? this.ports.drafts.completionFor(change.target) : follow?.completionGoal);
    const check = () => {
      if (material && !material.current()) throw new Error("引用资料已变化，请重新核对。");
      const agent = this.ports.agentByKey(subject.agent!);
      if (!agent || !this.visible(subject, versions) ||
        (archive ? !this.ports.cards.archived(owner, archive) :
          draft && (!this.ports.items().includes(draft) || subject.createdAt + ACTION_TTL_MS <= this.ports.now())) ||
        (follow && (!this.ports.affairs().includes(follow) || !followsTarget(follow, agent))))
        throw new Error("原会话、授权或工作约定已经变化，请重新核对。");
      if (follow || terms.dueAt || terms.onCompletion) {
        this.ports.permissions.require(agent, "follow", subject.grantVersion);
        this.ports.permissions.require(agent, "background", subject.grantVersion);
        if (terms.dueAt || terms.onCompletion) this.ports.permissions.require(agent, "notify", subject.grantVersion);
      }
      if (terms.dueAt && terms.dueAt <= this.ports.now()) throw new Error("汇报时间已过，请重新核对。");
    };
    check();
    const apply = async (current: AssistantItem, signal: AbortSignal, checkAccess: () => void) => {
      check();
      if (change.op) {
        if (draft) return this.control(current, change, signal, versions, checkAccess);
        if (change.op === "resume" && follow?.takeover)
          throw new Error("原会话已有新一轮，请在事务里核对再恢复。");
        await this.ports.manage({ op: change.op, id: change.target });
        return { pause: "工作跟进已暂停。", cancel: "工作跟进已取消。", resume: "工作跟进已恢复。" }[change.op];
      }
      const { instruction, message } = change;
      const rewrite = instruction && draft ? () => {
        const llm = this.ports.llm();
        if (!llm || !draft?.action?.text) throw new Error("无法核对原稿，未作修改。");
        const reply = review.revisionReply(draft, this.ports.drafts.draftProof(draft));
        return rewriteDraft(llm, draft.action.text, draftInstruction(instruction, change.resume), signal, material, reply);
      } : undefined;
      const updated = draft && await this.ports.cards.reviseDraft(owner, draft, { ...terms, ...(message && { text: message }) }, () => {
        checkAccess();
        check();
      }, rewrite, material?.reference, current);
      if (follow) this.ports.saveAffair({ ...follow, ...terms, reportedAt: undefined });
      claim?.(updated?.id ?? change.target);
      const note = [
        (message || instruction) && (draft?.action?.text === updated?.action?.text ? "正文与原稿相同。" : "已更新正文。"),
        change.report === null ? "汇报约定已取消。" : (terms.dueAt || terms.onCompletion) && reportReceipt(terms) + "。",
        draft ? "旧确认失效，请在新草稿上重新确认。没有发消息。" : follow?.state === "paused" && "跟进仍在暂停。",
      ].filter(Boolean).join("");
      return updated ? this.receipt(updated, note) : note;
    };
    return { check, apply, card: draft?.id, target: change.target, recipient: subject.agent };
  }

  /** A prepared plan is single-use and tied to the principal, grant and
   * exact versions visible during this turn. It never approves a send. */
  prepare(session: WorkSession, choice: PersonalProposal, owner: string, now: number, versions: Versions,
    reference: (ref: ConversationReference) => DraftMaterial, review: ProjectConsultation, appointments: AppointmentScope,
    facts: Pick<ReturnType<ExecutionFacts["open"]>, "archiveRead">, currentPlan: () => void, targets: DraftTargets) {
    if (!this.ports.permissions.owner(owner)) throw new Error("需要本人操作。");
    const selection = session.select(choice.continuation);
    const revision = choice.revision && this.revision(choice, owner, versions, now, selection, review, facts.archiveRead, targets,
      choice.revision.reference && reference(choice.revision.reference));
    // A rejected appointment must not hide a pending confirmation from
    // the decision loop. Resolve recipients before validating the agenda.
    const orders = Array.isArray(choice.work) ? choice.work : choice.work ? [choice.work] : [];
    const requests = orders.map(order => this.ports.work.prepare(order,
      reportTerms(order.report, now, selection.quoteCondition), versions, targets,
      order.reference && reference(order.reference)));
    currentPlan();
    const life = personalSchedule((text, slot, source) => selection.claim("life", text, undefined, source, slot),
      choice.life ?? [], now, this.personal(true), { ...appointments, quoteLife: selection.quoteLife });
    const work = orders.map((order, index) => {
      const request = requests[index]!;
      return { request, claim: selection.claimDraft(order, request.agent.key) };
    });
    if (new Set(work.map(w => w.request.agent.key)).size !== work.length)
      throw new Error("请把同一收件人的要求合并成一份草稿。");
    const quiet = choice.quietUntil === null ? 0 : choice.quietUntil ? scheduleTime(choice.quietUntil, now) : undefined;
    if (quiet && quiet > now + 86400000) throw new Error("一次工作静音最长一天。");
    selection.check();
    const preview = [
      ...work.map(({request, claim}) => request.title + (claim ? "的待确认草稿" : "只跟进") + reportLabel(request.terms)),
      revision && "更正工作约定",
      life.length && life.length + " 项私人安排",
      quiet !== undefined && (quiet ? "工作静音至 " + fmtTime(quiet) : "恢复工作通知"),
      choice.briefing !== undefined && (choice.briefing ? "每日简报 " + choice.briefing : "关闭简报"),
    ].filter(Boolean).join("，");
    const version = this.version(owner);
    const progress: string[] = [];
    // Keys follow the actual execution order, with aliases resolved before
    // comparison. Only an observed prefix may be marked successful.
    const keys = [
      ...(choice.revision ? [JSON.stringify(["revision", choice.revision.target])] : []),
      ...life.map(({ command }) => JSON.stringify(["life", command])),
      ...(quiet !== undefined ? ["quiet"] : []),
      ...(choice.briefing !== undefined ? ["briefing"] : []),
      ...work.map(({ request }) => JSON.stringify(["work", request.agent.key])),
    ];
    const plan = { owner, version, work, life, revision, quiet, briefing: choice.briefing, used: false, selection, progress, keys,
      immediate: session.immediate, effects: session.effects, preferences: this.ports.preferences().revisions };
    const valid = () => {
      if (plan.used || !this.ports.permissions.owner(owner) || plan.version !== this.version(owner)) return false;
      try {
        selection.check();
        for (const change of life) change.check();
        for (const w of work) w.request.check();
        revision?.check();
        return true;
      } catch {
        return false;
      }
    };
    return { plan, preview, valid };
  }

  async apply(
    plan: Plan,
    owner: string,
    current: AssistantItem,
    presentation: Pick<AssistantItem, "draftNote"> | undefined,
    signal: AbortSignal,
    checkAccess: () => void,
  ) {
    if (plan.used || owner !== plan.owner || plan.version !== this.version(owner))
      throw new Error("约定已变化，请重新核对。");
    plan.used = true;
    const generation = this.generation;
    const check = () => {
      signal.throwIfAborted();
      checkAccess();
      this.checkInput(current);
      plan.selection.check();
      if (this.ports.closed() || this.generation !== generation ||
        this.ports.drafts.owner(current) !== owner || !this.ports.permissions.owner(owner))
        throw new Error("会话已变化，后续安排没有执行。");
    };
    const lines: string[] = [];
    let revisionReceipt: DraftReceipt | undefined;
    let drafting: string | undefined;
    const anchors = new Map<string, () => boolean>();
    const appointments = new Map<string, { item: Affair; prior?: Affair; current: () => boolean }>();
    const completed: string[] = [...plan.immediate];
    let status: "applied" | "partial" | "failed" | "unknown" = "applied";
    try {
      check();
      plan.selection.begin();
      for (const w of plan.work) w.request.check();
      if (plan.revision) {
        drafting = plan.revision.recipient;
        const result = await plan.revision.apply(current, signal, check);
        if (typeof result !== "string") revisionReceipt = result;
        lines.push(typeof result === "string" ? result : result.note);
        if (plan.revision.card) plan.effects.cards.push(plan.revision.card);
        plan.progress.push(revisionReceipt?.observed ? "已核对草稿，请查看当前卡片。" : "工作约定已更新。");
        completed.push(revisionReceipt?.card ?? "revision");
      }
      for (const change of plan.life) {
        check();
        const result = await applyAppointment(change, this.personal(true), command => this.ports.applyLife(command, owner), (command, prior) =>
          this.ports.editLife(savedEdit(command, prior, owner, current, this.ports.items(), plan.selection.savedLife)));
        appointments.set(result.id, { item: result.item, prior: change.prior,
          current: () => this.ports.affairs().includes(result.item) });
        plan.effects.appointments.push(result.id);
        lines.push(result.note);
        plan.progress.push(result.duplicate ? "已核对已有私人事项。" : "私人事项变更已保存。");
        completed.push(result.id);
      }
      if (plan.quiet !== undefined) {
        check();
        if (plan.preferences.quiet !== this.ports.preferences().revisions.quiet) throw new Error("静音设置已变化，请重新核对。");
        await this.ports.manage({ op: "quiet", until: plan.quiet });
        completed.push("quiet");
        plan.progress.push("工作通知设置已更新。");
        lines.push(plan.quiet ? "工作消息已静音至 " + fmtTime(plan.quiet) + "。" : "工作消息已恢复。");
      }
      if (plan.briefing !== undefined) {
        check();
        if (plan.preferences.briefing !== this.ports.preferences().revisions.briefing) throw new Error("简报设置已变化，请重新核对。");
        await this.ports.manage({ op: "briefing", time: plan.briefing });
        completed.push("briefing");
        plan.progress.push("简报设置已更新。");
        lines.push(plan.briefing ? "每日简报已设在 " + plan.briefing + "。" : "每日简报已关闭。");
      }
      for (const {request, claim} of plan.work) {
        check();
        drafting = request.agent.key;
        let receipt = request.agent.key;
        lines.push(await this.ports.work.apply(request, current, plan.work.length === 1 ? presentation : undefined,
          check, id => {
            receipt = id;
            plan.effects.cards.push(id);
            const item = this.ports.items().find(it => it.id === id);
            anchors.set(id, () => !!item && this.ports.items().includes(item) &&
              !!item.action && this.ports.cards.findAction(item.action.id) === item);
          }));
        plan.progress.push(claim ? "曾生成草稿，没有发送。" : "已记录跟进。");
        claim?.(receipt);
        completed.push(receipt);
      }
      plan.selection.finish(true, completed);
    } catch (error) {
      status = error instanceof UnverifiedWrite ? "unknown" : plan.progress.length ? "partial" : "failed";
      plan.selection.finish(false, completed, status === "unknown", error instanceof DraftWithheld ? drafting : undefined);
      const prefix = completed.length ? "其余安排未完成。" : error instanceof DraftWithheld ? "" : "没有完成安排。";
      lines.push(prefix + (error as Error).message);
    }
    const count = plan.progress.length;
    return { detail: lines.join("\n"), status, completed, applied: plan.keys.slice(0, count),
      receipts: lines.slice(0, count).map((note, i) => {
        if (!i && revisionReceipt) return revisionReceipt;
        const id = completed[plan.immediate.length + i]!;
        const entry = appointments.get(id);
        if (entry) return { note, id, ...entry };
        return { note, id, current: anchors.get(id) };
      }),
      failure: lines[count], remaining: plan.keys.slice(count) };
  }

  async renew(current: AssistantItem, target: unknown, versions: Versions, checkAccess: () => void) {
    const { cards, drafts, permissions } = this.ports;
    const owner = drafts.owner(current);
    const item = this.ports.items().find(i => i.action && i.action.id === target);
    const valid = () => {
      checkAccess();
      this.checkInput(current);
      return !!owner && permissions.owner(owner) && !!item?.action && drafts.belongsTo(owner, item) &&
        !drafts.referenced(item.id) && this.visible(item.action, versions);
    };
    const renewed = item && owner && valid() && item.action?.state === "expired" && cards.findAction(target) === item &&
      await cards.renew(owner, item, valid);
    if (!renewed) throw new Error("无法重新核实这份草稿，请重新拟稿。");
    return this.restoration(current, renewed, "已重新核对原会话，旧确认已失效。请查看新版本并重新确认，尚未发送。");
  }

  async control(current: AssistantItem, input: unknown, signal: AbortSignal, versions: Versions, checkAccess: () => void) {
    checkAccess();
    const { target, op } = draftControl(input);
    const owner = this.ports.drafts.owner(current);
    if (!owner || !this.ports.permissions.owner(owner)) throw new Error("需要本人操作。");
    if (op !== "resume" && !signal.aborted && !this.ports.closed()) {
      const old = this.ports.items().find(it => it.action?.id === target && it.action.state === "expired");
      if (old && this.visible(old.action!, versions) && this.ports.cards.archived(owner, old)) {
        this.checkInput(current);
        if (op === "pause") return this.receipt(old, "草稿继续搁置。旧确认已失效，没有发送。");
        return this.receipt(this.ports.cards.cancel(target, owner), "过期草稿已取消。没有发送。");
      }
    }
    const item = this.ports.drafts.owned(owner).find(it => it.action?.id === target);
    if (!item || signal.aborted || this.ports.closed()) throw new Error("没有找到这份草稿的当前版本。");
    if (op !== "resume") {
      const held = this.ports.cards.halt(item, op === "pause");
      if (!held) throw new Error("草稿已变化，请核对卡片。");
      return this.receipt(held, held.action!.result + "没有发送。");
    }
    const resumed = await this.ports.cards.resume(item, () => {
      checkAccess();
      return !signal.aborted && this.ports.drafts.owner(current) === owner &&
      this.ports.permissions.owner(owner) && this.visible(item.action!, versions);
    });
    if (!resumed) throw new Error("不能安全恢复这份草稿，请重新拟稿。");
    return this.restoration(current, resumed, "原会话已核对，草稿已恢复。需要在新卡片上重新确认，尚未发送。");
  }
}
