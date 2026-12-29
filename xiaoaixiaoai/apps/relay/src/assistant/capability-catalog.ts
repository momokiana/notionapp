import type { ToolDef } from "./llm.ts";
import type { ToolMaterial } from "./tool-material.ts";
import type { Turn } from "./assistant-ports.ts";
import { READ_TOOLS, FOLLOW_UP, PERSONAL_TOOLS, REPLY_MODE, SUPERVISION_TOOLS } from "./tool-definitions.ts";
import { MEMORY_TOOLS } from "./memory-tools.ts";
import { LEDGER_TOOLS } from "./ledger-tools.ts";
import { clarify, commit, dismiss, findWork, finish, manageWork, pause, plan, renew, sendMessage, updateWork } from "./owner-tools.ts";
import { reviewTools } from "./project-consultation.ts";
import { appointmentHistoryTool, executionTool, searchExecution } from "./execution-facts.ts";
import { conversationTool, recallTool } from "./conversation-context.ts";

type Service = "agent" | "voice" | "reminder" | "supervision" | "memory" | "ledger";
type ToolResult = { out: string; step?: string; material?: ToolMaterial };
export type Services = Record<Service,
  (name: string, input: Record<string, unknown>, turn: Turn) => ToolResult | Promise<ToolResult>>;

export type Rule = {
  effect: "read" | "write" | "plan" | "control" | "reply" | "advice" | "discover";
  label?: string;
  history?: boolean;
  recipient?: "read" | "follow" | "optional";
  background?: "event" | "supervision";
  backgroundOnly?: boolean;
};
type Entry = Rule & { definition: ToolDef; service: Service | "owner" };

// Bind the schema, execution service and admission policy together. Nothing
// gets an implicit read-only or background grant when a provider adds a tool.
function provider(service: Entry["service"], definitions: ToolDef[], rules: Record<string,Rule>): Entry[] {
  if (definitions.length !== Object.keys(rules).length) throw new Error("工具目录与权限定义不一致。");
  return definitions.map(definition => {
    const rule = rules[definition.name];
    if (!rule) throw new Error("未声明工具权限 " + definition.name);
    return { service, definition, ...rule };
  });
}

const entries = [
  ...provider("owner", [plan, commit, sendMessage, ...reviewTools, executionTool, searchExecution, appointmentHistoryTool, conversationTool, findWork,
    manageWork, updateWork, pause, renew, clarify, dismiss, finish, recallTool], {
    plan_commitments: {effect:"plan"}, commit_plan: {effect:"control"}, send_message: {effect:"write"}, update_work: {effect:"control"},
    review_projects: {effect:"read", label:"项目回信", history:true},
    read_project_reply: {effect:"read", label:"项目回信", history:true},
    recommend: {effect:"advice"},
    read_execution: {effect:"read", label:"执行记录"},
    search_execution: {effect:"read", label:"执行记录"},
    read_appointment_history: {effect:"read", label:"日程修改记录"},
    search_conversation: {effect:"read", label:"此前对话", history:true},
    recall_conversation: {effect:"reply",history:true},
    search_work: {effect:"read", label:"工作"},
    control_work: {effect:"control"}, pause_draft: {effect:"control"}, renew_draft: {effect:"control"},
    dismiss_request: {effect:"control"}, ask_owner: {effect:"reply"},
    finish_turn: {effect:"reply", history:true},
  }),
  ...provider("agent", READ_TOOLS, {
    list_agents: {effect:"read", label:"会话目录", history:true, background:"event"},
    read_agent: {effect:"read", label:"会话", history:true, background:"event", recipient:"read"},
  }),
  ...provider("supervision", [...SUPERVISION_TOOLS, FOLLOW_UP], {
    start_supervision: {effect:"write", recipient:"follow"}, list_supervisions: {effect:"read", label:"托管", history:true},
    stop_supervision: {effect:"write", background:"supervision"},
    follow_up_agent: {effect:"write", recipient:"follow", background:"supervision", backgroundOnly:true},
  }),
  ...provider("reminder", PERSONAL_TOOLS, {
    list_reminders: {effect:"read", label:"提醒"}, set_reminder: {effect:"write", recipient:"optional"},
  }),
  ...provider("voice", [REPLY_MODE], { set_reply_mode: {effect:"write"} }),
  ...provider("memory", MEMORY_TOOLS, {
    search_memories: {effect:"read", label:"记忆"}, remember_fact: {effect:"write"},
  }),
  ...provider("ledger", LEDGER_TOOLS, {
    ledger_status: {effect:"read", label:"账本"}, ledger_set_plan: {effect:"write"},
    ledger_manage_fixed: {effect:"write"}, ledger_add_transaction: {effect:"write"},
    ledger_edit_transaction: {effect:"write"},
  }),
];
if (new Set(entries.map(e => e.definition.name)).size !== entries.length) throw new Error("重复的工具名。");

export function catalogFor(scope: { active: boolean; supervision: boolean; allow?: ReadonlySet<string>;
  voice: boolean; memory: boolean; ledger: boolean; direct?: boolean }) {
  const catalog = new Map<string, Entry>();
  for (const entry of entries) {
    const { background, backgroundOnly, definition, service } = entry;
    if (scope.active) {
      if (!background || !scope.allow?.has(definition.name) || (background === "supervision" && !scope.supervision))
        continue;
    } else {
      if (backgroundOnly || (definition.name === "send_message" && !scope.direct)) continue;
      if ((service === "voice" || service === "memory" || service === "ledger") && !scope[service]) continue;
    }
    catalog.set(definition.name, entry);
  }
  if (!scope.active) {
    const names = [...catalog.keys()].filter(name => !initial.has(name) && name !== "commit_plan");
    catalog.set("load_tools", {
      service: "owner", effect: "discover", history: true,
      definition: {
        name: "load_tools",
        description: "展开本轮所需的工具说明，支持同时选多项，不执行操作。plan_commitments 用于日程、拟稿、跟进；update_work 改待办条件，control_work 控制未办项，pause_draft 控制草稿，ask_owner 保存待补委托。查询后可用 finish_turn 展示材料。",
        input_schema: { type: "object", additionalProperties: false, required: ["names"],
          properties: { names: { type: "array", items: { type: "string", enum: names }, minItems: 1, uniqueItems: true } } },
      },
    });
  }
  return catalog;
}

// Discovery only controls schema size. It never grants a capability, reads
// business data or changes a prepared plan. Event scopes have no discovery.
const initial = new Set(["load_tools", "search_execution", "read_execution", "search_work",
  "search_conversation", "read_agent", "list_agents", "review_projects", "list_supervisions", "search_memories", "remember_fact"]);

export function toolMenu(catalog: ReturnType<typeof catalogFor>) {
  const visible = new Set(initial);
  const tools = [...catalog.values()].map(entry => entry.definition);
  return {
    definitions(staged: boolean) {
      if (!catalog.has("load_tools")) return tools;
      return tools.filter(t => t.name === "commit_plan" ? staged : visible.has(t.name));
    },
    load(names: unknown) {
      if (!Array.isArray(names) || !names.length || names.length > catalog.size || new Set(names).size !== names.length ||
          names.some(n => typeof n !== "string" || n === "commit_plan" || initial.has(n) || !catalog.has(n)))
        throw new Error("请从当前目录选择需要的工具。");
      names.forEach(n => visible.add(n));
      return "已展开工具说明，尚未执行。";
    },
    observed(name: string) {
      visible.add(name);
      visible.add("finish_turn");
      if (name === "search_execution" || name === "read_execution") visible.add("list_reminders");
      if (name === "commit_plan" || name === "read_execution") visible.add("send_message");
      if (name === "review_projects") visible.add("read_project_reply").add("recommend");
      if (name === "search_conversation") visible.add("recall_conversation");
      if (name === "search_work" || name === "ask_owner" || name === "control_work") visible.add("update_work");
    },
  };
}
