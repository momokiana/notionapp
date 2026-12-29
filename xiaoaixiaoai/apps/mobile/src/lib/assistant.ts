import { exchange } from "./response";
/**
 * The assistant thread as the phone sees it: loaded over REST, kept fresh by
 * `assistant_*` frames on the main socket (see relay.ts). In demo mode a small
 * local stand-in answers instead.
 */
import { create } from "zustand";
import {
  effectiveAgentStatus,
  type ImageSource,
  type Agent,
  type AssistantItem,
  type AssistantReplyDraft,
  type Affair, type AffairCommand,
  type AssistantMemoryItem,
  type AssistantPersonaConfig,
  type AssistantReplyMode,
  type AssistantSpeakRequest,
  type AssistantState,
  type AssistantWork,
  type AssistantWorkCommand,
  type AssistantReplyCorrection,
  type MemoryCategory,
  type PersonaPresetSummary,
  type Reminder,
  type ServerFrame,
  type Supervision,
} from "@xiaoaixiaoai/protocol";
import {
  byPublication, canDiscardDraft, correctionTarget, discardReceipt, finalDraftCancellation, hasDraftRecipient,
  pendingActionIsCurrent, reconcileAssistantRead,
} from "./assistant-sync";
import { currentWorkCommand } from "./assistant-work.ts";
import { currentSuggestions, grantPresent } from "./draft-suggestion.ts";
import { useSettings } from "./store";
import { loadToken } from "./auth";
import { isMockServer, mockAssistant } from "./mock";

export const DEFAULT_ASSISTANT_NAME = "爱弥斯";

interface AssistantStore {
  works: AssistantWork[];
  visibleSends?: AssistantState["visibleSends"];
  draftSuggestions?: AssistantState["draftSuggestions"];
  discardableDrafts?: AssistantState["discardableDrafts"];
  activeQuestion?: string;
  affairs: Affair[];
  projects: NonNullable<AssistantState["projects"]>;
  projectDirectory: NonNullable<AssistantState["projectDirectory"]>;
  grants?: AssistantState["grants"];
  briefing?: AssistantState["briefing"];
  timeZone?: string;
  reading: Record<string, string>;
  quietUntil: number;
  welcome?: AssistantState["welcome"];
  name: string;
  items: AssistantItem[];
  busy: boolean;
  busyLabel: string | null;
  ready: boolean;
  voice: boolean;
  /** Whether the relay exposes normal-chat dual-track voice + push-to-talk (local provider). */
  chatVoice: boolean;
  model: string | null;
  reminders: Reminder[];
  supervisions: Supervision[];
  supervisionHistory: Supervision[];
  /** "voice": normal chat uses voice + text dual-track; "text": silent text bubbles only. */
  replyMode: AssistantReplyMode;
  loaded: boolean;
  error: string | null;
  /** Things the assistant brought up on its own while its screen was not in view. */
  unread: number;
  profile: AssistantPersonaConfig | null;
  presets: PersonaPresetSummary[];
  memories: AssistantMemoryItem[];
  memoriesTotal: number;
  memoryVersion?: string;
}

export const useAssistant = create<AssistantStore>()(() => ({
  works: [],
  affairs: [], reading: {}, quietUntil: 0, projects: [], projectDirectory: [], briefing: undefined, timeZone: undefined,
  name: DEFAULT_ASSISTANT_NAME,
  items: [],
  busy: false,
  busyLabel: null,
  ready: false,
  voice: false,
  chatVoice: false,
  model: null,
  reminders: [],
  supervisions: [], supervisionHistory: [],
  replyMode: "text",
  loaded: false,
  error: null,
  unread: 0,
  profile: null,
  presets: [],
  memories: [],
  memoriesTotal: 0,
}));

let watching = false;
let tracksProjects = false;
let expiryTimer: ReturnType<typeof setTimeout> | undefined;
// A socket notification can precede (or outlive) this phone's permission.
// Retain only the identifiers until a current, authenticated read confirms them.
const pendingNotices = new Set<string>();

/** The activity feed is in view (or not): what arrives while it is counts as read. */
export function setActivityWatching(on: boolean): void {
  watching = on;
  if (on) pendingNotices.clear();
  if (on && useAssistant.getState().unread) useAssistant.setState({ unread: 0 });
}

mockAssistant.bind({
  upsert: (item) => { if (isMockServer(useSettings.getState().server)) upsertItem(item); },
  busy: (busy, label) => { if (isMockServer(useSettings.getState().server)) useAssistant.setState({ busy, busyLabel: label ?? null }); },
  reset: (s) => { if (isMockServer(useSettings.getState().server)) applyAssistantState(s); },
});

/** Time order, stable: an answer streamed around a tool's card ends up after the card. */
function byTime(items: AssistantItem[]): AssistantItem[] {
  return items.slice().sort(byPublication);
}

export function applyAssistantState(s: AssistantState, requestedAt = Date.now()): void {
  clearTimeout(expiryTimer);
  if (s.refreshAfter !== undefined) {
    // Use the relay's relative deadline. A skewed device clock must not
    // extend it and network time counts against the remaining lifetime.
    const remaining = s.refreshAfter - (Date.now() - requestedAt);
    if (remaining <= 0) {
      resetWorkView();
      void loadAssistant();
      return;
    }
    expiryTimer = setTimeout(() => {
      resetWorkView();
      void loadAssistant();
    }, Math.min(2_000_000_000, remaining));
  }
  tracksProjects = s.projectDirectory !== undefined;
  const arrived = s.items.filter(i => i.role === "notice" && pendingNotices.has(i.id)).length;
  pendingNotices.clear();
  useAssistant.setState({
    unread: useAssistant.getState().unread + arrived,
    works: s.works ?? [],
    visibleSends: s.visibleSends,
    draftSuggestions: currentSuggestions(s, useSettings.getState().deviceId),
    discardableDrafts: s.discardableDrafts?.filter(id =>
      s.items.some(i => i.action?.id === id && i.action.state === "expired")),
    activeQuestion: s.busy ? s.activeQuestion : undefined,
    // Older relays list a streamed answer where its first draft was, ahead of the card it reports on.
    affairs: s.affairs ?? [], reading: s.reading ?? {}, quietUntil: s.quietUntil ?? 0,
    welcome: s.welcome,
    projects: s.projects ?? [], projectDirectory: s.projectDirectory ?? [], briefing: s.briefing, timeZone: s.timeZone,
    items: byTime(s.items),
    name: s.settings?.name?.trim() || DEFAULT_ASSISTANT_NAME,
    busy: s.busy,
    busyLabel: s.busy ? useAssistant.getState().busyLabel : null,
    ready: s.ready,
    voice: s.voice,
    chatVoice: s.settings?.replyMode !== undefined,
    model: s.model ?? null,
    reminders: s.reminders,
    supervisions: s.supervisions ?? [], supervisionHistory: s.supervisionHistory ?? [],
    grants: s.grants,
    replyMode: s.settings?.replyMode ?? "text",
    loaded: true,
    error: null,
  });
}

/** Never draw a previous connection's work while the new handshake waits
 * for the authenticated view. Keep shared conversation history intact. */
export function resetWorkView() {
  readSequence++;
  clearTimeout(expiryTimer);
  pendingNotices.clear();
  useAssistant.setState(s => ({
    items: s.items.filter(i => i.role !== "notice" && !i.imageSources?.length && !i.images?.some(image => image.source)), unread: 0,
    grants: undefined, projects: [], projectDirectory: [], briefing: undefined,
    works: [], supervisions: [], supervisionHistory: [], visibleSends: undefined,
    draftSuggestions: undefined, discardableDrafts: undefined, activeQuestion: undefined,
  }));
}

function invalidateDrafts(ids: Set<string>) {
  const { discardableDrafts, visibleSends, draftSuggestions } = useAssistant.getState();
  if (discardableDrafts?.some(id => ids.has(id)) || visibleSends?.some(id => ids.has(id)) ||
      draftSuggestions?.some(row => ids.has(row.actionId))) {
    useAssistant.setState({
      discardableDrafts: discardableDrafts?.filter(id => !ids.has(id)),
      visibleSends: visibleSends?.filter(id => !ids.has(id)),
      draftSuggestions: draftSuggestions?.filter(row => !ids.has(row.actionId)),
    });
  }
}

/** Only changes to directory content need a new project projection.
 * A reordering or timestamp tick on an unchanged session is not a change. */
function directoryChanged(previous: readonly Agent[] | undefined, next: readonly Agent[]) {
  const before = new Map(previous?.map(a => [a.key, a]));
  if (before.size !== next.length) return true;
  return next.some(a => {
    const old = before.get(a.key);
    return !old || old.sessionKey !== a.sessionKey || old.deviceId !== a.deviceId ||
      old.harness !== a.harness || old.isShell !== a.isShell || old.title !== a.title ||
      old.cwd !== a.cwd || old.where !== a.where || effectiveAgentStatus(old) !== effectiveAgentStatus(a);
  });
}

/** Re-read private cards and project membership on changes to the
 * original host. An observed session is not proof of a viewer's access. */
export function refreshDraftRecipients(device: string, previous: readonly Agent[] | undefined, next: readonly Agent[]) {
  const affected = new Set<string>();
  const { items, visibleSends, draftSuggestions, grants } = useAssistant.getState();
  for (const row of draftSuggestions ?? []) {
    if (row.source?.grantVersions.some(({ agent, version }) => {
      const grant = grants?.find(g => g.target.agent === agent && g.version === version);
      return grant?.target.device === device && grantPresent(grant, previous) !== grantPresent(grant, next);
    })) affected.add(row.actionId);
  }
  for (const item of items) {
    const a = item.action;
    if (a?.kind === "send" && !a.supervisionId && (visibleSends || a.state === "expired") && a.device === device &&
        hasDraftRecipient(item, previous) !== hasDraftRecipient(item, next)) affected.add(a.id);
  }
  const { supervisions, supervisionHistory } = useAssistant.getState();
  const changedWatch = grants?.some(grant => grant.target.device === device &&
    [...supervisions, ...supervisionHistory].some(w => w.grantVersion === grant.version && grant.target.agent === w.agent) &&
    grantPresent(grant, previous) !== grantPresent(grant, next));
  const reconnected = grants?.some(g => g.target.device === device && g.capabilities.includes("follow") &&
    !grantPresent(g, previous) && grantPresent(g, next));
  const changedDirectory = tracksProjects && directoryChanged(previous, next);
  if (!affected.size && !changedWatch && !reconnected && !changedDirectory) return;
  const lost = new Set(grants?.filter(g => g.target.device === device &&
    grantPresent(g, previous) && !grantPresent(g, next)).map(g => g.target.agent));
  if (lost.size) useAssistant.setState(s => ({
    items: s.items.filter(i => !i.notice || i.notice.handover ||
      (!lost.has(i.notice.agent ?? "") && !i.notice.grantVersions?.some(g => lost.has(g.agent)))),
    projectDirectory: s.projectDirectory.filter(p => !lost.has(p.agent)),
  }));
  invalidateDrafts(affected);
  return loadAssistant();
}

export function upsertItem(item: AssistantItem): void {
  const before = useAssistant.getState();
  const previous = before.items.find(i => i.id === item.id);
  if (previous?.dialogue?.excluded || (previous && finalDraftCancellation(previous))) return;
  if (item.dialogue?.excluded) withdrawSuggestion(item.dialogue.version);
  // A shared frame or a single-card POST cannot establish device ownership.
  // Drop just this card until the latest authenticated snapshot returns.
  const recheck = before.visibleSends && item.action?.kind === "send" && !item.action.supervisionId;
  if (recheck) {
    const affected = new Set([item.action!.id]);
    if (previous?.action) affected.add(previous.action.id);
    invalidateDrafts(affected);
  }
  useAssistant.setState((s) => {
    const i = s.items.findIndex((x) => x.id === item.id);
    if (i >= 0) {
      const items = s.items.slice();
      const moved = byPublication(items[i]!, item) !== 0;
      items[i] = item;
      // Each draft of a streamed answer is newer: it moves past the cards put up while it was being written.
      return {
        items: moved ? byTime(items) : items,
        ...(finalDraftCancellation(item) && { discardableDrafts: s.discardableDrafts?.filter(id => id !== item.action!.id) }),
      };
    }
    // Keep time order: voice lines and notices can arrive slightly out of order.
    const items = [...s.items, item].sort(byPublication);
    return { items: items.slice(-200), unread: item.role === "notice" && !watching ? s.unread + 1 : s.unread };
  });
  if (recheck) void loadAssistant();
}

/** Main-socket frames for the assistant; true when handled. */
export function onAssistantFrame(f: ServerFrame): boolean {
  switch (f.type) {
    case "assistant_item": {
      // An image-dependent answer needs the current authenticated view too.
      if (f.item.imageSources?.length || f.item.images?.some(image => image.source)) {
        void loadAssistant();
        return true;
      }
      if (f.item.role === "notice") {
        if (!watching && !useAssistant.getState().items.some(i => i.id === f.item.id))
          pendingNotices.add(f.item.id);
        void loadAssistant();
        return true;
      }
      if (f.item.role === "user" && useAssistant.getState().busy &&
          !useAssistant.getState().items.some(item => item.id === f.item.id)) {
        // A new question can supersede the previous one. Its owner cannot
        // be inferred from the shared socket or a locally echoed message.
        useAssistant.setState({ activeQuestion: undefined });
        void loadAssistant();
      }
      const a = f.item.action;
      if (a?.kind === "send") {
        const current = useAssistant.getState().items.find(i => i.id === f.item.id);
        // A late socket frame can cross a newer REST snapshot. Check
        // transitions out of history against this phone's own projection.
        if (current && finalDraftCancellation(current)) return true;
        if (current?.action?.state === "expired" || a.state === "expired") {
          if (current && discardReceipt(current, f.item)) upsertItem(f.item);
          else {
            if (current?.action?.state === "expired") invalidateDrafts(new Set([current.action.id]));
            if (a.state === "expired" && current?.action?.id === a.id && current.action.state === "pending") {
              upsertItem(f.item);
              if (useAssistant.getState().visibleSends && !a.supervisionId) return true;
            }
            void loadAssistant();
          }
          return true;
        }
      }
      upsertItem(f.item);
      return true;
    }
    case "assistant_busy": {
      const changed = f.busy !== useAssistant.getState().busy;
      useAssistant.setState({ busy: f.busy, busyLabel: f.label ?? null, ...(!f.busy && { activeQuestion: undefined }) });
      // Fetch the authenticated question on entry and the final work
      // projection on exit. Intermediate tool labels are socket-only.
      if (changed) void loadAssistant();
      return true;
    }
    case "assistant_reset":
      // A reset can mean permission loss. Do not leave previous work
      // details or an interrupt target visible while fetching fresh state.
      resetWorkView();
      void loadAssistant();
      return true;
    case "assistant_profile":
      useAssistant.setState({
        draftSuggestions: undefined,
        profile: f.profile,
        name: f.profile.name?.trim() || DEFAULT_ASSISTANT_NAME,
        welcome: undefined,
      });
      void loadAssistant();
      return true;
    case "assistant_memories":
      refreshWelcome();
      // Do not prefetch the private memory bank for a greeting.
      if (memoryEditorOpen) void loadMemories().catch(() => {});
      return true;
    default:
      return false;
  }
}

async function api<T>(path: string, init: { method?: string; body?: unknown; timeoutMs?: number } = {}): Promise<T> {
  const server = useSettings.getState().server;
  if (!server) throw new Error("还没连上服务器");
  const scope = pairing;
  const token = await loadToken(server, useSettings.getState().deviceId);
  if (scope !== pairing) throw new Error("配对已切换，请重新打开。");
  const { res, body } = await exchange<{ error?: { message?: string } } & T>(
    server,
    path,
    {
      method: init.method ?? (init.body !== undefined ? "POST" : "GET"),
      headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) },
      body: init.body !== undefined ? JSON.stringify(init.body) : undefined,
    },
    init.timeoutMs ?? 15_000,
  );
  if (scope !== pairing) throw new Error("配对已切换，请重新打开。");
  if (!res.ok)
    throw new Error(
      body.error?.message ?? (res.status === 404 ? "服务器还没有助理功能，需要先更新服务器" : `出错了（${res.status}）`),
    );
  return body;
}

let readSequence = 0;
let pairing = 0;
let memoryRequest = 0;
let lastMemFilter: { category?: MemoryCategory; q?: string } = {};
let memoryEditorOpen = false;
export function setMemoryEditorOpen(open: boolean) {
  memoryEditorOpen = open;
  if (!open) {
    memoryRequest++;
    lastMemFilter = {};
    useAssistant.setState({ memories: [], memoriesTotal: 0, memoryVersion: undefined });
  }
}

function refreshWelcome() {
  useAssistant.setState({ welcome: undefined });
  void loadAssistant();
}

// A new phone token on the same server is a different pairing, too.
useSettings.subscribe((next, prev) => {
  if (next.deviceId === prev.deviceId && next.server === prev.server) return;
  pairing++;
  readSequence++;
  clearTimeout(expiryTimer);
  tracksProjects = false;
  pendingNotices.clear();
  memoryRequest++;
  memoryEditorOpen = false;
  lastMemFilter = {};
  useAssistant.setState(useAssistant.getInitialState(), true);
});

export async function loadAssistant(): Promise<void> {
  const seq = ++readSequence;
  const server = useSettings.getState().server;
  if (!server) return;
  if (isMockServer(server)) {
    applyAssistantState(mockAssistant.state());
    return;
  }
  try {
    const before = useAssistant.getState();
    const requestedAt = Date.now();
    const state = await api<AssistantState>("/v1/assistant");
    if (seq === readSequence) applyAssistantState(reconcileAssistantRead(before, useAssistant.getState(), state), requestedAt);
  } catch (e) {
    if (seq !== readSequence || server !== useSettings.getState().server) return;
    resetWorkView();
    useAssistant.setState({ loaded: true, error: (e as Error).message });
  }
}

/** One attempt per tap. A lost response or a superseding socket reset can
 * only trigger a read, never replay a control against a later revision. */
async function submitControl(path: "work" | "interrupt" | "exclude-reply",
  body: AssistantWorkCommand | AssistantReplyCorrection | { id: string }) {
  const seq = ++readSequence;
  const scope = pairing;
  const before = useAssistant.getState();
  try {
    const requestedAt = Date.now();
    const result = await api<AssistantState>(`/v1/assistant/${path}`, { body });
    if (seq === readSequence) applyAssistantState(reconcileAssistantRead(before, useAssistant.getState(), result), requestedAt);
    else if (scope === pairing) await loadAssistant();
  } catch (e) {
    if (scope === pairing) void loadAssistant();
    throw e;
  }
}

export async function controlWork({ id, version, op }: AssistantWorkCommand) {
  const command = { id, version, op };
  if (!currentWorkCommand(useAssistant.getState().works, command))
    throw new Error("这件委托已变化，请核对最新内容。");
  if (isMockServer(useSettings.getState().server)) return applyAssistantState(mockAssistant.work(command));
  await submitControl("work", command);
}

export async function interruptQuestion(id: string) {
  const current = useAssistant.getState();
  if (!id || !current.busy || current.activeQuestion !== id) throw new Error("这一轮已变化，请查看最新消息。");
  if (isMockServer(useSettings.getState().server)) return applyAssistantState(mockAssistant.interrupt());
  await submitControl("interrupt", { id });
}

function withdrawSuggestion(version: string) {
  useAssistant.setState(s => ({ draftSuggestions: s.draftSuggestions?.filter(r => r.source?.version !== version) }));
}

export async function excludeReply({ id, version }: AssistantReplyCorrection) {
  const command = { id, version };
  correctionTarget(useAssistant.getState().items, command);
  if (isMockServer(useSettings.getState().server)) return applyAssistantState(mockAssistant.excludeReply(command));
  withdrawSuggestion(version);
  await submitControl("exclude-reply", command);
}

export async function sendToAssistant(text: string, imageRef?: ImageSource): Promise<void> {
  const server = useSettings.getState().server;
  if (isMockServer(server)) {
    mockAssistant.say(text, "text", imageRef);
    return;
  }
  const r = await api<{ item: AssistantItem }>("/v1/assistant/messages", { body: { text, imageRef } });
  if (imageRef) { void loadAssistant(); return; }
  admitItem(r.item);
}

// A fast model can already have opened a clarification or edited a card
// on the socket before the submission's initial HTTP echo arrives.
function admitItem(item: AssistantItem) {
  if (!useAssistant.getState().items.some(i => i.id === item.id)) upsertItem(item);
}

export async function prepareAssistantReply(input: AssistantReplyDraft): Promise<void> {
  const server = useSettings.getState().server;
  if (isMockServer(server)) {
    mockAssistant.prepareReply();
    return;
  }
  const { item } = await api<{ item: AssistantItem }>("/v1/assistant/reply-drafts", { body: input, timeoutMs: 45_000 });
  if (useSettings.getState().server === server) admitItem(item);
}

export async function manage(command: AffairCommand) {
  const server = useSettings.getState().server;
  if (isMockServer(server)) {
    applyAssistantState(mockAssistant.manage(command));
    return;
  }
  const seq = ++readSequence;
  const before = useAssistant.getState();
  const requestedAt = Date.now();
  const data = await api<AssistantState>("/v1/assistant/affairs", {body:command});
  if (seq === readSequence) applyAssistantState(reconcileAssistantRead(before,useAssistant.getState(),data), requestedAt);
  else if (useAssistant.getState().affairs === before.affairs) void loadAssistant();
}

export async function compose(agent: string, session: string, replyId: string, instruction: string) {
  if (isMockServer(useSettings.getState().server)) return mockAssistant.compose();
  const { item } = await api<{ item: AssistantItem }>("/v1/assistant/compose", { body: { agent, session, replyId, instruction }, timeoutMs: 45000 });
  admitItem(item);
}

export async function editDraft(id: string, text: string) {
  if (isMockServer(useSettings.getState().server)) return mockAssistant.edit();
  const current = useAssistant.getState().items.find(i => i.action?.id === id);
  if (!current || current.action?.state !== "pending") throw new Error("这份草稿已变化，请核对最新内容。");
  const { item } = await api<{ item: AssistantItem }>(`/v1/assistant/actions/${encodeURIComponent(id)}`, { method: "PATCH", body: { text } });
  if (pendingActionIsCurrent(useAssistant.getState().items, id, item.id)) upsertItem(item);
}

function requestDecision(id: string, decision: "confirm" | "cancel") {
  return api<{ item: AssistantItem }>(`/v1/assistant/actions/${encodeURIComponent(id)}`, { body: { decision } });
}

// The same card may be mounted in both the conversation and work history.
const discarding = new Set<string>();

/** Archive controls have no route to editing or confirming. A stale tap,
 * an old relay returning the unchanged item or a failed write may only
 * trigger a read. Never turn an HTTP success into a local cancellation. */
export async function discardExpiredDraft(item: AssistantItem) {
  if (isMockServer(useSettings.getState().server) || !canDiscardDraft(useAssistant.getState(), item))
    throw new Error("这份草稿或原会话已变化，请核对最新记录。");
  const id = item.action!.id;
  const scope = pairing;
  const key = scope + "/" + id;
  if (discarding.has(key)) throw new Error("正在核对这份草稿，请稍候。");
  discarding.add(key);
  try {
    const { item: result } = await requestDecision(id, "cancel");
    const state = useAssistant.getState();
    const current = state.items.find(i => i.id === item.id);
    if (!discardReceipt(item, result) || current?.action?.id !== id ||
        !(discardReceipt(item, current) || canDiscardDraft(state, current)))
      throw new Error("未能核实草稿已取消，请查看最新记录。");
    upsertItem(result);
  } catch (e) {
    if (scope === pairing) void loadAssistant();
    throw e;
  } finally {
    discarding.delete(key);
  }
}

export async function decideAction(id: string, decision: "confirm" | "cancel"): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    mockAssistant.decide();
    return;
  }
  const items = useAssistant.getState().items;
  const current = items.find(i => i.action?.id === id);
  if (!current || !pendingActionIsCurrent(items, id, current.id, { cancel: decision === "cancel" }))
    throw new Error("这份操作已变化，请核对最新内容。");
  const r = await requestDecision(id, decision);
  if (pendingActionIsCurrent(useAssistant.getState().items, id, r.item.id, { allowRunning: true, cancel: decision === "cancel" }))
    upsertItem(r.item);
}

export async function clearAssistant(): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    mockAssistant.clear();
    return;
  }
  await api("/v1/assistant/thread", { method: "DELETE" });
  readSequence++;
  useAssistant.setState({ items: [], works: [], supervisions: [], supervisionHistory: [], visibleSends: undefined, draftSuggestions: undefined, discardableDrafts: undefined, activeQuestion: undefined });
  refreshWelcome();
}

export async function cancelReminder(id: string): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    mockAssistant.cancelReminder(id);
    return;
  }
  await api(`/v1/assistant/reminders/${encodeURIComponent(id)}`, { method: "DELETE" });
  useAssistant.setState((s) => ({ reminders: s.reminders.filter((r) => r.id !== id) }));
}

export async function stopSupervision(id: string): Promise<void> {
  if (isMockServer(useSettings.getState().server)) {
    mockAssistant.stopSupervision();
    return;
  }
  await api(`/v1/assistant/supervisions/${encodeURIComponent(id)}`, { method: "DELETE" });
  await loadAssistant();
}


export async function setAssistantReplyMode(replyMode: AssistantReplyMode): Promise<void> {
  const scope = pairing;
  const before = useAssistant.getState().replyMode;
  useAssistant.setState({ replyMode });
  try {
    if (isMockServer(useSettings.getState().server)) {
      mockAssistant.setReplyMode(replyMode);
      return;
    }
    const r = await api<{ replyMode?: AssistantReplyMode }>("/v1/assistant/settings", { body: { replyMode } });
    useAssistant.setState({ replyMode: r.replyMode ?? replyMode });
  } catch (e) {
    if (scope === pairing) useAssistant.setState({ replyMode: before });
    throw e;
  }
}

export async function warmupAssistantVoice(): Promise<void> {
  if (isMockServer(useSettings.getState().server)) return;
  await api("/v1/assistant/voice/warmup", { body: {}, timeoutMs: 10_000 }).catch(() => {});
}

export async function sendVoiceToAssistant(audioBase64: string, sampleRate: number): Promise<string> {
  if (isMockServer(useSettings.getState().server)) {
    throw new Error("演示模式没有语音转写服务。");
  }
  const r = await api<{ text: string; item: AssistantItem | null }>("/v1/assistant/voice", {
    body: { audioBase64, sampleRate },
    timeoutMs: 90_000,
  });
  if (r.item) admitItem(r.item);
  return r.text;
}

export async function requestAssistantSpeak(itemId: string, text?: string, adviceVersion?: string): Promise<string | null> {
  const body: AssistantSpeakRequest = { itemId, text, adviceVersion };
  if (isMockServer(useSettings.getState().server)) return mockAssistant.playback(body);
  const r = await api<{ ok: boolean; utteranceId: string }>("/v1/assistant/speak", {
    body,
    timeoutMs: 20_000,
  });
  return r.utteranceId ?? null;
}

export async function stopAssistantSpeakRemote(): Promise<void> {
  if (isMockServer(useSettings.getState().server)) return;
  await api("/v1/assistant/speak/stop", { body: {}, timeoutMs: 10_000 }).catch(() => {});
}


export async function loadAssistantProfile(): Promise<{ profile: AssistantPersonaConfig; presets: PersonaPresetSummary[] }> {
  if (isMockServer(useSettings.getState().server)) {
    const r = mockAssistant.profile();
    useAssistant.setState({ profile: r.profile, presets: r.presets, name: r.profile.name || DEFAULT_ASSISTANT_NAME });
    return r;
  }
  const r = await api<{ profile: AssistantPersonaConfig; presets: PersonaPresetSummary[] }>("/v1/assistant/profile");
  useAssistant.setState({ profile: r.profile, presets: r.presets, name: r.profile.name?.trim() || DEFAULT_ASSISTANT_NAME });
  return r;
}

export async function saveAssistantProfile(
  patch: Partial<Pick<AssistantPersonaConfig, "name" | "userCall" | "presetId" | "personaText" | "autoMemory">>,
): Promise<AssistantPersonaConfig> {
  if (isMockServer(useSettings.getState().server)) {
    const r = mockAssistant.setProfile(patch);
    useAssistant.setState({ profile: r.profile, presets: r.presets, name: r.profile.name || DEFAULT_ASSISTANT_NAME });
    return r.profile;
  }
  const r = await api<{ profile: AssistantPersonaConfig; presets: PersonaPresetSummary[] }>("/v1/assistant/profile", { body: patch });
  useAssistant.setState({ profile: r.profile, presets: r.presets, name: r.profile.name?.trim() || DEFAULT_ASSISTANT_NAME });
  refreshWelcome();
  return r.profile;
}

export async function loadMemories(opts?: { category?: MemoryCategory; q?: string }): Promise<{ memories: AssistantMemoryItem[]; total: number }> {
  const seq=++memoryRequest;
  const {server,deviceId}=useSettings.getState();
  const filter = opts ?? lastMemFilter;
  if (opts) lastMemFilter = opts;
  if (isMockServer(useSettings.getState().server)) {
    const r = mockAssistant.memories(filter);
    useAssistant.setState({ memories: r.memories, memoriesTotal: r.total, memoryVersion: r.version });
    return r;
  }
  const qs = new URLSearchParams();
  qs.set("limit","500");
  if (filter.category) qs.set("category", filter.category);
  if (filter.q?.trim()) qs.set("q", filter.q.trim());
  const suffix = qs.toString() ? `?${qs.toString()}` : "";
  const r = await api<{ memories: AssistantMemoryItem[]; total: number; version?: string }>(`/v1/assistant/memories${suffix}`);
  if(seq===memoryRequest && server===useSettings.getState().server && deviceId===useSettings.getState().deviceId)
    useAssistant.setState({ memories: r.memories, memoriesTotal: r.total, memoryVersion: r.version });
  return r;
}

export async function createMemory(input: {
  category: MemoryCategory;
  content: string;
  slotKey?: string;
  importance?: 1 | 2 | 3;
  pinned?: boolean;
  ttlDays?: number;
}): Promise<{ item: AssistantMemoryItem; replaced: boolean }> {
  const res = isMockServer(useSettings.getState().server)
    ? mockAssistant.remember(input)
    : await api<{ item: AssistantMemoryItem; replaced: boolean }>("/v1/assistant/memories", { body: {...input,preventConflict:true} });
  refreshWelcome();
  if (memoryEditorOpen) await loadMemories();
  return res;
}

export async function updateMemory(
  id: string,
  patch: Partial<{ category: MemoryCategory; content: string; slotKey?: string; importance: 1 | 2 | 3; pinned: boolean;expiresAt:number|null;previous:number }>,
): Promise<AssistantMemoryItem> {
  const item = isMockServer(useSettings.getState().server)
    ? mockAssistant.updateMemory(id, patch)
    : (await api<{ item: AssistantMemoryItem }>(`/v1/assistant/memories/${encodeURIComponent(id)}`, { method: "PATCH", body: patch })).item;
  refreshWelcome();
  if (memoryEditorOpen) await loadMemories();
  return item;
}

export async function deleteMemory(id: string, previous: number): Promise<void> {
  if (isMockServer(useSettings.getState().server)) mockAssistant.deleteMemory(id, previous);
  else await api(`/v1/assistant/memories/${encodeURIComponent(id)}?previous=${previous}`, { method: "DELETE" });
  refreshWelcome();
  if (memoryEditorOpen) await loadMemories();
}

export async function clearAllMemories(previous: string): Promise<number> {
  const removed = isMockServer(useSettings.getState().server)
    ? mockAssistant.clearMemories(previous)
    : (await api<{ ok: boolean; removed: number }>(`/v1/assistant/memories?previous=${encodeURIComponent(previous)}`, { method: "DELETE" })).removed;
  refreshWelcome();
  if (memoryEditorOpen) await loadMemories();
  return removed;
}

export async function exportMemoriesMarkdown(): Promise<string> {
  if (isMockServer(useSettings.getState().server)) return mockAssistant.exportMemoriesMarkdown();
  const r = await api<{ markdown: string }>("/v1/assistant/memories/export");
  return r.markdown;
}
