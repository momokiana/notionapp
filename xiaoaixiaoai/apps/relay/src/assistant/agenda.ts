import { noticeGrant } from "./notice-publisher.ts";
import {
  conversationHead,
  type OriginalRequest,
  type Affair,
  type AffairCommand,
  type ProjectLink,
  type Agent,
  type AssistantItem,
  type Reminder,
} from "@xiaoaixiaoai/protocol";
import type { Permissions } from "./permissions.ts";
import type { Store } from "../store.ts";
import { active, changeAffair, followsTarget, future, originOf } from "./affairs.ts";
import {
  appointmentKey, appointmentVersion, checkAppointmentSlot, editAppointment, type CompletionGoal,
} from "./personal-schedule.ts";
import { recordRevision, type AppointmentNames, type AppointmentRevisions, type SavedEdit } from "./appointment-history.ts";
import { projectFor, validPage, type ProjectView } from "./projects.ts";
import { titleOf } from "./agent-directory.ts";
import type { AssistantHost, PublishNotice } from "./assistant-ports.ts";
import { newId } from "./assistant-format.ts";

// Keep the minimum data required to look up an unacknowledged request with
// its deadline. The chat transcript can be cleared or pruned independently.
export type StoredAffair = Affair & {
  completionGoal?: CompletionGoal;
  titles?: AppointmentNames;
  revisions?: AppointmentRevisions;
  acceptedRequest?: string;
  submittedAfter?: OriginalRequest["after"];
  // The public latest field is an excerpt. Quiet-time revalidation compares
  // the full reply without saving a second copy of its private contents.
  replyFingerprint?: string;
  receipt?: Pick<OriginalRequest, "requestId" | "after"> & { rejection?: string };
};
export function affairSubject(a: Affair) {
  const target = a.target || "提醒";
  if (
    !a.project ||
    a.project === a.origin?.cwd ||
    a.project === a.origin?.where ||
    target.startsWith(a.project + " · ")
  )
    return target;
  return a.project + " · " + target;
}

interface Ports {
  permissions: Pick<Permissions, "require">;
  now: () => number;
  closed: () => boolean;
  reset: () => void;
  projectView: () => ProjectView;
  projects: () => readonly ProjectLink[];
  agentByKey: (key: string) => Agent | undefined;
  recipientCheck: (a: Agent) => () => void;
  ask: AssistantHost["call"];
  emit: PublishNotice;
  store: Pick<Store, "getSetting" | "putSetting">;
  unsettled: () => readonly AssistantItem[];
}

export class Agenda {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
    this.affairs = ports.store.getSetting<StoredAffair[]>("affairs") ?? [];
  }

  private affairs: StoredAffair[];
  get entries(): readonly StoredAffair[] {
    return this.affairs;
  }
  snapshot() {
    return this.affairs.map(({ receipt: _, acceptedRequest: _accepted, submittedAfter: _after,
      replyFingerprint: _fingerprint, titles: _titles, revisions: _revisions, completionGoal: _goal, ...entry }) => entry);
  }

  private persist(entries: StoredAffair[], broadcast: boolean) {
    try {
      this.ports.store.putSetting("affairs", entries);
    } catch (cause) {
      throw new Error("事务保存失败，请稍后核对。", { cause });
    }
    this.affairs = entries;
    if (broadcast) this.ports.reset();
  }

  /** Timers previously lived in assistant_reminders. Write the entire import
   * before its caller removes any old row. A restart between the two steps
   * must respect a changed or closed entry that already owns the legacy ID. */
  importTimers(timers: readonly Reminder[]) {
    const next = [...this.affairs];
    const ids = new Set(next.map(a => a.id));
    const slots = new Set(next.filter(a => !a.agent && (active(a) || a.reportedAt)).map(appointmentKey));
    for (const { id, text, createdAt, dueAt } of timers) {
      if (ids.has(id)) continue;
      const item: Affair = { id, version: 1, kind: "reminder", state: "waiting", text: text.trim(), createdAt, dueAt };
      const slot = appointmentKey(item);
      if (slots.has(slot)) continue;
      next.push(item);
      ids.add(id);
      slots.add(slot);
    }
    if (next.length !== this.affairs.length) this.persist(next, false);
  }

  cancelReminder(id: string): boolean {
    const existing = this.affairs.find(a => a.id === id && a.kind === "reminder" && !a.agent && active(a));
    if (!existing) return false;
    this.saveAffair(changeAffair(existing, { op: "cancel", id }, this.ports.now()));
    return true;
  }

  removeRejected(a: StoredAffair, broadcast: boolean) {
    this.persist(this.affairs.filter(f => f !== a), broadcast);
  }

  saveAffair(a: StoredAffair, broadcast = true) {
    this.save(a, broadcast);
  }

  private save(a: StoredAffair, broadcast = true, owner?: string) {
    // Every writer, including deadlines and manual pause/resume, advances
    // the same appointment revision. A restored older copy cannot win an ABA.
    if (!a.agent && (a.kind === "reminder" || a.kind === "todo")) {
      const previous = this.affairs.find(f => f.id === a.id);
      const version = previous ? appointmentVersion(previous) + 1 : 1;
      if (!Number.isSafeInteger(version) || version < 1 || (previous &&
          (previous.agent || previous.kind !== a.kind || appointmentVersion(a) !== appointmentVersion(previous))))
        throw new Error("私人事项已变化，请重新核对。");
      a = { ...a, version, ...(previous && { revisions: recordRevision(previous, a, owner) }) };
    }
    if (a.completionGoal && !active(a)) a = { ...a, completionGoal: undefined };
    if (a.receipt && !active(a)) {
      // Ending a follow stops polling, not a request already sent to the PC.
      // Keep only the original anchor while the closed entry is retained.
      a = {
        ...a,
        submittedAfter: a.receipt.rejection ? undefined : a.receipt.after,
        receipt: undefined,
        problem: undefined,
      };
    }
    const all = [...this.affairs.filter((x) => x.id !== a.id), a];
    // An unresolved card can outlive the closed history. Keep its cancellation
    // while the card exists so a restart cannot mistake it for a legacy send.
    const closed = all.filter((x) => !active(x));
    const unsettled = new Set(
      closed.length > 100
        ? this.ports
            .unsettled()
            .flatMap(({ action: x }) =>
              x?.kind === "send" && (x.state === "running" || x.state === "queued" || x.state === "unknown")
                ? [x.id]
                : [],
            )
        : [],
    );
    const keep = [
      ...all.filter(active),
      ...closed.filter((f, i) => i >= closed.length - 100 || (f.actionId && unsettled.has(f.actionId))),
    ];
    this.persist(keep, broadcast);
    return a;
  }

  editLife(command: SavedEdit) {
    const prior = this.affairs.find(f => f.id === command.id);
    if (!prior || this.ports.closed()) throw new Error("私人事项已变化，请重新核对。");
    const changed = editAppointment(prior, command, this.ports.now());
    if (changed === prior) return prior;
    checkAppointmentSlot(this.affairs, changed);
    // A title and the evidence for its replacement have one durable write.
    return this.save(changed.text === prior.text ? changed : { ...changed, titles: command.titles }, true, command.owner);
  }

  private authorize(agent: Agent, version: number) {
    this.ports.permissions.require(agent, "read", version);
    this.ports.permissions.require(agent, "background", version);
    this.ports.permissions.require(agent, "follow", version);
  }

  async change(command: Extract<AffairCommand, { op: "create" } | { id: string }>,
    { checkTurn, completionGoal, owner }: { checkTurn?: () => void; completionGoal?: CompletionGoal; owner?: string } = {}) {
    checkTurn?.();
    const now = this.ports.now();
    if (command.op !== "create") {
      const existing = this.affairs.find((a) => a.id === command.id);
      if (!existing) throw new Error("事务已变化。");
      if (command.op === "resume" && existing.kind === "follow" && existing.state === "paused") {
        if (existing.receipt?.rejection) {
          this.saveAffair({ ...existing, state: "done", receipt: undefined, pausedFrom: undefined });
          await this.ports.emit(
            {
              kind: "reminder",
              agent: existing.agent,
              grantVersions: noticeGrant(existing.agent, existing.session, existing.grantVersion),
              title: affairSubject(existing),
              body: existing.receipt.rejection,
              verdict: "failed",
              affairId: existing.id,
            },
            existing.session,
          );
          return;
        }
        const a = existing.agent && this.ports.agentByKey(existing.agent);
        if (!a || !followsTarget(existing, a)) throw new Error("原会话暂时离线或已变化，请到消息里核对。");
        // A resume cannot adopt a newly issued grant on a legacy or revoked follow.
        if (existing.grantVersion === undefined) throw new Error("旧跟进没有有效授权，请结束后重新建立。");
        this.authorize(a, existing.grantVersion);
        if (existing.takeover) {
          const check = this.ports.recipientCheck(a);
          const page = await this.ports.projectView().read(a);
          check();
          checkTurn?.();
          this.authorize(a, existing.grantVersion);
          const anchor = conversationHead(page.events);
          if (
            !anchor ||
            !validPage(a, this.ports.agentByKey(a.key), page) ||
            !this.affairs.includes(existing) ||
            this.ports.closed()
          )
            throw new Error("原话有变化，请重新核对。");
          this.saveAffair({
            ...existing,
            state: "waiting",
            origin: originOf(a),
            anchor,
            nextCheck: this.ports.now(),
            turnId: undefined,
            actionId: undefined,
            acceptedRequest: undefined,
            submittedAfter: undefined,
            replyFingerprint: undefined,
            observed: undefined,
            replyReceivedAt: undefined,
            awaitingInput: undefined,
            takeover: undefined,
            pausedFrom: undefined,
            latest: undefined,
            latestAt: undefined,
            problem: undefined,
          });
          return;
        }
      }
      const changed = changeAffair(existing, command, now);
      if (!changed.agent && command.op === "reschedule") checkAppointmentSlot(this.affairs, changed);
      if (changed === existing) return existing;
      return this.save(changed, true, owner);
    }
    const { text, kind, dueAt } = command;
    if (
      !["follow", "reminder", "todo"].includes(kind) ||
      typeof text !== "string" ||
      !text.trim() ||
      text.length > 4000
    )
      throw new Error("请写清要做的事。");
    if (dueAt !== undefined || kind === "reminder") future(dueAt, now);
    const item: Affair = { id: newId("f"), kind, state: "waiting", createdAt: now, text: text.trim(), dueAt };
    if (kind === "follow") {
      const a = command.agent && this.ports.agentByKey(command.agent);
      if (!a || !a.sessionKey || a.sessionKey !== command.session || a.isShell) throw new Error("请选择准确的原会话。");
      const grantVersion = this.ports.permissions.require(a, "follow");
      this.authorize(a, grantVersion);
      if (dueAt !== undefined || command.onCompletion) this.ports.permissions.require(a, "notify", grantVersion);
      const check = this.ports.recipientCheck(a);
      const page = await this.ports.ask(a.deviceId, "session.events", { agent: a.key, limit: 60 });
      check();
      checkTurn?.();
      this.authorize(a, grantVersion);
      const anchor = conversationHead(page.events);
      if (
        this.ports.closed() ||
        !anchor ||
        !validPage(a, this.ports.agentByKey(a.key), page) ||
        (command.anchor && anchor !== command.anchor)
      )
        throw new Error("会话已变化，请刷新原话。");
      const prev = this.affairs.find((x) => x.session === a.sessionKey && x.agent === a.key && active(x));
      if (prev) throw new Error("已在跟进，请到事务查看或改期。");
      const link = projectFor(this.ports.projects(), a);
      Object.assign(item, {
        grantVersion,
        session: a.sessionKey,
        agent: a.key,
        origin: originOf(a),
        target: link?.role || titleOf(a),
        project: link?.project || a.cwd || a.where,
        anchor,
        nextCheck: now,
        onlyIfPending: command.onlyIfPending === true || command.onlyIfNoReply === true,
        onlyIfNoReply: command.onlyIfNoReply === true,
        onCompletion: command.onCompletion === true || undefined,
        completionGoal: command.onCompletion === true ? completionGoal : undefined,
      });
    } else checkAppointmentSlot(this.affairs, item);
    return this.save(item);
  }
}
