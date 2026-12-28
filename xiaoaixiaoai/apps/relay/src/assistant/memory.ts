import { randomUUID } from "node:crypto";
import {
  MEMORY_CATEGORIES,
  type AssistantMemoryItem,
  type AssistantPersonaConfig,
  type MemoryCategory,
} from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";
import { timeZone } from "./timezone.ts";
import { welcomeCue } from "./welcome.ts";

const VALID_CATEGORIES = new Set<MemoryCategory>(MEMORY_CATEGORIES.map((c) => c.id));
const MAX_MEMORIES = 500;
const CONTROL = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f\p{Cf}]/gu;

function cleanContent(raw: unknown, max = 400): string {
  if (typeof raw !== "string") return "";
  const cleaned = raw.replace(/\r\n?/g, "\n").replace(CONTROL, " ").replace(/\s+/g, " ").trim();
  const chars = Array.from(cleaned);
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : cleaned;
}

export function isCredential(value: string): boolean {
  return /密码|验证码|密钥|访问令牌|私钥|口令|助记词|(?:^|\W)(?:password|passcode|api[_ -]?key|access[_ -]?token|private[_ -]?key|authorization\s*:|bearer\s+\S+|sk-[\w-]{12,}|gh[pors]_\w{20,})(?:\W|$)/i.test(value.normalize("NFKC").replace(/\p{Cf}/gu, ""));
}

export function isSensitive(value: string): boolean {
  return /过敏|病历|诊断|住址|住在|家庭地址|证件|身份证|收入|银行卡|手机号|电话号|患有|用药|抑郁|性取向|病史|薪资|工资|存款|负债|(?:\d[\s-]*){10}|[\w.+-]+@[\w.-]+\.\w+/i.test(value);
}

function checkedContent(raw: unknown) {
  if (typeof raw !== "string" || !raw.trim()) throw new Error("记忆内容不能为空");
  if (isCredential(raw)) throw new Error("请勿在长期记忆里保存凭据。");
  const value = cleanContent(raw, 401);
  if (!value) throw new Error("记忆内容不能为空");
  if (Array.from(value).length > 400) throw new Error("每条记忆最多四百字，请缩短后再记。");
  return value;
}

function expiration(value: unknown, now: number) {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= now || value > 8.64e15)
    throw new Error("到期时间需要晚于现在。");
  return value;
}

const stamp = (ms: number) => new Date(ms).toLocaleDateString("sv-SE", { timeZone: timeZone() });
export function memoryProvenance(m: AssistantMemoryItem) {
  const source = m.source === "assistant" ? "来自对话" : m.source === "user" ? "本人填写" : "预设";
  return `${source} · ${stamp(m.updatedAt)}${m.expiresAt ? " · " + stamp(m.expiresAt) + " 到期" : ""}`;
}

function normalizeSlot(raw: unknown): string | undefined {
  if (typeof raw !== "string") return undefined;
  const s = raw.trim().toLowerCase().replace(/[^a-z0-9_.:-]+/g, "_").replace(/^_+|_+$/g, "").slice(0, 64);
  return s || undefined;
}

const CONFLICT = "已有不同的记录，请在长期记忆里核对后更正。";

export function normalizeCategory(raw: unknown, fallback: MemoryCategory = "note"): MemoryCategory {
  if (typeof raw === "string" && VALID_CATEGORIES.has(raw as MemoryCategory)) return raw as MemoryCategory;
  return fallback;
}

function categoryLabel(category: MemoryCategory): string {
  return MEMORY_CATEGORIES.find((c) => c.id === category)?.label ?? category;
}

/** Extracts normalized CJK 2-grams + single Han chars and ASCII words/digits for bilingual recall. */
function searchTokens(text: string): Set<string> {
  const out = new Set<string>();
  const lower = text.toLowerCase();
  for (const m of lower.matchAll(/[a-z0-9_.-]{2,32}/g)) out.add(m[0]);
  const hanRuns = lower.match(/\p{Script=Han}+/gu) ?? [];
  for (const run of hanRuns) {
    const chars = Array.from(run);
    for (let i = 0; i < chars.length; i++) {
      if (chars.length <= 2) out.add(chars[i]!);
      if (i + 1 < chars.length) out.add(`${chars[i]!}${chars[i + 1]!}`);
    }
  }
  return out;
}

export interface RememberInput {
  preventConflict?: boolean;
  category?: unknown;
  slotKey?: unknown;
  content: unknown;
  importance?: unknown;
  pinned?: unknown;
  expiresAt?: unknown;
  ttlDays?: unknown;
  source?: AssistantMemoryItem["source"];
}

export class MemoryService {
  private store: Store;
  private now: () => number;

  constructor(store: Store, now = () => Date.now()) {
    this.store = store;
    this.now = now;
  }

  private prune(): void {
    this.store.pruneExpiredMemories(this.now());
  }

  private all(): AssistantMemoryItem[] {
    this.prune();
    return this.store.listMemories();
  }

  list(opts: { category?: unknown; q?: string; limit?: number } = {}): { memories: AssistantMemoryItem[]; total: number } {
    let items = this.all();
    const total = items.length;
    if (typeof opts.category === "string" && VALID_CATEGORIES.has(opts.category as MemoryCategory)) {
      items = items.filter((m) => m.category === opts.category);
    }
    const q = typeof opts.q === "string" ? opts.q.trim() : "";
    if (q) {
      const qTokens = searchTokens(q);
      const plain = q.toLowerCase();
      items = items
        .map((m) => {
          const hay = `${m.content} ${m.slotKey ?? ""} ${categoryLabel(m.category)}`.toLowerCase();
          let score = hay.includes(plain) ? 10 : 0;
          if (qTokens.size) {
            const mTokens = searchTokens(hay);
            for (const tok of qTokens) if (mTokens.has(tok)) score += 2;
          }
          return { item: m, score };
        })
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || Number(!!b.item.pinned) - Number(!!a.item.pinned) || b.item.importance - a.item.importance || b.item.updatedAt - a.item.updatedAt)
        .map((x) => x.item);
    }
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 500);
    return { memories: items.slice(0, limit), total };
  }

  remember(input: RememberInput): { item: AssistantMemoryItem; replaced: boolean } {
    const content = checkedContent(input.content);
    const category = normalizeCategory(input.category, "note");
    let slotKey = normalizeSlot(input.slotKey);
    const rawImp = Number(input.importance);
    const importance: 1 | 2 | 3 = rawImp >= 3 ? 3 : rawImp <= 1 ? 1 : 2;
    const pinned = input.pinned === true || importance === 3 ? true : input.pinned === false ? false : undefined;
    const t = this.now();
    let expiresAt: number | undefined;
    if (input.expiresAt != null) {
      expiresAt = expiration(input.expiresAt, t);
    } else if (input.ttlDays != null) {
      if (typeof input.ttlDays !== "number" || !Number.isFinite(input.ttlDays) || input.ttlDays <= 0 || input.ttlDays > 3650)
        throw new Error("有效期应在 0 到 3650 天之间。");
      expiresAt = expiration(Math.trunc(t + input.ttlDays * 86_400_000), t);
    }
    const source: AssistantMemoryItem["source"] = input.source ?? "assistant";

    const existingList = this.all();
    let existing = slotKey ? existingList.find((m) => m.category === category && m.slotKey === slotKey) : undefined;
    if (existing && !!expiresAt !== !!existing.expiresAt) {
      // A slot belongs to one record. Keep its owner and store an exception
      // independently, even if a tool proposed the same slot for both.
      slotKey = undefined;
      existing = undefined;
    }
    if (slotKey) {
      if (existing) {
        if (input.preventConflict && existing.content !== content) throw new Error(CONFLICT);
        if (input.preventConflict) return { item: existing, replaced: true };
        const nextPinned = pinned !== undefined ? pinned : Boolean(existing.pinned);
        const nextExpires = expiresAt !== undefined ? expiresAt : existing.expiresAt;
        const next: AssistantMemoryItem = {
          id: existing.id,
          category: existing.category,
          slotKey,
          content,
          importance: Math.max(importance, existing.importance) as 1 | 2 | 3,
          ...(nextPinned ? { pinned: true } : {}),
          ...(nextExpires !== undefined ? { expiresAt: nextExpires } : {}),
          source,
          createdAt: existing.createdAt,
          updatedAt: Math.max(t,existing.updatedAt+1),
        };
        this.store.putMemory(next);
        return { item: next, replaced: true };
      }
    }

    // Substrings may reverse the meaning ("喜欢" vs "不喜欢"). Never merge two different facts.
    const normalized = content.toLowerCase();
    const dup = !slotKey && existingList.find(m => m.category === category && !m.slotKey &&
      !!m.expiresAt === !!expiresAt && m.content.toLowerCase() === normalized);
    if (dup) {
      if (input.preventConflict) return { item: dup, replaced: true };
      const nextPinned = pinned !== undefined ? pinned : Boolean(dup.pinned);
      const nextExpires = expiresAt !== undefined ? expiresAt : dup.expiresAt;
      const next: AssistantMemoryItem = {
        id: dup.id,
        category: dup.category,
        content: content.length >= dup.content.length ? content : dup.content,
        importance: Math.max(dup.importance, importance) as 1 | 2 | 3,
        ...(nextPinned ? { pinned: true } : {}),
        ...(nextExpires !== undefined ? { expiresAt: nextExpires } : {}),
        source,
        createdAt: dup.createdAt,
        updatedAt: Math.max(t,dup.updatedAt+1),
      };
      this.store.putMemory(next);
      return { item: next, replaced: true };
    }

    if (existingList.length >= MAX_MEMORIES) throw new Error("记忆库满了。请先在长期记忆中整理旧记录。");

    const item: AssistantMemoryItem = {
      id: `mem_${randomUUID().replace(/-/g, "").slice(0, 12)}`,
      category,
      ...(slotKey ? { slotKey } : {}),
      content,
      importance,
      ...(pinned ? { pinned: true } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      source,
      createdAt: t,
      updatedAt: t,
    };
    this.store.putMemory(item);
    return { item, replaced: false };
  }

  update(
    id: string,
    patch: Partial<{
      category: unknown;
      slotKey: unknown;
      content: unknown;
      importance: unknown;
      pinned: unknown;
      expiresAt: unknown;
      previous: unknown;
    }>,
  ): AssistantMemoryItem {
    this.prune();
    const existing = this.store.getMemory(id);
    if (!existing) throw new Error("没有找到这条记忆");
    if (patch.previous !== undefined && patch.previous !== existing.updatedAt)
      throw new Error("这条记忆已经变化，请重新打开再编辑。");
    const category = Object.hasOwn(patch, "category") ? normalizeCategory(patch.category, existing.category) : existing.category;
    const slotKey = Object.hasOwn(patch, "slotKey") ? normalizeSlot(patch.slotKey) : existing.slotKey;
    const content = Object.hasOwn(patch, "content") ? checkedContent(patch.content) : existing.content;
    if (!content) throw new Error("记忆内容不能为空");
    const rawImp = Object.hasOwn(patch, "importance") ? Number(patch.importance) : existing.importance;
    const importance: 1 | 2 | 3 = rawImp >= 3 ? 3 : rawImp <= 1 ? 1 : 2;
    const pinned = Object.hasOwn(patch, "pinned") ? patch.pinned === true : existing.pinned;
    let expiresAt = existing.expiresAt;
    if (Object.hasOwn(patch, "expiresAt")) {
      expiresAt = patch.expiresAt === null ? undefined : expiration(patch.expiresAt, this.now());
    }
    if (slotKey && (slotKey !== existing.slotKey || category !== existing.category)) {
      const clash = this.store.findMemoryBySlot(category, slotKey);
      if (clash && clash.id !== existing.id) throw new Error("同一分类已有这个标识，请先核对原来的记忆。");
    }
    const next: AssistantMemoryItem = {
      id: existing.id,
      category,
      ...(slotKey ? { slotKey } : {}),
      content,
      importance,
      ...(pinned ? { pinned: true } : {}),
      ...(expiresAt !== undefined ? { expiresAt } : {}),
      source: content === existing.content ? existing.source : "user",
      createdAt: existing.createdAt,
      updatedAt: Math.max(existing.updatedAt+1,this.now()),
    };
    this.store.putMemory(next);
    return next;
  }

  exact(ref: { id?: string; slotKey?: string; query?: string }): AssistantMemoryItem | undefined {
    const slot = normalizeSlot(ref.slotKey);
    const q = ref.query?.trim().toLowerCase();
    const matches = this.all().filter(m => ref.id ? m.id === ref.id : slot ? m.slotKey === slot :
      q && q.length >= 2 && m.content.toLowerCase().includes(q));
    if (matches.length > 1) throw new Error("匹配到不止一条记忆，请在长期记忆里选定具体那条。");
    return matches[0];
  }

  forget(ref: { id?: string; slotKey?: string; query?: string; previous?: number }): { removed: number; items: AssistantMemoryItem[] } {
    const item = this.exact(ref);
    if (!item) return { removed: 0, items: [] };
    if (ref.previous !== undefined && ref.previous !== item.updatedAt)
      throw new Error("这条记忆已经变化，请重新核对后删除。");
    this.store.deleteMemory(item.id);
    return { removed: 1, items: [item] };
  }

  clear(): number {
    return this.store.clearMemories();
  }

  welcome() {
    const now = this.now();
    const active = this.store.listMemories().filter((m) => !m.expiresAt || m.expiresAt > now);
    return welcomeCue(active, now);
  }

  exportMarkdown(profile: AssistantPersonaConfig): string {
    const items = this.all();
    const out: string[] = [
      `# ${profile.name} 的服务器人设与记忆库备份`,
      "",
      `- 对你的称呼：${profile.userCall || "（未设）"}`,
      `- 预设方案：${profile.presetId}`,
      `- 自动记录记忆：${profile.autoMemory ? "开启" : "关闭"}`,
      "",
      "## 人设设定",
      profile.personaText || "（未填写自定义人设）",
      "",
      `## 长期记忆库（共 ${items.length} 条）`,
    ];
    for (const cat of MEMORY_CATEGORIES) {
      const group = items.filter((m) => m.category === cat.id);
      if (!group.length) continue;
      out.push("", `### ${cat.label}`);
      for (const m of group) {
        const flags = [memoryProvenance(m), m.pinned ? "置顶" : "", m.slotKey ? `槽位=${m.slotKey}` : ""].filter(Boolean).join(" · ");
        out.push(`- ${m.content}${flags ? ` _(${flags})_` : ""}`);
      }
    }
    return out.join("\n");
  }
}
