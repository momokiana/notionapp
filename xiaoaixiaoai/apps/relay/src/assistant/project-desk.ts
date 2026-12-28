import type { Affair, AffairCommand, AssistantItem, BriefSource, ProjectLink } from "@xiaoaixiaoai/protocol";
import type { WakeEngine } from "./wake-engine.ts";
import { DailyBriefing } from "./daily-briefing.ts";
import { editProjects, type ProjectCommand, type ProjectView } from "./projects.ts";
import { ProjectUpdates, type Publish, type Settings } from "./project-updates.ts";

type DeskOptions = Omit<ProjectView, "links"> & {
  store: Settings;
  wake: WakeEngine;
  now: () => number;
  closed: () => boolean;
  emit: Publish;
  reset: () => void;
  boardChanged: () => void;
  log: (message: string) => void;
  items?: () => readonly Pick<AssistantItem, "sources" | "ts">[];
};

type Preference = Extract<AffairCommand, { op: "briefing" | "quiet" | "read" }>;

/** Owns the project assignments. Briefing and notification policies get a
 * read-only view, with no way to send a message, edit a task or grant access. */
export class ProjectDesk {
  readonly view: ProjectView;
  private readonly options: DeskOptions;
  private readonly daily: DailyBriefing;
  private readonly updates: ProjectUpdates;
  private links: ProjectLink[];
  private readonly changes = { quiet: 0, briefing: 0 };

  constructor(options: DeskOptions) {
    this.options = options;
    const { store, now, agents, devices, affairs, read, closed, emit, reset, log } = options;
    this.links = store.getSetting("assistantProjects") ?? [];
    this.view = { agents, devices, affairs, read, links: () => this.links };
    this.updates = new ProjectUpdates(store, this.view, options.wake, options.items);
    this.daily = new DailyBriefing({
      store,
      wake: options.wake,
      now,
      emit,
      reset,
      log,
      view: this.view,
      available: () => !closed() && now() >= this.quietUntil,
      covered: (sources) => this.updates.coveredByDaily(sources),
    });
  }

  get projects() {
    return this.links;
  }

  get reading() {
    return this.updates.reading;
  }

  deferredCompletion(f: Affair, proof?: BriefSource[]) {
    return this.updates.deferredCompletion(f, proof);
  }

  discardCompletion(affairId?: string) {
    this.updates.discardCompletion(affairId);
  }

  get quietUntil() {
    return this.updates.quietUntil;
  }

  get briefing() {
    return this.daily.current;
  }

  preferences() {
    return { quietUntil: this.quietUntil, briefing: this.briefing?.time, revisions: { ...this.changes } };
  }

  /** The caller invalidates cards and supervisions before broadcasting. */
  edit(command: ProjectCommand) {
    const agent = this.view.agents().find((a) => a.key === command.agent);
    const next = editProjects(this.links, command, agent, this.options.now());
    this.options.store.putSetting("assistantProjects", next);
    this.links = next;
  }

  manage(command: Preference) {
    if (command.op !== "read") this.changes[command.op]++;
    if (command.op === "briefing") return this.daily.set(command.time);
    if (command.op === "read" && !this.updates.read(command)) return;
    if (command.op === "quiet") {
      this.updates.quiet(command.until, this.options.now());
      this.options.boardChanged();
    }
    this.options.reset();
  }

  tick(now: number) {
    if (this.options.closed()) return;
    if (this.quietUntil && now >= this.quietUntil) this.manage({ op: "quiet", until: 0 });
    if (!this.daily.tick(now)) this.updates.flush(now, this.options.emit);
  }

  admit(...[notice, session, sources]: Parameters<Publish>): boolean {
    return this.updates.admit(notice, this.options.now(), session, sources);
  }
}
