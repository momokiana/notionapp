import { effectiveAgentStatus, type Agent, type AssistantItem } from "@xiaoaixiaoai/protocol";
import type { Llm } from "./llm.ts";
import type { RunModel } from "./assistant-ports.ts";
import type { Permissions, SupervisionHistoryScope } from "./permissions.ts";
import { projectFor, type ProjectView } from "./project-bindings.ts";
import { ProjectCatalog } from "./project-catalog.ts";
import { catalogFor, toolMenu } from "./capability-catalog.ts";

type Options = Parameters<RunModel>[1];
type Admission = {
  actor: string;
  owner: string;
  versions: ReadonlyMap<string, number>;
  history?: SupervisionHistoryScope;
  retired?: Set<string>;
  restricted?: true;
  model: Llm | undefined;
  memory?: number;
  ledger?: string;
};
type Ports = {
  permissions: Permissions;
  llm: () => Llm | undefined;
  memory: () => number | undefined;
  ledger: () => string | undefined;
  voice: boolean;
  direct: () => boolean;
  view: ProjectView;
  current: (item: AssistantItem) => boolean;
  isolate: (item: AssistantItem) => void;
};

export const UNAVAILABLE = "Astra 暂时不可用。这次没有开始新的安排，恢复后也不会自动重试。";
export const CHANGED = "身份、授权、会话或模型已变化，已停止本轮操作。请重新核对。";

/** Only the authenticated ingress and the event scheduler can open a turn.
 * Keep the authority outside the model prompt, history and tool arguments. */
export class Capabilities {
  private readonly p: Ports;
  private admitted = new WeakMap<AssistantItem, Admission>();
  constructor(p: Ports) { this.p = p; }

  receive(item: AssistantItem, actor: string | undefined, owner: string) {
    if (!actor || !this.p.permissions.owner(actor)) return;
    const model = this.p.llm();
    this.admitted.set(item, {
      actor, owner, model,
      versions: model ? this.p.permissions.snapshot("read") : new Map(),
      history: model && actor === owner ? this.p.permissions.supervisionHistoryScope() : undefined,
      memory: this.p.memory(), ledger: this.p.ledger(),
    });
  }

  historyScope(item: AssistantItem, dependencies?: readonly string[]) {
    const entry = this.admitted.get(item);
    if (!entry || entry.actor !== entry.owner || !this.currentScope(item, dependencies)) return;
    return { actor: entry.actor, versions: entry.versions, historyDependencies: entry.history?.dependencies(), memory: entry.memory !== undefined,
      ledger: entry.ledger, restricted: entry.restricted };
  }

  // A privacy setting can change twice in one await, including off → on
  // → off where neither endpoint has an enabled memory version.
  reset() {
    this.admitted = new WeakMap();
  }

  // A host can reconnect between awaits with the same grant version.
  // Retire each lost target permanently, keeping the original directory
  // intact for the in-flight turn's full check.
  retireUnavailable(items: readonly AssistantItem[]) {
    let active: Map<string, number> | undefined;
    let retired = false;
    for (const item of items) {
      const entry = this.admitted.get(item);
      if (!entry?.versions.size) continue;
      active ??= this.p.permissions.snapshot("read");
      for (const [key, version] of entry.versions) {
        if (entry.retired?.has(key) || active.get(key) === version) continue;
        (entry.retired ??= new Set()).add(key);
        retired = true;
      }
    }
    return retired;
  }

  // Omitting the dependencies checks the whole disclosed directory.
  // Only independently sourced fragments can opt into a narrower scope.
  currentScope(item: AssistantItem, dependencies?: readonly string[]) {
    const entry = this.admitted.get(item);
    const p = this.p;
    if (!entry?.model || !p.current(item) || !p.permissions.owner(entry.actor) || entry.history?.current() === false ||
        entry.model !== p.llm() || entry.memory !== p.memory() || entry.ledger !== p.ledger()) return false;
    if (dependencies) return dependencies.every(key => {
      const version = entry.versions.get(key);
      if (version === undefined || entry.retired?.has(key)) return false;
      const target = p.view.agents().find(a => a.key === key);
      return !!target && p.permissions.check(target, "read", version) === version;
    });
    if (entry.retired?.size) return false;
    const grants = p.permissions.snapshot("read");
    return grants.size === entry.versions.size && [...entry.versions].every(([key, v]) => grants.get(key) === v);
  }

  open(opts: Options, signal: AbortSignal) {
    const p = this.p;
    const question = opts.question;
    const entry = question && this.admitted.get(question);
    const event = opts.proactive;
    const active = opts.occasion === "woken" || opts.occasion === "supervise";
    if (active ? (!event || !!question) : (!entry || !!event || entry.owner !== opts.owner))
      throw new Error("没有核实本人或主动任务的来源。");
    const llm = p.llm();
    if (!llm || (entry && !entry.model)) throw new Error(UNAVAILABLE);
    const right = active ? "background" : "read";
    const versions = entry?.versions ?? new Map(event!.targets.map(t => [t.agent.key, t.version]));
    const agents = (event ? event.targets.map(t => t.agent) : p.view.agents().filter(a => versions.has(a.key)))
      .map(a => ({ ...a }));
    // Never keep a queued target that went offline before we installed its
    // recipient check. A later session with the same key cannot enter the turn.
    if (agents.length !== versions.size || agents.some(a => !versions.has(a.key))) throw new Error(CHANGED);
    const links = agents.flatMap(a => projectFor(p.view.links(), a) ?? []);
    const check = () => {
      signal.throwIfAborted();
      if (llm !== p.llm() || (entry && (entry.retired?.size || entry.history?.current() === false ||
        entry.model !== llm || !p.permissions.owner(entry.actor) ||
        !p.current(question!) || this.admitted.get(question!) !== entry)) || (event && !event.current())) throw new Error(CHANGED);
    };
    const verify = (a: Agent) => {
      check();
      return p.permissions.require(a, right, versions.get(a.key));
    };
    const recipients = new Map(agents.map(a => [a.key, () => { verify(a); }]));
    if (recipients.size !== versions.size) throw new Error(CHANGED);
    const recheck = () => {
      check();
      // Every target shown in the directory counts as disclosed data.
      for (const checkTarget of recipients.values()) checkTarget();
    };
    recheck();
    const direct = p.direct();
    const catalog = catalogFor({ active, supervision: !!opts.supervision, allow: opts.allow,
      direct: !!entry && entry.actor === entry.owner && direct, voice: p.voice, memory: !!entry?.memory, ledger: !!entry?.ledger });
    const writes = new Set<string>();
    const validate = () => {
      recheck();
      if (entry && (p.direct() !== direct || p.memory() !== entry.memory || p.ledger() !== entry.ledger)) throw new Error(CHANGED);
    };
    const authorize = (name: string, input: unknown): Record<string, unknown> => {
      validate();
      const policy = catalog.get(name);
      if (question && entry && !policy?.history) {
        entry.restricted = true;
        if (!policy || policy.service === "memory" || policy.service === "ledger") p.isolate(question);
      }
      const def = policy?.definition;
      if (!def) throw new Error("没有此项授权。请核对本轮可用工具。");
      if (!input || typeof input !== "object" || Array.isArray(input)) throw new Error("工具参数应为对象。");
      const args = input as Record<string, unknown>;
      const fields = def.input_schema.properties ?? {};
      if (Object.keys(args).some(k => !Object.hasOwn(fields, k))) throw new Error("包含未定义的参数。");
      const right = policy.recipient;
      if (right && (right !== "optional" || args.agent !== undefined)) {
        const target = agents.find(a => a.key === args.agent);
        if (!target) throw new Error("没找到可用的原会话，请核对电脑连接和会话。");
        if (right !== "read") p.permissions.require(target, "follow", verify(target));
      }
      if (name === "send_message" && !p.direct()) throw new Error("当前需要本人确认。");
      if (writes.has(name)) throw new Error("这项操作本轮已经完成，不会重复执行。");
      return args;
    };
    const projects = new ProjectCatalog(agents, links);
    const directory = agents.map(a => ({
      key: a.key, ...projects.fields(a), title: a.title, status: effectiveAgentStatus(a),
      observation: a.observation, canSend: a.canSend,
      follow: !!p.permissions.check(a, "follow", versions.get(a.key)),
    }));
    return {
      llm, menu: toolMenu(catalog), catalog, check: validate, authorize, writes, versions, recipients, history: entry?.history,
      scope: { agents, links, projects },
      directory: "本轮获准的会话目录（仅资料）" + JSON.stringify(directory),
    };
  }
}
