import { effectiveAgentStatus, type AgentGrant, type AssistantItem, type Notice, type BriefSource } from "@xiaoaixiaoai/protocol";
import { visibleImages } from "./image-scope.ts";
import type { Permissions } from "./permissions.ts";
import type { Store } from "../store.ts";
import type { EventInput } from "../eventlog.ts";
import type { VoiceSink, NoticeSink, AssistantHost } from "./assistant-ports.ts";
import type { ProjectDesk } from "./project-desk.ts";
import { newId } from "./assistant-format.ts";
import { inferVoiceMood, type VoiceMood } from "./speech.ts";

/** Carry only the caller's pinned permission. No look-up can substitute
 * today's grant for a missing or older one on a delayed notification. */
export function noticeGrant(agent?: string, session?: string, version?: number): Notice["grantVersions"] {
  return agent && session && version !== undefined ? [{ agent, session, version }] : undefined;
}

export type LedgerNoticeSource = { version: string; transaction: string };
type SavedNotice = Notice & { ledgerSource?: LedgerNoticeSource };

interface Ports {
  allowsHandover?: (notice: Omit<Notice, "id" | "ts">, item?: AssistantItem) => boolean;
  permissions: Pick<Permissions, "check" | "offlineDeadline">;
  now: () => number;
  closed: () => boolean;
  workQuiet: () => boolean;
  busy: () => boolean;
  replyMode: () => string;
  summaries: () => Iterable<unknown>;
  store: Pick<Store, "putNotice" | "noticesSince">;
  host: Pick<AssistantHost, "devices" | "agents" | "ledger">;
  admit: ProjectDesk["admit"];
  speakItem: (id: string, text: string, mood?: VoiceMood) => void;
  event: (e: EventInput) => void;
  put: (it: AssistantItem) => AssistantItem;
}
export class NoticePublisher {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }
  private boardSig = "";
  private sinks = new Set<NoticeSink>();
  private voices = new Set<VoiceSink>();
  get calls() {
    return this.voices.size;
  }
  refreshVoice() {
    for (const v of this.voices) v.board?.();
  }
  onNotice(sink: NoticeSink): () => void {
    this.sinks.add(sink);
    return () => this.sinks.delete(sink);
  }

  attachVoice(v: VoiceSink): () => void {
    if (!this.voices.size) this.boardSig = "";
    this.voices.add(v);
    return () => this.voices.delete(v);
  }

  private lastNoticeTs = 0;

  nextNoticeTs(): number {
    const t = Math.max(this.ports.now(), this.lastNoticeTs + 1);
    this.lastNoticeTs = t;
    return t;
  }

  publish(notice: Notice, ledgerSource?: LedgerNoticeSource) {
    if (this.ports.closed() || !this.allowed(notice, ledgerSource)) return 0;
    this.ports.store.putNotice(notice.id, notice.ts, ledgerSource ? { ...notice, ledgerSource } : notice);
    for (const s of this.sinks) s(notice);
    for (const v of this.voices) v.notice(notice);
    return this.sinks.size;
  }
  canSpeak() {
    return (
      !this.ports.closed() &&
      this.ports.replyMode() === "voice" &&
      !this.voices.size &&
      !this.ports.busy() &&
      this.ports.host.devices().some((d) => d.kind === "viewer" && d.online)
    );
  }
  /** Reuse the same publication scope for the transcript, replay and voice.
   * The caller supplies the current read grants for one synchronous snapshot. */
  visible(item: AssistantItem, readable: ReadonlyMap<string, AgentGrant>): boolean {
    if (!visibleImages(item, readable)) return false;
    const n = item.notice;
    if (!n) return item.role !== "notice";
    if (item.role !== "notice" || n.runtimeTask || n.ts !== item.ts ||
        n.agentSessionKey !== item.agentSessionKey || n.supervisionId !== item.supervisionId) return false;
    const pinned = (s: { agent: string; session: string }) =>
      n.grantVersions?.some(g => g.agent === s.agent && g.session === s.session);
    if (item.sources?.some(s => !pinned(s)) || n.observations?.some(s => !pinned(s))) return false;
    return this.allowed(n, undefined, { item, readable });
  }

  private allowed(notice: Omit<Notice, "id" | "ts">, ledgerSource?: LedgerNoticeSource,
    history?: { item: AssistantItem; readable: ReadonlyMap<string, AgentGrant> }) {
    if (notice.handover) return !!this.ports.allowsHandover?.(notice, history?.item);
    const grants = notice.grantVersions;
    if (!grants?.length) {
      if (notice.agent || notice.service || notice.kind !== "reminder") return false;
      // Timed reminders have an affair ID. An unscoped legacy reminder
      // could contain private ledger data with no original activation.
      if (!ledgerSource) return !!notice.affairId;
      return !!ledgerSource.version &&
        this.ports.host.ledger?.captureVersion(ledgerSource.transaction) === ledgerSource.version;
    }
    if (notice.agent && !grants.some((g) =>
      g.agent === notice.agent && g.session === notice.agentSessionKey)) return false;
    return grants.every(({ agent, session, version }) => {
      if (version === undefined) return false;
      if (history) {
        const g = history.readable.get(agent);
        if (g) return g.target.session === session && g.version === version && g.capabilities.includes("notify");
      } else {
        const a = this.ports.host.agents().find(a => a.key === agent && a.sessionKey === session);
        if (a) return this.ports.permissions.check(a, "notify", version) === version;
      }
      return !notice.agent && notice.kind === "reminder" && !!notice.affairId &&
        grants.length === 1 && this.ports.permissions.offlineDeadline(agent, session, version);
    });
  }

  async emit(n: Omit<Notice, "id" | "ts">, agentSessionKey?: string, sources?: BriefSource[]): Promise<void> {
    if (this.ports.closed()) return;
    if (!this.allowed({ ...n, agentSessionKey })) return;
    if (sources?.some((s) => !n.grantVersions?.some((g) => g.agent === s.agent && g.session === s.session))) return;
    if (!this.ports.admit(n, agentSessionKey, sources)) return;
    const agents = this.ports.host.agents();
    const observations = n.handover ? undefined : n.grantVersions?.flatMap(({ agent, session }) => {
      const live = agents.find(a => a.key === agent && a.sessionKey === session);
      return live ? [{ agent, session, status: effectiveAgentStatus(live),
        ...(live.observation && { observation: { ...live.observation } }) }] : [];
    });
    const notice: Notice = { ...n, agentSessionKey, id: newId("n"), ts: this.nextNoticeTs(), observations };
    const itemId = `item-${notice.id}`;
    this.ports.put({
      id: itemId,
      ts: notice.ts,
      role: "notice",
      ...(notice.supervisionId && { supervisionId: notice.supervisionId }),
      text: [notice.body, notice.details].filter(Boolean).join("\n"),
      notice,
      agentSessionKey,
      ...(sources?.length ? { sources } : {}),
    });
    this.publish(notice);
    const willSpeak = this.canSpeak();
    if (willSpeak) {
      this.ports.speakItem(itemId, notice.body, inferVoiceMood(notice.body, { verdict: notice.verdict }));
    }
    this.ports.event({
      kind: "notice",
      msg: `${notice.kind}${notice.verdict ? `/${notice.verdict}` : ""} delivered`,
      data: { agent: notice.agent, phones: this.sinks.size, calls: this.voices.size, speak: willSpeak },
    });
    this.boardChanged();
  }

  boardChanged(): void {
    if (!this.voices.size) return;
    const sig = this.ports.workQuiet()
      ? "quiet"
      : `${this.ports.host
          .agents()
          .filter((a) => !a.isShell)
          .map((a) => `${a.key}:${effectiveAgentStatus(a)}`)
          .join("|")}#${[...this.ports.summaries()].join("|")}`;
    if (sig === this.boardSig) return;
    this.boardSig = sig;
    for (const v of this.voices) v.board?.();
  }

  /** Notices a phone missed while its push channel was down. */
  noticesSince(since: number): Notice[] {
    return this.ports.store.noticesSince<SavedNotice>(Math.max(since, this.ports.now() - 86_400_000), 20)
      .flatMap(({ ledgerSource, ...n }) =>
        this.allowed(n, ledgerSource) && (!this.ports.workQuiet() || n.kind === "reminder") ? [n] : []);
  }
}
