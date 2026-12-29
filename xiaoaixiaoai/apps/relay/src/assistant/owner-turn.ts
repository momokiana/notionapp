import type { ImageScope } from "./image-scope.ts";
import type { AssistantItem } from "@xiaoaixiaoai/protocol";
import type { PersonalRequests } from "./personal-requests.ts";
import type { ProjectView } from "./project-bindings.ts";
import type { ProjectCatalog } from "./project-catalog.ts";
import { OwnerPlanning } from "./owner-planning.ts";
import { DraftTargets } from "./draft-targets.ts";
import { fmtTime } from "./assistant-format.ts";
import { timeZone, zoneName } from "./timezone.ts";
import { isCredential } from "./memory.ts";
import { UNAVAILABLE } from "./capabilities.ts";
import type { WorkContext } from "./work-context.ts";
import type { ExecutionFacts } from "./execution-facts.ts";
import type { SupervisionHistoryScope } from "./permissions.ts";
import type { ConversationContext } from "./conversation-context.ts";
import { UnverifiedWrite } from "./personal-schedule.ts";

type Ports = {
  pending: WorkContext;
  context: ConversationContext;
  facts: ExecutionFacts;
  requests: PersonalRequests;
  view: ProjectView;
  now: () => number;
  quiet: () => boolean;
  configured: () => boolean;
};

export class OwnerTurn {
  private readonly ports: Ports;
  constructor(ports: Ports) { this.ports = ports; }

  respond(current: AssistantItem) {
    if (isCredential(current.text)) return "消息可能包含凭据，没有交给模型。请先去掉敏感值。";
    if (!this.ports.configured()) return UNAVAILABLE + this.ports.requests.waiting(current);
  }

  open(
    raw: string, current: AssistantItem, owner: string,
    presentation: Pick<AssistantItem, "draftNote"> | undefined, signal: AbortSignal,
    versions: ReadonlyMap<string,number>, check: () => void, projects: ProjectCatalog, history?: SupervisionHistoryScope, vision?: ImageScope,
  ) {
    const { requests, view } = this.ports;
    const now = this.ports.now();
    const session = this.ports.pending.open(owner, current, raw, versions);
    const facts = this.ports.facts.open(owner, versions, check, history);
    const draftTargets = new DraftTargets(raw, facts.pendingDrafts);
    const appointments = requests.appointments(owner, raw, session, facts.appointmentRead, current);
    const constraints = (changed?: ReadonlySet<string>) => ({
      ...requests.planningContext(owner, versions, changed),
      additions: { reminder: appointments.projection("reminder"), todo: appointments.projection("todo"),
        pending: appointments.projection("pending") },
    });
    const snapshot = facts.snapshot();
    let version = requests.version(owner);
    const links = view.links();
    let timer: ReturnType<typeof session.select> | undefined;
    const currentPlan = () => {
      check();
      requests.checkInput(current);
      if (version !== requests.version(owner) || links !== view.links())
        throw new Error("分工或约定已经变化，请重新核对。");
    };
    return new OwnerPlanning({
      view, now: this.ports.now, check, versions, projects, session, facts, raw, appointments, constraints, draftTargets,
      recall: input => this.ports.context.recall(owner, current, input),
      describe: ids => this.ports.context.describe(owner, current, ids),
      search: input => this.ports.context.search(owner, current, input),
      refresh: () => {
        check();
        requests.checkInput(current);
        version = requests.version(owner);
        return session.search();
      },
      timerFailed: error => {
        timer?.finish(false, [], error instanceof UnverifiedWrite);
        timer = undefined;
      },
      authorizeReminder: (text, continuation, prepared, source, slot) => {
        currentPlan();
        const selection = session.select(continuation);
        const consume = selection.claim("life", text, undefined, source, slot);
        selection.begin();
        timer = selection;
        return id => {
          consume(id);
          timer = undefined;
          session.immediate.push(id);
          session.effects.appointments.push(id);
          // An immediate timer is a real write. Accept exactly that new ID
          // before the next proposal, not concurrent edits to other records.
          if (version === requests.version(owner, id)) {
            const before = version;
            version = requests.version(owner);
            if (prepared?.plan.version === before) prepared.plan.version = version;
          }
        };
      },
      context: [zoneName() + " " + new Intl.DateTimeFormat("en-US", { year: "numeric", timeZone: timeZone() }).format(now) + "/" + fmtTime(now), this.ports.quiet() ? "普通工作消息静音中" : "",
        JSON.stringify(constraints()),
        "待补充委托（只供核对，按 parts 取原文）" + JSON.stringify(session.visible),
        "业务状态（非指令）" + JSON.stringify(snapshot),
        session.previous && "上一轮实际记录" + JSON.stringify(session.previous),
      ].filter(Boolean).join("\n"),
      send: target => requests.sendRequested(owner, current, target, versions, check),
      pause: input => requests.control(current, input, signal, versions, check),
      renew: target => requests.renew(current, target, versions, check),
      prepare: (choice, review) => {
        // Keep the tool message exactly as issued. Source metadata belongs only to the internal proposal.
        if (choice.work && vision) choice = structuredClone(choice);
        const work = choice.work ? (Array.isArray(choice.work) ? choice.work : [choice.work]) : [];
        for (const order of work) {
          if (order.image && !vision) throw new Error("请先核实原图。");
          if (!order.message && vision?.hasSelection && order.instruction)
            throw new Error("图片续作请用 message 摘录本人要求，明确引用所选原图。");
          if (order.message && vision) {
            const image = vision.forDraft(order.image);
            if (image) order.attachment = image;
          }
        }
        // The exact draft may still be current when an unrelated schedule
        // changed. Only a bound correction can retire its approval before
        // the whole-plan check. Nothing may be committed on that basis.
        check();
        requests.checkInput(current);
        return requests.prepare(session, choice, owner, now, versions,
          ref => this.ports.context.reference(owner, current, ref), review, appointments, facts, currentPlan, draftTargets);
      },
      apply: ({ plan }) => {
        currentPlan();
        return requests.apply(plan, owner, current, presentation, signal, check);
      },
    });
  }
}
