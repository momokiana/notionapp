import { createHash } from "node:crypto";
import { isAbsolute, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isRuntimeId } from "@xiaoaixiaoai/protocol";
import { normalizeCwd } from "./codex-local-runtime.ts";
import { CodexRuntimeError } from "./codex-runtime.ts";
import { label } from "./runtime-input.ts";

export interface DesktopDiscovery {
  ownerHash: string;
  access: "status" | "read" | "control";
}

export interface DesktopThread {
  id: string;
  cwd: string;
  name: string;
  canSend: boolean;
  ownerHash?: string;
  statusOnly?: boolean;
}

type Indexed = Record<string, unknown>;
const invalid = () => new CodexRuntimeError("thread_state_unverified");
const ownerColumns = "creator_account_id,creator_user_id,agent_path";
const humanThreads = "archived=0 AND thread_source IN ('user','agent_created_thread') AND agent_path IS NULL";

/** The fingerprint binds discovery to one desktop account without publishing account IDs. */
export function desktopOwnerHash(account: unknown, user: unknown): string | undefined {
  if (typeof account !== "string" || !account.trim() || typeof user !== "string" || !user.trim()) return;
  return createHash("sha256").update(JSON.stringify([account, user])).digest("hex");
}

export function belongsToOwner(entry: Indexed, owner: string) {
  return entry.archived === 0 && entry.agent_path === null &&
    (entry.thread_source === "user" || entry.thread_source === "agent_created_thread") &&
    desktopOwnerHash(entry.creator_account_id, entry.creator_user_id) === owner;
}

// An untitled desktop row can store its entire first prompt in title.
export function desktopName(entry: Indexed) {
  return label(entry.name, "Codex · " + String(entry.id).slice(-8));
}

export function desktopIndex(home: string) {
  return new DatabaseSync(join(home, "state_5.sqlite"), { readOnly: true });
}

export function namedUniquely(db: DatabaseSync, id: string, name: string) {
  return !db.prepare("SELECT 1 FROM threads WHERE id<>? AND (name=? OR title=?) LIMIT 1").get(id, name, name);
}

/** The index supplies membership, not authority to write. Pins retain the
 * old ID + directory + exact name contract even across rename and restore. */
export class DesktopDirectory {
  private readonly pins = new Map<string, DesktopThread>();
  private current = new Map<string, DesktopThread>();
  private readonly home: string;
  private readonly discovery?: DesktopDiscovery;

  constructor(home: string, pins: DesktopThread[], discovery?: DesktopDiscovery) {
    if (!pins.length && !discovery) throw invalid();
    if (discovery && (!/^[a-f0-9]{64}$/.test(discovery.ownerHash) ||
      !["status", "read", "control"].includes(discovery.access))) throw invalid();
    this.home = home;
    this.discovery = discovery && { ...discovery };
    for (const { id, cwd, name, canSend } of pins) {
      if (!isRuntimeId(id) || this.pins.has(id) || !isAbsolute(cwd) || !name.trim() ||
          name.length > 120 || name !== name.trim() || /[\p{Cc}\p{Cf}]/u.test(name)) throw invalid();
      this.pins.set(id, { id, cwd, name, canSend: canSend === true });
    }
    if (!discovery) this.current = this.pins;
  }

  get(id: string) { return this.current.get(id); }

  refresh() {
    const policy = this.discovery;
    if (!policy) return this.current;
    const next = new Map<string, DesktopThread>();
    const db = desktopIndex(this.home);
    try {
      const rows = db.prepare("SELECT id,cwd,name,archived,thread_source," + ownerColumns +
        " FROM threads WHERE " + humanThreads + " ORDER BY updated_at DESC,id").all();
      for (const row of rows) {
        const { id, cwd } = row;
        if (!isRuntimeId(id) || typeof cwd !== "string" || !isAbsolute(cwd) ||
            !belongsToOwner(row, policy.ownerHash)) continue;
        const name = desktopName(row);
        const pin = this.pins.get(id);
        const sameProject = pin && normalizeCwd(pin.cwd) === normalizeCwd(cwd);
        const pinned = sameProject && pin.name === row.name;
        const writeAllowed = pin ? pinned && pin.canSend : policy.access === "control";
        const canSend = !!(writeAllowed && name === row.name && namedUniquely(db, id, name));
        next.set(id, { id, cwd: sameProject ? pin.cwd : cwd, name, ownerHash: policy.ownerHash, canSend,
          statusOnly: !pinned && policy.access === "status" });
      }
      this.current = next;
      return next;
    } finally { db.close(); }
  }
}
