import {
  AGENT_CAPABILITIES,
  grantTarget,
  matchesSupervisionHistory,
  sameProjectTarget,
  type Agent,
  type AgentCapability,
  type AgentGrant,
  type GrantTarget,
  type PermissionCommand,
  type ProjectLink,
  type Supervision,
} from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";

const labels: Record<AgentCapability, string> = {
  read: "前台阅读", background: "后台阅读", notify: "主动通知", follow: "受托跟进",
};
const validId = (x: unknown): x is string => typeof x === "string" && x.trim().length > 0;

/** A capability for saved handoffs only. These versions never enter the
 * live directory, a recipient map, proactive wakes or the send path. */
export interface SupervisionHistoryScope {
  disclose(s: Supervision): boolean;
  current(): boolean;
  dependencies(): [string, number][];
}

/** A host can publish duplicate or malformed keys. Never resolve ambiguity by order. */
function uniqueAgent(agents: readonly Agent[], key: string) {
  const matches = agents.filter((a) => a.key === key);
  return matches.length === 1 && eligible(matches[0]!) ? matches[0] : undefined;
}

function eligible(a: Agent) {
  return !a.isShell && validId(a.key) && validId(a.deviceId) && validId(a.sessionKey) && validId(a.harness) &&
    (a.cwd === undefined || typeof a.cwd === "string") && (a.where === undefined || typeof a.where === "string");
}

function currentBinding(target: GrantTarget, links: readonly ProjectLink[]) {
  const matching = links.filter((l) => l.agent === target.agent && l.session === target.session);
  if (!matching.length) return target.binding === null;
  const link = matching[0]!;
  return matching.length === 1 && link.updatedAt === target.binding &&
    link.device === target.device && link.harness === target.harness &&
    link.cwd === target.cwd && link.where === target.where;
}

function currentTarget(target: GrantTarget, a: Agent, links: readonly ProjectLink[]) {
  return sameProjectTarget(target, a) && currentBinding(target, links);
}

/** One relay is one owner's account. An authenticated viewer (or the admin)
 * may manage its permissions. A host, a model and event payloads never can.
 * Snapshots are fences, never authority: recheck at each read, use and write. */
export class Permissions {
  private readonly store: Store;
  private readonly agents: () => readonly Agent[];
  private readonly now: () => number;
  private readonly changed?: () => void;

  constructor(store: Store, agents: () => readonly Agent[], now: () => number = Date.now, changed?: () => void) {
    this.changed = changed;
    this.store = store;
    this.agents = agents;
    this.now = now;
  }

  owner(id: string | undefined): boolean {
    return id === "admin" || (validId(id) && this.store.getDevice(id)?.kind === "viewer");
  }

  list(): AgentGrant[] {
    return this.store.listAgentGrants();
  }

  /** The relay already authenticated the host and rewrote the snapshot's device IDs.
   * A version binds pending work to the exact session and assignment, never to a title.
   * Replaying a heartbeat must not rotate that version or resurrect an old draft. */
  syncPaired(device: string) {
    if (this.store.getDevice(device)?.kind !== "host") return;
    const directory = this.agents();
    const links = this.links();
    const seen = new Set<string>();
    const duplicates = new Set<string>();
    for (const a of directory) {
      if (seen.has(a.key)) duplicates.add(a.key);
      seen.add(a.key);
    }
    let next: number | undefined;
    for (const a of directory) {
      if (a.deviceId !== device || duplicates.has(a.key) || !eligible(a)) continue;
      const matches = links.filter(l => l.agent === a.key && l.session === a.sessionKey);
      if (matches.length > 1 || (matches[0] && !sameProjectTarget(matches[0], a))) continue;
      const old = this.store.getAgentGrant(a.key, a.sessionKey!);
      // An explicit restriction from a legacy viewer is not a heartbeat.
      if (old && !old.source) continue;
      if (old?.source === "pairing" && old.capabilities.length && currentTarget(old.target, a, links)) continue;
      next ??= this.store.nextGrantVersion();
      this.store.writeAgentGrant({
        source: "pairing", issuedBy: device, target: grantTarget(a, matches[0]),
        capabilities: [...AGENT_CAPABILITIES], expiresAt: null, version: next++,
      }, old?.version ?? null);
    }
  }

  issuerCurrent(g: AgentGrant) {
    return g.source === "pairing"
      ? g.issuedBy === g.target.device && this.store.getDevice(g.issuedBy)?.kind === "host"
      : this.owner(g.issuedBy);
  }

  private links(): ProjectLink[] {
    return this.store.getSetting<ProjectLink[]>("assistantProjects") ?? [];
  }

  private valid(g: AgentGrant, links: readonly ProjectLink[]) {
    return this.issuerCurrent(g) && (g.expiresAt === null || this.now() < g.expiresAt) &&
      currentBinding(g.target, links);
  }

  private allowed(g: AgentGrant, a: Agent, capability: AgentCapability, links: readonly ProjectLink[]) {
    return g.capabilities.includes(capability) && sameProjectTarget(g.target, a) && this.valid(g, links);
  }

  canReadSupervisionHistory(s: Supervision) {
    if (!s.agent || !s.session || !s.endedAt || s.endedAt > this.now()) return false;
    const grant = this.store.getAgentGrant(s.agent, s.session);
    if (!grant || !this.issuerCurrent(grant) || !matchesSupervisionHistory(s, grant, this.links(), this.now())) return false;
    const agents = this.agents();
    if (agents.some(a => a.key === s.agent)) {
      const live = uniqueAgent(agents, s.agent);
      return !!live && sameProjectTarget(grant.target, live);
    }
    // No entry is a temporary absence only while the original paired
    // computer remains registered. An unrelated host never fills this gap.
    return this.store.getDevice(grant.target.device)?.kind === "host";
  }

  /** Capture only grants whose session was absent on owner admission.
   * Record the dependency before its first disclosure, including the
   * initial index. Recheck it after asynchronous model/tool boundaries. */
  supervisionHistoryScope(): SupervisionHistoryScope {
    const live = new Set(this.agents().map(a => a.key));
    const links = this.links();
    const admitted = new Map(this.list().filter(g => !live.has(g.target.agent) &&
      AGENT_CAPABILITIES.every(c => g.capabilities.includes(c)) && this.valid(g, links) &&
      this.store.getDevice(g.target.device)?.kind === "host").map(g => [g.version, g]));
    const used = new Map<number, Supervision>();
    return {
      disclose: s => {
        const grant = s.grantVersion !== undefined && admitted.get(s.grantVersion);
        if (!grant || grant.target.agent !== s.agent || grant.target.session !== s.session ||
            !this.canReadSupervisionHistory(s)) return false;
        used.set(grant.version, s);
        return true;
      },
      current: () => {
        for (const s of used.values()) if (!this.canReadSupervisionHistory(s)) return false;
        return true;
      },
      dependencies: () => [...used].map(([version, s]) => [s.agent!, version]),
    };
  }

  /** A missed deadline can display a generic reminder without a connected
   * host. This predicate supplies neither a target nor permission to read. */
  offlineDeadline(agent: string, session: string, version: number): boolean {
    if (this.agents().some((a) => a.key === agent)) return false;
    const g = this.store.getAgentGrant(agent, session);
    return !!g && g.version === version && this.valid(g, this.links()) &&
      g.capabilities.includes("notify") && g.capabilities.includes("follow") && g.capabilities.includes("background");
  }

  /** Read-only retention check for one synchronous history projection.
   * No authority to reveal a passage, select a target or call the host. */
  missingHistorySource() {
    let absent: Map<number, AgentGrant> | undefined;
    return (agent: string, version: number, noticeSession?: string) => {
      if (!absent) {
        const present = new Set(this.agents().map(a => a.key));
        const links = this.links();
        absent = new Map(this.list().filter(g => !present.has(g.target.agent) &&
          g.capabilities.includes("read") && this.valid(g, links)).map(g => [g.version, g]));
      }
      const grant = absent.get(version);
      return !!grant && grant.target.agent === agent && (noticeSession === undefined ||
        (grant.target.session === noticeSession && grant.capabilities.includes("notify")));
    };
  }

  snapshot(capability: AgentCapability): Map<string, number> {
    const result = new Map<string, number>();
    const agents = this.agents();
    const links = this.links();
    for (const g of this.list()) {
      if (!g.capabilities.includes(capability)) continue;
      const a = uniqueAgent(agents, g.target.agent);
      if (a && this.allowed(g, a, capability, links)) result.set(a.key, g.version);
    }
    return result;
  }

  check(agent: Agent, capability: AgentCapability, version?: number): number | undefined {
    if (!agent.sessionKey || (arguments.length >= 3 && version === undefined)) return;
    const g = this.store.getAgentGrant(agent.key, agent.sessionKey);
    if (!g || (version !== undefined && version !== g.version) || !sameProjectTarget(g.target, agent)) return;
    const current = uniqueAgent(this.agents(), agent.key);
    if (current && this.allowed(g, current, capability, this.links())) return g.version;
  }

  require(agent: Agent, capability: AgentCapability, version?: number): number {
    const active = arguments.length < 3 ? this.check(agent, capability) : this.check(agent, capability, version);
    if (active === undefined)
      throw new Error("缺少有效的" + labels[capability] + "权限。请检查电脑连接和原会话是否仍然有效。");
    return active;
  }

  /** Dedicated manual endpoint only. The owner id comes from the authenticated
   * connection. The database compare-and-swap survives restart and revocation. */
  change(owner: string, cmd: PermissionCommand): AgentGrant {
    if (!this.owner(owner)) throw new Error("仅限本人在已配对的手机上管理授权。");
    if (cmd?.confirmed !== true || (cmd.op !== "grant" && cmd.op !== "revoke"))
      throw new Error("请单独确认这次权限变更。");
    const ref = cmd.op === "grant" ? cmd.target : cmd;
    if (!validId(ref?.agent) || !validId(ref?.session)) throw new Error("请选择具体会话。");
    const old = this.store.getAgentGrant(ref.agent, ref.session);
    if (cmd.previous !== (old?.version ?? null)) throw new Error("授权版本已变化，请刷新后再确认。");
    const version = this.store.nextGrantVersion();
    let next: AgentGrant;
    if (cmd.op === "revoke") {
      if (!old?.capabilities.length) throw new Error("这个会话没有可撤销的授权。");
      next = { target: old.target, issuedBy: owner, expiresAt: null, capabilities: [], version };
    } else {
      const { capabilities, expiresAt, target } = cmd;
      if (!Array.isArray(capabilities) || !capabilities.length || capabilities.length > AGENT_CAPABILITIES.length ||
          !capabilities.every((c) => AGENT_CAPABILITIES.includes(c)) || new Set(capabilities).size !== capabilities.length)
        throw new Error("请逐项选择允许的操作。");
      if (expiresAt !== null && (!Number.isSafeInteger(expiresAt) || expiresAt <= this.now() || expiresAt > 8.64e15))
        throw new Error("授权期限无效，请重新选择。");
      const a = uniqueAgent(this.agents(), target.agent);
      const links = this.links();
      if (!a || !currentTarget(target, a, links)) throw new Error("原会话或分工已变化，请刷新后核对。");
      const link = links.find((l) => sameProjectTarget(l, a));
      next = { target: grantTarget(a, link), capabilities: [...capabilities], issuedBy: owner, version, expiresAt };
    }
    this.store.writeAgentGrant(next, cmd.previous);
    this.changed?.();
    return next;
  }
}
