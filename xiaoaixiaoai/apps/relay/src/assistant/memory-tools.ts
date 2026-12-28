import { MEMORY_CATEGORIES } from "@xiaoaixiaoai/protocol";
import type { ToolDef } from "./llm.ts";
import { isSensitive, isCredential, MemoryService, memoryProvenance } from "./memory.ts";
import { materialQuote, type ToolMaterial } from "./tool-material.ts";

const SLOTS = ["city", "sleep_time", "coffee_pref", "birthday", "allergy", "bond", "diet", "language", "timezone"];
const CATEGORY_DESC = MEMORY_CATEGORIES.map((c) => `${c.id}(${c.label}:${c.hint})`).join("；");

export const MEMORY_TOOLS: ToolDef[] = [
  {
    name: "remember_fact",
    description:
      "按本人本轮原文新增一条与用户相关的长期私人/生活/工作记忆（存放在中继服务器记忆库，换手机或清屏也不会丢）。只根据用户这次亲口说出的事实记录。不确定或与旧记录冲突时先询问。项目分工通过项目管理设置。",
    input_schema: {
      type: "object", additionalProperties: false,
      properties: {
        category: {
          type: "string",
          enum: MEMORY_CATEGORIES.map((c) => c.id),
          description: `记忆分类：${CATEGORY_DESC}`,
        },
        content: {
          type: "string",
          description: "必须是本人本轮的一段连续原话，例如「咖啡喜欢冰美式不加糖」「每周五晚上七点半去打羽毛球」「对花生过敏」",
        },
        slot_key: {
          type: "string",
          enum: SLOTS,
          description: "可选英文槽位名，用于检查冲突（如 city、sleep_time、coffee_pref、birthday、allergy）",
        },
        ttl_days: {
          type: "number",
          description: "若为临时日程/短期琐事可传有效天数（例如 7），过期自动清理；长期事实不传",
        },
      },
      required: ["category", "content"],
    },
  },
  {
    name: "search_memories",
    description:
      "按关键词或分类检索服务器长期记忆库。当用户问“我以前说过… / 我对什么过敏 / 我平时习惯…”或你需要确认历史细节时调用。",
    input_schema: {
      type: "object", additionalProperties: false,
      properties: {
        query: { type: "string", description: "检索关键词，可选" },
        category: { type: "string", enum: MEMORY_CATEGORIES.map((c) => c.id), description: "按分类筛选，可选" },
        limit: { type: "number", description: "最多返回条数，默认 12" },
      },
    },
  },
];

export function runMemoryTool(
  memory: MemoryService,
  name: string,
  input: Record<string, unknown>,
  userText = "",
): { out: string; step: string; mutated: boolean; material?: ToolMaterial } {
  switch (name) {
    case "remember_fact": {
      const content = input.content;
      if (typeof content !== "string" || !content.trim() || !userText.includes(content))
        throw new Error("请用本人本轮连续原话记录，不能引用其他来源。");
      if (!MEMORY_CATEGORIES.some(c => c.id === input.category)) throw new Error("请选择记忆分类。");
      if (isCredential(userText) || isSensitive(content)) throw new Error("敏感内容请本人核对后手动管理。");
      if (input.slot_key !== undefined && (typeof input.slot_key !== "string" || !SLOTS.includes(input.slot_key)))
        throw new Error("请使用列出的记忆槽位或省略槽位。");
      const { item, replaced } = memory.remember({
        category: input.category, content, slotKey: input.slot_key, ttlDays: input.ttl_days,
        importance: 2, source: "assistant", preventConflict: true,
      });
      return {
        out: `${replaced ? "已更新" : "已记住"}记忆（id=${item.id}，分类=${item.category}${item.slotKey ? `，槽位=${item.slotKey}` : ""}）：${item.content}`,
        step: replaced ? "更新了记忆" : "记下了一条记忆",
        mutated: true,
      };
    }
    case "search_memories": {
      if ((input.category === undefined && input.query === undefined) ||
          (input.category !== undefined && !MEMORY_CATEGORIES.some(c => c.id === input.category)) ||
          (input.query !== undefined && (typeof input.query !== "string" || !input.query.trim() || input.query.length > 240)) ||
          (input.limit !== undefined && (typeof input.limit !== "number" || !Number.isInteger(input.limit) ||
            input.limit < 1 || input.limit > 12))) throw new Error("请指定有效的分类或检索词，最多 12 条。");
      const query = {
        category: input.category,
        q: typeof input.query === "string" ? input.query : undefined,
        limit: typeof input.limit === "number" ? Math.min(input.limit, 12) : 12,
      };
      const res = memory.list(query);
      if (!res.memories.length) {
        const out = "这次检索没有找到相关记忆。";
        return { out, step: "查了记忆库", mutated: false,
          material: { rows: [{ text: out, current: () => !memory.list(query).memories.length }] } };
      }
      const lines = res.memories.map(
        (m) =>
          `- [${m.id}] (${m.category}${m.pinned ? "·核心" : ""}${m.slotKey ? `·${m.slotKey}` : ""}) ${m.content} · ${memoryProvenance(m)}`,
      );
      return {
        out: `共找到 ${res.memories.length} 条记忆（总库 ${res.total} 条）：\n${lines.join("\n")}`,
        step: `查了记忆库（${res.memories.length} 条）`,
        mutated: false,
        material: { rows: res.memories.map(m => ({
          text: "长期记忆（" + memoryProvenance(m) + "）中记着" + materialQuote(m.content) + "。",
          current: () => memory.list(query).memories.some(live => live.id === m.id && live.updatedAt === m.updatedAt),
        })) },
      };
    }
    default:
      throw new Error(`未知记忆工具：${name}`);
  }
}
