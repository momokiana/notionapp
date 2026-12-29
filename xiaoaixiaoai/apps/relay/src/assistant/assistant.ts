/**
 * One owner conversation per relay. Bind the domain services here. In particular,
 * composing a draft does not grant permission to submit an original-window input.
 * Card policy, execution, durable receipts and ongoing observation are separate.
 */
import { randomUUID } from "node:crypto";
import {
  assistantPlaybackText,
  type AffairCommand,
  type Agent,
  type AssistantConfirm,
  type AssistantItem,
  type ImageSource,
  type AssistantReplyMode,
  type AssistantReplyCorrection,
  type AssistantReplyDraft,
  type AssistantState,
  type AssistantWorkCommand,
  type Device,
  type LedgerAlertSummary,
  type LedgerState,
  type LedgerTransaction,
  type ReleaseReport,
  type RpcMethod,
  type RpcParams,
  type RpcResult,
} from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";
import type { EventInput } from "../eventlog.ts";
import { runLedgerTool } from "./ledger-tools.ts";
import { active, originOf, sameOrigin } from "./affairs.ts";
import { projectFor } from "./projects.ts";
import { scopedAgent } from "./project-scope.ts";
import { MemoryService } from "./memory.ts";
import { authoredText } from "./conversation-context.ts";
import { Capabilities, UNAVAILABLE } from "./capabilities.ts";
import { Permissions } from "./permissions.ts";
import { WakeEngine } from "./wake-engine.ts";
import { runMemoryTool } from "./memory-tools.ts";
import { agentDirectory, type AgentDirectory } from "./agent-directory.ts";
import type { Llm } from "./llm.ts";
import { activeModel } from "./astra.ts";
import { VoiceTurns } from "./voice-turns.ts";
import { inferVoiceMood, stripPartialMoodPrefix, type VoiceMood } from "./speech.ts";
import { timeZone } from "./timezone.ts";
import {
  type AssistantHost,
  type AssistantOptions,
  type Turn,
  type VoiceSink,
  type NoticeSink,
  type Asker,
} from "./assistant-ports.ts";
import { newId } from "./assistant-format.ts";
import { ProjectDesk } from "./project-desk.ts";
import { OriginalDelivery } from "./original-delivery.ts";
import { Agenda } from "./agenda.ts";
import { FollowMonitor } from "./follow-monitor.ts";
import { ReceiptTracker } from "./receipt-tracker.ts";
import { Supervisions } from "./supervisions.ts";
import { companionVoice } from "./prompts.ts";
import { WakeBudget } from "./wake-budget.ts";
import { RecipientRouting } from "./recipient-routing.ts";
import { PersonalRequests } from "./personal-requests.ts";
import { OwnerTurn } from "./owner-turn.ts";
import { AlertLedger } from "./ledger-alerts.ts";
import { projectDirectory } from "../../../../packages/protocol/src/project-directory.ts";
import { AgentWatches } from "./agent-watches.ts";
import { ModelTurn } from "./model-turn.ts";
import { AgentTools } from "./agent-tools.ts";
import { SupervisionTools } from "./supervision-tools.ts";
import { ActionCards } from "./action-cards.ts";
import { DraftControls } from "./draft-controls.ts";
import { ChatSpeech } from "./chat-speech.ts";
import { ReplyWriter } from "./reply-writer.ts";
import { ConversationContext } from "./conversation-context.ts";
import { WorkContext } from "./work-context.ts";
import { ExecutionFacts } from "./execution-facts.ts";
import { ReminderBook } from "./reminder-book.ts";
import { ActionExecutor } from "./action-executor.ts";
import { Preferences } from "./preferences.ts";
import { NoticePublisher } from "./notice-publisher.ts";
import { AssistantThread } from "./assistant-thread.ts";

export { clip, noEmoji } from "./speech.ts";
export { handlesFor, titleOf } from "./agent-directory.ts";

export type { AssistantHost, AssistantOptions, Asker, NoticeSink, Script, VoiceSink } from "./assistant-ports.ts";
export { chatSpeechSentences } from "./chat-speech.ts";
export class Assistant {
  private store: Store;
  private host: AssistantHost;
  private llm?: Llm;
  private opts: AssistantOptions;
  private readonly voiceTurns: VoiceTurns;
  private busy = false;
  private readonly notices: NoticePublisher;
  private timers = new Set<NodeJS.Timeout>();
  private reminderTimer: NodeJS.Timeout;
  private supervisionTimer: NodeJS.Timeout;
  private closed = false;
  readonly memory: MemoryService;
  readonly permissions: Permissions;
  private readonly capabilities: Capabilities;

  private readonly delivery: OriginalDelivery;
  private readonly agenda: Agenda;
  private readonly monitor: FollowMonitor;
  private readonly receipts: ReceiptTracker;
  private readonly work: RecipientRouting;
  private readonly writer: ReplyWriter;
  private readonly cards: ActionCards;
  private readonly draftControls: DraftControls;
  private readonly budget: WakeBudget;
  private readonly watches: AgentWatches;
  private readonly supervision: Supervisions;
  private readonly speech: ChatSpeech;
  private readonly ledgerAlerts: AlertLedger;
  private readonly agentTools: AgentTools;
  private readonly supervisionTools: SupervisionTools;
  private readonly modelTurn: ModelTurn;
  private readonly personalRequests: PersonalRequests;
  private readonly ownerTurn: OwnerTurn;
  private readonly facts: ExecutionFacts;
  private readonly desk: ProjectDesk;
  private readonly preferences: Preferences;
  private readonly thread: AssistantThread;
  private readonly context: ConversationContext;
  private readonly pending: WorkContext;
  private memoryVersion = 1;
  private readonly book: ReminderBook;
  private readonly executor: ActionExecutor;
  constructor(opts: AssistantOptions) {
    this.opts = opts;
    this.store = opts.store;
    this.host = opts.host;
    this.llm = activeModel(opts.llm, opts.model);
    this.permissions = new Permissions(this.store, () => this.host.agents(), () => this.now(), () => {
      this.thread.cancelListening();
      this.cards.expireInvalid();
      this.pending.expire();
      this.context.prune(this.permissions.snapshot("read"));
    });
    this.memory = new MemoryService(this.store, () => this.now());
    this.notices = new NoticePublisher({
      allowsHandover: (n, item) => this.supervision.allowsHandover(n, item),
      permissions: this.permissions,
      now: () => this.now(),
      closed: () => this.closed,
      workQuiet: () => this.workQuiet(),
      busy: () => this.busy || this.speech.speaking,
      replyMode: () => this.replyMode(),
      summaries: () => this.watches.summaries,
      store: this.store,
      host: this.host,
      admit: (...args) => this.desk.admit(...args),
      speakItem: (...args) => this.speakItem(...args),
      event: this.event.bind(this),
      put: this.put.bind(this),
    });
    this.preferences = new Preferences({
      now: () => this.now(),
      event: this.event.bind(this),
      opts: this.opts,
      store: this.store,
      host: this.host,
      refreshVoice: () => {
        this.notices.refreshVoice();
      },
      stopChatSpeech: (release) => this.stopChatSpeech(release),
    });
    this.thread = new AssistantThread({
      store: this.store,
      host: this.host,
    });
    this.book = new ReminderBook({
      permissions: this.permissions,
      now: () => this.now(),
      reset: () => this.host.toViewers({ type: "assistant_reset" }),
      agenda: () => this.agenda,
      event: this.event.bind(this),
      store: this.store,
    });
    this.context = new ConversationContext({
      items: () => this.items, store: this.store, scope: (item, deps) => this.capabilities.historyScope(item, deps),
      session: key => this.agentByKey(key)?.sessionKey,
      missing: () => this.permissions.missingHistorySource(),
      card: (owner, item, versions) => this.facts.timelineCard(owner, item, versions),
    });
    this.budget = new WakeBudget({
      now: () => this.now(),
      opts: this.opts,
    });
    this.delivery = new OriginalDelivery({
      agentByKey: this.agentByKey.bind(this),
      host: this.host,
    });
    this.agenda = new Agenda({
      permissions: this.permissions,
      now: () => this.now(),
      closed: () => this.closed,
      reset: () => this.host.toViewers({ type: "assistant_reset" }),
      projectView: () => this.desk.view,
      projects: () => this.desk.projects,
      agentByKey: this.agentByKey.bind(this),
      recipientCheck: this.recipientCheck.bind(this),
      ask: this.ask.bind(this),
      emit: this.emit.bind(this),
      store: this.store,
      unsettled: () => this.items,
    });
    const wake = new WakeEngine({
      ask: this.ask.bind(this),
      permissions: this.permissions,
      now: () => this.now(),
      closed: () => this.closed,
      quiet: () => this.workQuiet(),
      llm: () => this.llm,
      run: (...args) => this.modelTurn.run(...args),
      event: this.event.bind(this),
      agentByKey: this.agentByKey.bind(this),
      opts: this.opts,
      budget: this.budget,
    });
    this.desk = new ProjectDesk({
      wake,
      items: () => this.items,
      store: this.store,
      now: () => this.now(),
      closed: () => this.closed,
      agents: () => this.host.agents(),
      devices: () => this.host.devices(),
      affairs: () => this.agenda.entries,
      read: (a) => this.ask(a.deviceId, "session.events", { agent: a.key, limit: 40 }, 4000),
      emit: (...a) => this.emit(...a),
      reset: () => this.host.toViewers({ type: "assistant_reset" }),
      boardChanged: () => this.notices.boardChanged(),
      log: (s) => this.host.log(s),
    });
    this.cards = new ActionCards({
      permissions: this.permissions,
      claimDraft: (...args) => this.draftControls.claimDraft(...args),
      recordDraft: (...args) => this.draftControls.recordDraft(...args),
      rejectSuperseded: (...args) => this.draftControls.rejectSuperseded(...args),
      draftProof: item => this.draftControls.draftProof(item),
      belongsTo: (owner, item) => this.draftControls.belongsTo(owner, item),
      referenced: id => this.draftControls.referenced(id),
      now: () => this.now(),
      closed: () => this.closed,
      items: () => this.items,
      put: this.put.bind(this),
      event: this.event.bind(this),
      agentByKey: this.agentByKey.bind(this),
      matchesSupervision: (...a) => this.supervision.matchesSupervision(...a),
      supervisions: () => this.supervision.entries,
      execute: (...a) => this.executor.execute(...a),
      ask: this.ask.bind(this),
      readReply: (...a) => this.writer.readReply(...a),
    });
    this.writer = new ReplyWriter({
      permissions: this.permissions,
      llm: () => this.llm,
      items: () => this.items,
      closed: () => this.closed,
      projects: () => this.desk.projects,
      agentByKey: this.agentByKey.bind(this),
      ask: this.ask.bind(this),
      recipientCheck: this.recipientCheck.bind(this),
      propose: (...a) => this.cards.propose(...a),
      deviceName: this.deviceName.bind(this),
      directory: this.directory.bind(this),
      findAction: (...a) => this.cards.findAction(...a),
    });
    this.work = new RecipientRouting({
      permissions: this.permissions,
      now: () => this.now(),
      closed: () => this.closed,
      projects: () => this.desk.projects,
      affairs: () => this.agenda.entries,
      agentByKey: this.agentByKey.bind(this),
      recipientCheck: this.recipientCheck.bind(this),
      projectView: () => this.desk.view,
      change: this.agenda.change.bind(this.agenda),
      ask: this.ask.bind(this),
      propose: (...a) => this.cards.propose(...a),
      composeFromPage: this.writer.composeFromPage.bind(this.writer),
      handleOf: this.handleOf.bind(this),
      deviceName: this.deviceName.bind(this),
    });
    this.monitor = new FollowMonitor({
      wake,
      later: this.later.bind(this),
      now: () => this.now(),
      closed: () => this.closed,
      agentByKey: this.agentByKey.bind(this),
      ask: this.ask.bind(this),
      emit: this.emit.bind(this),
      put: this.put.bind(this),
      reading: () => this.desk.reading,
      deferredCompletion: (f, proof) => this.desk.deferredCompletion(f, proof),
      items: () => this.items,
      affairs: () => this.agenda.entries,
      saveAffair: this.agenda.saveAffair.bind(this.agenda),
      pollReceipt: (id) => this.receipts.pollReceipt(id),
    });
    this.supervision = new Supervisions({
      wake,
      handover: {
        llm: () => this.llm, budget: this.budget,
        voice: () => companionVoice(this.name, { persona: this.persona, userCall: this.userCall }),
        busy: () => this.busy || this.speech.speaking || this.notices.calls > 0,
      },
      permissions: this.permissions,
      now: () => this.now(),
      closed: () => this.closed,
      agentByKey: this.agentByKey.bind(this),
      ask: this.ask.bind(this),
      emit: this.emit.bind(this),
      event: this.event.bind(this),
      findAction: (...a) => this.cards.findAction(...a),
      handleByKey: this.handleByKey.bind(this),
      items: () => this.items,
      projects: () => this.desk.projects,
      put: this.put.bind(this),
      reset: () => this.host.toViewers({ type: "assistant_reset" }),
      unresolvedSupervisionAction: (...a) => this.cards.unresolvedSupervisionAction(...a),
      store: this.store,
      opts: this.opts,
    });
    this.receipts = new ReceiptTracker({
      permissions: this.permissions,
      matchesBody: (action) => this.cards.matchesBody(action),
      completionFor: id => this.draftControls.completionFor(id),
      now: () => this.now(),
      closed: () => this.closed,
      items: () => this.items,
      put: this.put.bind(this),
      projects: () => this.desk.projects,
      agentByKey: this.agentByKey.bind(this),
      supervisions: () => this.supervision.entries,
      matchesSupervision: (...a) => this.supervision.matchesSupervision(...a),
      later: this.later.bind(this),
      emit: this.emit.bind(this),
      pollAffair: (a) => this.monitor.pollAffair(a),
      agenda: this.agenda,
      supervision: this.supervision,
      dispatch: this.delivery.dispatch.bind(this.delivery),
      reportDue: this.monitor.reportDue.bind(this.monitor),
      checkSupervisedReply: this.supervision.checkSupervisedReply.bind(this.supervision),
    });
    this.watches = new AgentWatches({
      items: () => this.recentItems(),
      wake,
      now: () => this.now(),
      closed: () => this.closed,
      agentByKey: this.agentByKey.bind(this),
      later: this.later.bind(this),
      boardChanged: () => this.notices.boardChanged(),
      cancelReminder: this.cancelReminder.bind(this),
      emit: this.emit.bind(this),
      handleOf: this.handleOf.bind(this),
      reminders: () => this.reminders,
      runSupervision: (...a) => this.supervision.runSupervision(...a),
      supervisionsFor: (...a) => this.supervision.supervisionsFor(...a),
      affairs: () => this.agenda.entries,
      opts: this.opts,
    });
    this.speech = new ChatSpeech({
      items: () => this.items,
      closed: () => this.closed,
      event: this.event.bind(this),
      findVoiceHost: this.findVoiceHost.bind(this),
      callVoiceHost: this.callVoiceHost.bind(this),
      host: this.host,
      calls: () => this.notices.calls,
    });
    this.ledgerAlerts = new AlertLedger({
      closed: () => this.closed,
      ledger: () => this.host.ledger,
      llm: () => this.llm,
      put: this.put.bind(this),
      event: this.event.bind(this),
      profile: this.profile.bind(this),
      userCall: () => this.userCall,
      publish: (n, source) => this.notices.publish(n, source),
      nextNoticeTs: () => this.notices.nextNoticeTs(),
      speakItem: (id, text) => this.speakItem(id, text),
      canSpeak: () => this.notices.canSpeak() && !!this.findVoiceHost(),
    });
    this.capabilities = new Capabilities({
      direct: () => this.confirmMode() === "explicit",
      permissions: this.permissions,
      view: this.desk.view,
      llm: () => this.llm,
      memory: () => this.profile().autoMemory ? this.memoryVersion : undefined,
      ledger: () => this.host.ledger?.activation(),
      voice: !!this.opts.chatVoice,
      current: (item) => !this.closed && this.items.includes(item),
      isolate: (item) => this.thread.isolate(item),
    });
    this.modelTurn = new ModelTurn({
      capabilities: this.capabilities,
      image: this.host.image?.bind(this.host),
      recentItems: () => this.recentItems(),
      timeoutMs: opts.turnTimeoutMs,
      open: (...args) => this.ownerTurn.open(...args),
      event: this.event.bind(this),
      profile: this.profile.bind(this),
      replyMode: this.replyMode.bind(this),
      services: {
        agent: (...args) => this.agentTools.invoke(...args),
        voice: (name, input) => this.preferences.invoke(name, input),
        reminder: (...args) => this.book.invoke(...args),
        supervision: (...args) => this.supervisionTools.invoke(...args),
        memory: (name, input, turn) => {
          if (!this.profile().autoMemory) throw new Error("长期记忆已暂停。");
          const res = runMemoryTool(this.memory, name, input, turn.userText ?? "");
          if (res.mutated) this.notifyMemoriesChanged(false);
          return res;
        },
        ledger: (name, input, turn) => {
          if (!this.host.ledger?.isEnabled()) throw new Error("微信账单与攒钱规划插件未启用");
          return runLedgerTool(this.host.ledger, name, input, turn.userText ?? "");
        },
      },
    });
    this.agentTools = new AgentTools({
      agentByKey: this.agentByKey.bind(this),
      now: () => this.now(),
      turnAgent: this.turnAgent.bind(this),
      ask: this.ask.bind(this),
    });
    this.supervisionTools = new SupervisionTools({
      permissions: this.permissions,
      visible: (...args) => this.supervision.visible(...args),
      now: () => this.now(),
      propose: (...a) => this.cards.propose(...a),
      stopSupervision: (...a) => this.supervision.stopSupervision(...a),
      supervisions: () => this.supervision.entries,
      turnAgent: this.turnAgent.bind(this),
      unresolvedSupervisionAction: (...a) => this.cards.unresolvedSupervisionAction(...a),
      ask: this.ask.bind(this),
    });
    this.draftControls = new DraftControls({ items: () => this.items, cards: this.cards, store: this.store });
    this.pending = new WorkContext({
      store: this.store,
      permissions: this.permissions,
      now: () => this.now(),
      items: () => this.items,
      current: this.capabilities.currentScope.bind(this.capabilities),
      mark: (item, state) => {
        item.clarification = state;
        this.put(item);
      },
    });
    this.personalRequests = new PersonalRequests({
      preferences: () => this.desk.preferences(),
      closed: () => this.closed,
      now: () => this.now(),
      items: () => this.items,
      affairs: () => this.agenda.entries,
      llm: () => this.llm,
      manage: this.manage.bind(this),
      agentByKey: this.agentByKey.bind(this),
      work: this.work,
      applyLife: (c, owner) => this.applyLife(c, owner),
      editLife: c => this.agenda.editLife(c),
      permissions: this.permissions,
      cards: this.cards,
      drafts: this.draftControls,
      saveAffair: (a) => {
        this.agenda.saveAffair(a);
        this.desk.discardCompletion(a.id);
      },
    });
    this.executor = new ActionExecutor({
      items: () => this.items,
      put: this.put.bind(this),
      now: () => this.now(),
      closed: () => this.closed,
      supervisions: () => this.supervision.entries,
      matchesSupervision: (...a) => this.supervision.matchesSupervision(...a),
      agentByKey: this.agentByKey.bind(this),
      event: this.event.bind(this),
      emit: this.emit.bind(this),
      affairs: () => this.agenda.entries,
      addSupervision: (...args) => this.supervision.addSupervision(...args),
      receipts: this.receipts,
    });
    this.facts = new ExecutionFacts({
      handoffs: (...args) => this.supervision.visible(...args),
      permissions: this.permissions, drafts: this.draftControls, cards: this.cards,
      items: () => this.items, affairs: () => this.agenda.entries, reminders: () => this.reminders,
      view: this.desk.view, now: () => this.now(), ask: this.ask.bind(this),
    });
    this.ownerTurn = new OwnerTurn({
      pending: this.pending,
      context: this.context,
      facts: this.facts,
      requests: this.personalRequests,
      view: this.desk.view,
      now: () => this.now(),
      quiet: () => this.workQuiet(),
      configured: () => !!this.llm,
    });
    this.voiceTurns = new VoiceTurns({
      thread: this.thread,
      context: this.context,
      owner: id => this.permissions.owner(id),
      signalFor: question => this.thread.signalFor(question),
      receive: (question, owner, actor) => {
        this.thread.receive(owner, question);
        this.capabilities.receive(question, actor, owner);
        this.draftControls.receive(question, owner, true);
      },
      begin: (question) => this.draftControls.begin(question),
      finish: (question) => {
        this.thread.finish(question);
        this.draftControls.finish(question);
      },
      personal: this.ownerTurn.respond.bind(this.ownerTurn),
      run: this.modelTurn.run.bind(this.modelTurn),
      closed: () => this.closed,
      now: () => this.now(),
      setBusy: this.setBusy.bind(this),
      event: this.event.bind(this),
    });
    this.book.restore();
    this.cards.restore((agent, at, session, origin) => this.watches.restore(agent, at, session, origin));
    this.receipts.restore();
    this.reminderTimer = setInterval(() => this.tickReminders(), opts.reminderTickMs ?? 15_000);
    this.supervisionTimer = setInterval(
      () => this.supervision.tickSupervisions(),
      opts.supervisionTickMs ?? opts.reminderTickMs ?? 15_000,
    );
  }

  close(): void {
    this.closed = true;
    this.thread.stop();
    this.supervision.close();
    this.ledgerAlerts.close();
    this.stopChatSpeech(false);
    clearInterval(this.reminderTimer);
    clearInterval(this.supervisionTimer);
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  private now(): number {
    return this.opts.now?.() ?? Date.now();
  }

  // -------------------------------------------------------------------------
  // State
  // -------------------------------------------------------------------------

  private readScope() {
    const grants = this.permissions.list();
    const versions = this.permissions.snapshot("read");
    const readable = new Map(grants.filter(g => versions.get(g.target.agent) === g.version)
      .map(g => [g.target.agent, g]));
    return { grants, versions, readable };
  }

  private recentItems(readable = this.readScope().readable) {
    return this.items.slice(-120).filter(i => this.notices.visible(i, readable));
  }

  state(owner?: string): AssistantState {
    this.pending.expire();
    const now = this.now();
    const { grants, versions, readable } = this.readScope();
    const until = grants.reduce((at, g) =>
      g.expiresAt !== null && g.expiresAt > now ? Math.min(at, g.expiresAt) : at, Infinity);
    const recent = this.recentItems(readable);
    const items = recent.map(item => this.cards.forViewer(item));
    const visibleSends = owner && this.permissions.owner(owner)
      ? this.facts.visibleSends(owner, items, versions) : undefined;
    const online = new Set(this.host.devices().filter(d => d.kind === "host" && d.online).map(d => d.id));
    return {
      ...(owner && visibleSends ? {
        ...(Number.isFinite(until) && { refreshAfter: until - now }),
        projectDirectory: projectDirectory(
          this.host.agents().filter(a => online.has(a.deviceId) && readable.has(a.key)), this.desk.projects),
        works: this.pending.list(owner), activeQuestion: this.thread.active(owner),
        discardableDrafts: recent.flatMap(it => this.cards.discardable(owner, it) ?? []),
        visibleSends,
        draftSuggestions: items.flatMap(it => this.cards.suggestion(owner, it, visibleSends) ?? []),
      } : {}),
      grants,
      welcome: this.welcome(),
      items,
      affairs: this.agenda.snapshot(),
      reading: this.desk.reading,
      quietUntil: this.desk.quietUntil,
      projects: this.desk.projects,
      briefing: this.desk.briefing,
      timeZone: timeZone(),
      busy: this.busy,
      ready: !!this.llm,
      voice: !!this.opts.voice,
      model: this.opts.model,
      reminders: [...this.reminders].sort((a, b) => (a.dueAt ?? Infinity) - (b.dueAt ?? Infinity)),
      supervisions: this.supervision.snapshot(),
      supervisionHistory: this.supervision.history(),
      settings: this.settings(),
    };
  }

  confirmMode() {
    return this.preferences.confirmMode();
  }
  private welcome() {
    return !this.workQuiet() && this.profile().autoMemory ? this.memory.welcome() : undefined;
  }
  defaultConfirm() {
    return this.preferences.defaultConfirm();
  }
  setConfirm(confirm: AssistantConfirm, by: string) {
    return this.preferences.setConfirm(confirm, by);
  }
  setReplyMode(mode: AssistantReplyMode, by: string) {
    return this.preferences.setReplyMode(mode, by);
  }
  replyMode() {
    return this.preferences.replyMode();
  }
  settings() {
    return this.preferences.settings();
  }
  presets() {
    return this.preferences.presets();
  }
  profile() {
    return this.preferences.profile();
  }
  setProfile(patch: Record<string, unknown>, by: string) {
    const before = this.profile().autoMemory;
    const saved = this.preferences.setProfile(patch, by);
    if (before !== this.profile().autoMemory) {
      this.thread.cancelListening();
      this.memoryVersion++;
      this.capabilities.reset();
      this.pending.expire();
      this.context.clear();
    }
    return saved;
  }
  get name() {
    return this.preferences.name;
  }
  get persona() {
    return this.preferences.persona;
  }
  get userCall() {
    return this.preferences.userCall;
  }
  private get items() {
    return this.thread.entries;
  }
  private put(item: AssistantItem, broadcast = true) {
    const saved = this.thread.put(item, broadcast);
    if (saved.action?.kind === "send") this.draftControls.retireGoal(saved);
    return saved;
  }
  private get reminders() {
    return this.book.entries;
  }
  cancelReminder(id: string) {
    return this.book.cancelReminder(id);
  }
  lastReason(agentKey: string): string | undefined {
    return this.watches.summaries.get(agentKey);
  }

  watcherCount(agentKey: string): number {
    return (
      this.reminders.filter((r) => r.agent === agentKey).length +
      this.agenda.entries.filter((a) => active(a) && a.agent === agentKey).length
    );
  }

  /** Hot-swaps the selected primary without restarting the relay. */
  setModelRuntime(llm: Llm | undefined, model?: string): void {
    this.thread.cancelListening();
    this.llm = activeModel(llm, model);
    if (!this.llm) this.desk.discardCompletion();
    this.pending.expire();
    this.context.clear();
    this.opts.model = model;
    if (!this.closed) this.host.toViewers({ type: "assistant_reset" });
  }

  notifyMemoriesChanged(external = true): void {
    if (external) {
      this.memoryVersion++;
      if (this.profile().autoMemory) {
        this.pending.expire();
        this.context.clear();
      }
    }
    this.host.toViewers({ type: "assistant_memories" });
    this.notices.refreshVoice();
  }

  private event(e: EventInput): void {
    if (this.host.event) this.host.event(e);
    else this.host.log(`${e.kind}: ${e.msg}`);
  }

  workQuiet(): boolean {
    return this.desk.quietUntil > this.now();
  }

  onNotice(sink: NoticeSink) {
    return this.notices.onNotice(sink);
  }
  attachVoice(v: VoiceSink) {
    this.stopChatSpeech(false);
    return this.notices.attachVoice(v);
  }

  clear(): void {
    this.pending.expire(true);
    this.draftControls.clear();
    this.personalRequests.clear();
    this.voiceTurns.clear();
    this.context.clear({ eraseTranscript: true });
    this.thread.clear();
  }
  private setBusy(busy: boolean, label?: string): void {
    this.busy = busy;
    this.host.toViewers({ type: "assistant_busy", busy, label });
  }

  controlWork(owner: string, command: AssistantWorkCommand) {
    if (!this.permissions.owner(owner)) throw new Error("无法核实本人身份。");
    this.pending.control(owner, command);
    const id = this.thread.active(owner);
    if (id) this.interrupt(owner, id);
    this.host.toViewers({ type: "assistant_reset" });
  }

  excludeReply(owner: string, command: AssistantReplyCorrection) {
    if (!this.permissions.owner(owner)) throw new Error("无法核实本人身份。");
    const active = this.thread.activeQuestion(owner);
    const { passages, interrupt } = this.context.exclude(owner, command, active);
    this.thread.exclude(passages);
    this.voiceTurns.withdraw(owner, command.version);
    if (active && interrupt) this.thread.interrupt(owner, active.id);
    for (const { item } of passages) this.speech.stopFor(item.id);
    this.cards.expireInvalid();
    this.host.toViewers({ type: "assistant_reset" });
  }

  interrupt(owner: string, id: unknown) {
    if (!this.permissions.owner(owner)) throw new Error("无法核实本人身份。");
    this.thread.interrupt(owner, id);
    this.stopChatSpeech(false);
    this.host.toViewers({ type: "assistant_reset" });
  }

  // -------------------------------------------------------------------------
  // Talking
  // -------------------------------------------------------------------------

  /** A typed (or voice-note transcribed) message: stored at once, answered in the background. */
  say(text: string, from: Asker, via: "text" | "voice" = "text", imageRef?: ImageSource): AssistantItem {
    if (!this.permissions.owner(from?.id)) throw new Error("无法核实本人身份。");
    if (imageRef) {
      const a = this.agentByKey(imageRef.agent);
      if (!this.host.image || !a || a.sessionKey !== imageRef.session || !imageRef.event || !imageRef.artifact)
        throw new Error("所选原图已不可用，请重新选择。");
      const version = this.permissions.require(a, "read");
      if (imageRef.version !== undefined && imageRef.version !== version) throw new Error("图片授权已变化，请重新选择。");
      imageRef = { ...imageRef, version };
    }
    this.stopChatSpeech(false);
    if (text.length > 4000) throw new Error("消息超过四千字，请缩短后再发。");
    const item = this.put({
      id: newId("u"),
      ts: this.now(),
      role: "user",
      text,
      ...(imageRef && { imageSources: [imageRef] }),
      via,
    });
    const owner = from.id;
    this.thread.receive(owner, item);
    const signal = this.thread.signalFor(item);
    this.capabilities.receive(item, from.id, owner);
    this.draftControls.receive(item, owner);
    const answer = async () => {
      if (signal.aborted || this.closed || !this.items.includes(item)) return;
      if (this.llm) this.setBusy(true, "在想");
      try {
        await this.answer(item, from.name, owner, signal, imageRef);
      } finally {
        this.thread.finish(item);
        if (this.busy) this.setBusy(false);
      }
    };
    void this.thread
      .enqueue(answer)
      .finally(() => this.draftControls.finish(item))
      .catch(() => this.host.log("assistant: turn interrupted"));
    return item;
  }

  /** A call and a voice note take the same place in the foreground order.
   * Only an uninterrupted recording may become a new authenticated turn. */
  beginVoiceInput(owner: string) {
    if (this.closed || !this.permissions.owner(owner)) return;
    return this.thread.listen(owner, this.draftControls.listen(owner));
  }

  /** Transcribes a push-to-talk audio clip via local FunASR and feeds it into the normal chat thread. */
  async sayVoice(
    audioBase64: string,
    sampleRate: number,
    from?: Asker,
  ): Promise<{ text: string; item: AssistantItem | null }> {
    if (!from || !this.permissions.owner(from.id)) throw new Error("无法核实本人身份。");
    this.stopChatSpeech(false);
    const host = this.findVoiceHost();
    if (!host) throw new Error("电脑未在线或未开启本地语音服务");
    const reqId = randomUUID().toLowerCase();
    const input = this.beginVoiceInput(from.id);
    if (!input) throw new Error("手机授权已失效。");
    try {
      const res = await this.callVoiceHost(
        host.id,
        "voice.transcribe",
        { requestId: reqId, audioBase64, sampleRate },
        75_000,
      );
      if (!this.permissions.owner(from.id)) throw new Error("手机授权已失效。");
      const clean = (input.signal.aborted || res.cancelled ? "" : res.text).trim();
      if (!clean) return { text: "", item: null };
      return { text: clean, item: this.say(clean, from, "voice") };
    } finally {
      input.finish();
    }
  }

  voiceLine(...args: Parameters<VoiceTurns["voiceLine"]>) {
    return this.voiceTurns.voiceLine(...args);
  }
  private async answer(last: AssistantItem, who: string, owner: string, signal: AbortSignal, imageRef?: ImageSource): Promise<void> {
    const current = () => !signal.aborted && !this.closed && this.items.includes(last);
    if (!current()) return;
    const draftId = newId("a");
    const presentation: Pick<AssistantItem, "draftNote"> = {};
    const asked = authoredText(last.text);
    const refused = this.ownerTurn.respond(last);
    if (refused) {
      this.thread.isolate(last);
      this.put({ id: draftId, ts: this.now(), role: "assistant", text: refused, error: true, via: "text" });
      return;
    }
    if (this.replyMode() === "voice" && this.notices.calls === 0) {
      this.warmupVoice();
    }
    const t0 = Date.now();
    try {
      const run = await this.modelTurn.run(this.context.messagesFromThread(owner, last), {
        question: last,
        imageRef,
        owner,
        presentation,
        occasion: "text",
        signal,
        userText: asked,
        onDraft: (text, steps) => {
          if (!current()) return;
          const cleanDraft = stripPartialMoodPrefix(text);
          if (cleanDraft || steps.length) {
            this.put({ id: draftId, ts: this.now(), role: "assistant", text: cleanDraft, steps, via: "text" });
          }
        },
      });
      if (!current()) return;
      const said = run.text || "这句我没接住，你再说一遍？";
      const mood = run.mood ?? inferVoiceMood(said);
      const willSpeak = this.replyMode() === "voice" && this.notices.calls === 0 && !!this.findVoiceHost();
      const published = this.put({
        id: draftId,
        ts: Math.max(this.now(), (this.items.at(-1)?.ts ?? 0) + 1),
        role: "assistant",
        text: said,
        ...presentation,
        ...(run.replyOrigin ? { replyOrigin: run.replyOrigin } : {}),
        ...(run.dialogue ? { dialogue: run.dialogue } : {}),
        ...(run.images?.length ? { images: run.images } : {}),
        ...(run.imageSources?.length ? { imageSources: run.imageSources } : {}),
        ...(run.supervisionId ? { supervisionId: run.supervisionId } : {}),
        ...(last.memoryOnly
          ? { memoryOnly: true }
          : {}),
        steps: run.steps,
        ...(run.sources?.length ? { sources: run.sources } : {}),
        via: "text",
        ...(willSpeak ? { spoken: true } : {}),
      });
      this.context.remember(owner, last, published, run);
      if (willSpeak) this.speakItem(draftId, said, mood);
      this.event({
        kind: "assistant.turn",
        msg: `text answered in ${Date.now() - t0}ms`,
        data: {
          occasion: "text",
          from: who,
          ms: Date.now() - t0,
          tools: run.tools.join(",") || undefined,
        },
      });
    } catch (e) {
      if (!current()) return;
      this.event({ kind: "assistant.turn", level: "error", msg: `text request failed after ${Date.now() - t0}ms` });
      this.put({ id: draftId, ts: this.now(), role: "assistant", text: UNAVAILABLE, error: true });
    }
  }

  warmupVoice() {
    this.speech.warmupVoice();
  }
  stopChatSpeech(release = false) {
    this.speech.stopChatSpeech(release);
  }
  speakItem(id: string, text?: string, mood?: VoiceMood, adviceVersion?: string) {
    const item = this.items.find(i => i.id === id);
    if (item && !this.notices.visible(item, this.readScope().readable)) return null;
    return this.speech.speakItem(id, text, mood, adviceVersion);
  }
  playbackText(id: string, requested?: string, adviceVersion?: string) {
    const item = this.items.find(i => i.id === id);
    if (item && !this.notices.visible(item, this.readScope().readable)) return;
    const text = item && assistantPlaybackText(item, adviceVersion);
    if (!item || !text) return;
    const lines = [text];
    if (item.draftNote && !item.dialogue) lines.push(text.slice(0, -item.draftNote.promptLength).trim());
    return requested === undefined ? lines[0] : lines.find(line => line === requested);
  }
  delegate(...args: Parameters<VoiceTurns["delegate"]>) {
    return this.voiceTurns.delegate(...args);
  }
  /** Finds an online computer offering local ASR/TTS voice service. */
  findVoiceHost(preferredId?: string): Device | undefined {
    const hosts = this.host
      .devices()
      .filter((d) => d.kind === "host" && d.online && d.sources?.includes("local-voice"));
    if (preferredId) {
      const exact = hosts.find((d) => d.id === preferredId);
      if (exact) return exact;
    }
    return hosts[0];
  }

  /** Forwards a voice RPC (`voice.*`) to a host over the existing hostd WebSocket. */
  callVoiceHost<M extends RpcMethod>(
    deviceId: string,
    method: M,
    params: RpcParams<M>,
    timeoutMs = 30_000,
  ): Promise<RpcResult<M>> {
    return this.host.call(deviceId, method, params, timeoutMs);
  }

  speakTurn(...args: Parameters<VoiceTurns["speakTurn"]>) {
    return this.voiceTurns.speakTurn(...args);
  }
  private deviceName(id: string): string {
    return this.host.devices().find((d) => d.id === id)?.name ?? "未知电脑";
  }

  /** A call to a computer; an older xiaoaixiaoai there answers "unknown method" for newer features. */
  private async ask<M extends RpcMethod>(
    deviceId: string,
    method: M,
    params: RpcParams<M>,
    timeoutMs = 15_000,
  ): Promise<RpcResult<M>> {
    try {
      return await this.host.call(deviceId, method, params, timeoutMs);
    } catch (e) {
      if (/^unknown method/i.test((e as Error).message))
        throw new Error(
          `「${this.deviceName(deviceId)}」上的 xiaoaixiaoai 版本旧，还没有这个功能，要先在那台电脑上更新`,
        );
      if (method === "session.events") throw new Error("未能核对原会话，请检查电脑连接后重试。");
      throw e;
    }
  }

  // Capture scalar identity, not the mutable agent object. editProjects
  // preserves unrelated links and replaces only the edited assignment.
  private recipientCheck(agent: Agent) {
    const { key, sessionKey, isShell } = agent;
    const origin = originOf(agent);
    const assignment = projectFor(this.desk.projects, agent);
    return () => {
      const current = this.agentByKey(key);
      if (
        this.closed ||
        !current ||
        current.sessionKey !== sessionKey ||
        current.isShell !== isShell ||
        !sameOrigin(origin, current) ||
        projectFor(this.desk.projects, current) !== assignment
      )
        throw new Error("原会话或项目分工已变化，请重新核对。");
    };
  }

  private turnAgent(input: unknown, turn: Turn): Agent {
    if (!turn.projectScope) throw new Error("没有授权范围。");
    const a = scopedAgent(turn.projectScope, input);
    const check = turn.recipients?.get(a.key);
    if (!check) throw new Error("请重新选择项目和分工。");
    check();
    return a;
  }

  prepareReply(input: AssistantReplyDraft, from?: Asker) {
    if (!from || !this.permissions.owner(from.id)) throw new Error("无法核实本人身份。");
    if (!this.llm) throw new Error(UNAVAILABLE);
    return this.draftControls.manual(from.id, (key) => this.writer.prepareReply(input, key, from.id));
  }
  compose(key: string, session: string, replyId: string, instruction: string, from?: Asker) {
    if (!from || !this.permissions.owner(from.id)) throw new Error("无法核实本人身份。");
    if (!this.llm) throw new Error(UNAVAILABLE);
    return this.draftControls.manual(from.id, (token) =>
      this.writer.compose(key, session, replyId, instruction, token, from.id),
    );
  }
  editDraft(id: string, text: string) {
    return this.cards.editDraft(id, text);
  }
  decide(id: string, decision: "confirm" | "cancel", actor: string) {
    return this.cards.decide(id, decision, actor);
  }
  stopSupervision(id: string) {
    return this.supervision.stopSupervision(id);
  }
  releaseJobs() {
    return this.supervision.releaseJobs();
  }
  submitReleaseReport(report: ReleaseReport) {
    this.supervision.submitReleaseReport(report);
  }
  onLedgerCapture(input: { transaction: LedgerTransaction; state: LedgerState; alert: LedgerAlertSummary }) {
    return this.ledgerAlerts.onLedgerCapture(input);
  }
  noteUserTouch(key: string) {
    this.watches.noteUserTouch(key);
  }
  onHostOffline(deviceId: string) {
    this.onAgents(deviceId, []);
  }
  onAgents(deviceId: string, agents: Agent[]) {
    if (agents.length) this.permissions.syncPaired(deviceId);
    this.capabilities.retireUnavailable(this.items);
    this.pending.expire();
    this.context.prune(this.permissions.snapshot("read"));
    this.cards.checkDevice(deviceId, agents);
    this.monitor.onAgents(deviceId, agents);
    this.watches.onAgents(deviceId, agents);
  }
  private async applyLife(c: AffairCommand, owner: string) {
    if (c.op === "create" || "id" in c) return this.agenda.change(c, { owner });
    await this.manage(c);
  }
  async manage(command: AffairCommand, owner?: string): Promise<void> {
    const now = this.now();
    if (!command || typeof command !== "object") throw new Error("请检查事务。");
    if (command.op === "bind" || command.op === "unbind") {
      this.desk.edit(command);
      const target = this.agentByKey(command.agent);
      if (target) this.permissions.syncPaired(target.deviceId);
      this.thread.cancelListening();
      this.capabilities.retireUnavailable(this.items);
      this.pending.expire();
      this.context.prune(this.permissions.snapshot("read"));
      this.personalRequests.clear();
      for (const sup of [...this.supervision.entries]) {
        if (sup.assignment?.agent === command.agent && sup.assignment.session === command.session)
          this.supervision.endReassignedSupervision(sup);
      }
      this.cards.reassigned(command);
      this.host.toViewers({ type: "assistant_reset" });
      return;
    }
    if (command.op === "briefing" || command.op === "quiet" || command.op === "read") {
      this.desk.manage(command);
      if (command.op === "quiet") this.tickAffairs(now);
      return;
    }
    await this.agenda.change(command, { owner });
    if ("id" in command) this.desk.discardCompletion(command.id);
  }

  private tickAffairs(now: number) {
    this.desk.tick(now);
    this.receipts.tick();
    this.monitor.tick(now);
    this.cards.checkPending(now);
  }
  private later(ms: number, fn: () => Promise<void>): void {
    const t = setTimeout(() => {
      this.timers.delete(t);
      fn().catch((e) =>
        this.event({ kind: "wake", level: "warn", msg: `notice failed: ${(e as Error).message.slice(0, 200)}` }),
      );
    }, ms);
    this.timers.add(t);
  }

  private agentByKey(key: string): Agent | undefined {
    return this.host.agents().find((x) => x.key === key);
  }

  private emit(...args: Parameters<NoticePublisher["emit"]>) {
    return this.notices.emit(...args);
  }

  private tickReminders(): void {
    const t = this.now();
    this.tickAffairs(t);
    this.pending.expire();
  }
  // -------------------------------------------------------------------------
  // Names and the snapshot
  // -------------------------------------------------------------------------

  private directory(agents = this.host.agents()): AgentDirectory {
    return agentDirectory(agents, this.host.devices());
  }

  private handleOf(a: Agent): string {
    return this.directory().handleOf(a);
  }

  private handleByKey(key: string | undefined): string {
    const a = key ? this.agentByKey(key) : undefined;
    return a ? this.handleOf(a) : "一个已经关掉的 agent";
  }

  noticesSince(since: number) {
    return this.notices.noticesSince(since);
  }
}
