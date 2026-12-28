import { execFile } from "node:child_process";
import { basename, isAbsolute } from "node:path";
import { realpathSync, statSync } from "node:fs";
import { promisify } from "node:util";
import { setTimeout as delay } from "node:timers/promises";
import type { RuntimeSessionDetail, RuntimeSessionSend } from "@xiaoaixiaoai/protocol";
import { RuntimeError } from "./runtime-errors.ts";

export type DesktopOptions = {
  agentApiBin: string;
  verifiedSessions: { sessionId: string; cwd: string | null; title: string }[];
};

const invalid = () => new RuntimeError("bad_request", "反重力原窗口配置无效。");
const rejected = () => new RuntimeError("not_found", "未发送。请核对反重力桌面连接、原会话和最新消息。");
const unknown = () => new RuntimeError("outcome_unknown", "无法核对反重力的原始轮次，请先查看电脑，避免重复发送。");
const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i;
type Target = { cwd: string | null; projectId: string; title: string };

// Run hostd as an App-managed sidecar. No discovery of private ports, credentials,
// desktop controls, shell interpolation or implicit fallback to agy acp.
export class AntigravityDesktop {
  private readonly bin: string;
  private readonly prefix: string[];
  private readonly targets = new Map<string,Target>();
  private readonly writing = new Set<string>();
  private readonly uncertain = new Set<string>();
  private closed = false;

  constructor(config: DesktopOptions, project: (cwd:string)=>string|undefined) {
    if (!config || typeof config.agentApiBin !== "string" || !isAbsolute(config.agentApiBin) ||
        !Array.isArray(config.verifiedSessions) || !config.verifiedSessions.length || config.verifiedSessions.length > 100 ||
        Object.keys(config).some(k => !["agentApiBin","verifiedSessions"].includes(k))) throw invalid();
    this.bin = realpathSync(config.agentApiBin);
    const name = basename(this.bin).toLowerCase();
    if (!/^(?:language_server|agentapi)(?:\.exe)?$/.test(name) || !statSync(this.bin).isFile()) throw invalid();
    this.prefix = name.startsWith("language_server") ? ["agentapi"] : [];
    for (const t of config.verifiedSessions) {
      if (!t || typeof t.sessionId !== "string" || !uuid.test(t.sessionId) || this.targets.has(t.sessionId) ||
          typeof t.title !== "string" || !t.title.trim() || t.title.length > 120 ||
          (t.cwd !== null && (typeof t.cwd !== "string" || !isAbsolute(t.cwd) || !statSync(t.cwd).isDirectory())) ||
          Object.keys(t).some(k => !["sessionId","cwd","title"].includes(k))) throw invalid();
      const projectId = t.cwd === null ? "agp_default" : project(t.cwd);
      if (!projectId) throw invalid();
      this.targets.set(t.sessionId, {cwd:t.cwd === null ? null : realpathSync(t.cwd), projectId, title:t.title});
    }
  }

  includes(id:string) { return this.targets.has(id); }

  bound(projectId:string, id:string) {
    return !this.closed && !!process.env.ANTIGRAVITY_LS_ADDRESS && this.targets.get(id)?.projectId === projectId;
  }

  ready(projectId:string, id:string) {
    return this.bound(projectId,id) && !this.writing.has(id) && !this.uncertain.has(id);
  }

  readyForTitle(projectId:string, id:string, title:string) {
    return this.ready(projectId,id) && this.targets.get(id)?.title === title;
  }

  private async run(args:string[]) {
    const {stdout} = await promisify(execFile)(this.bin, [...this.prefix,...args], {
      windowsHide:true, timeout:4000, maxBuffer:128*1024, encoding:"utf8",
    });
    return stdout.trim();
  }

  async enqueue(input:RuntimeSessionSend, after:string|null, read:()=>Promise<{cwd?:string; page:RuntimeSessionDetail}>) {
    const {sessionId:id, projectId, text, requestId} = input;
    if (!after || !this.ready(projectId,id) || input.runtime !== "antigravity" || !text.trim() ||
        /^[\/-]/.test(text.trimStart()) || /[\x00-\x08\x0b-\x1f\x7f]/.test(text)) throw rejected();
    const expected = this.targets.get(id)!;
    const matches = (page:RuntimeSessionDetail,cwd?:string) =>
      page.session.id === id && page.session.title === expected.title && page.project.id === projectId &&
      (cwd === undefined ? null : realpathSync(cwd)) === expected.cwd;
    this.writing.add(id);
    let attempted = false;
    try {
      const help = await this.run(["--help"]);
      if (!help.includes("send-message") || !help.includes("--as-user")) throw rejected();
      const meta = JSON.parse(await this.run(["get-conversation-metadata",id]));
      const info = meta?.response?.conversationMetadata;
      if (!info || typeof info !== "object" || Array.isArray(info) || meta.error || meta.response.error ||
          meta.success === false || meta.ok === false ||
          [meta.conversationId,meta.conversation_id,meta.id,info.conversationId,info.conversation_id,info.id]
            .some(v => v != null && v !== id) || !JSON.stringify(info).includes(JSON.stringify(id))) throw rejected();
      const {page,cwd} = await read();
      const last = page.messages.at(-1);
      if (!matches(page,cwd) || !this.bound(projectId,id) || page.session.state !== "idle" ||
          page.session.subagentsWorking || page.pendingQuestions.length || !last?.turnId || last.id !== after ||
          last.role !== "assistant" || last.partial || last.truncated) throw rejected();
      attempted = true;
      const out = await this.run(["send-message","--as-user",id,text]);
      // Some versions report an error as JSON with exit code zero.
      if (!out) throw unknown();
      {
        const ack = JSON.parse(out);
        if (!ack || ack.error || ack.response?.error || ack.success === false || ack.ok === false ||
            [ack.conversationId,ack.conversation_id,ack.recipient_id].some(v=>v!=null && v!==id) ||
            !(ack.success === true || ack.ok === true || ack.status === "success" || ack.message_id || ack.messageId || (ack.response && typeof ack.response === "object" && !Array.isArray(ack.response)))) throw unknown();
      }
      // agentapi has no client-supplied request ID. Match only inside this
      // acknowledged call, never by searching for equal text after a timeout.
      for (const ms of [0,250,500,1000,1500,2000]) {
        if (ms) await delay(ms);
        if (this.closed) break;
        const current = await read();
        if (!matches(current.page,current.cwd)) break;
        const list = current.page.messages;
        const index = list.findIndex(m=>m.id===after);
        if (index < 0) break;
        const next = list.slice(index+1).filter(m=>m.role==="user");
        if (!next.length) continue;
        const q = next[0]!;
        if (next.length !== 1 || !q.turnId || q.turnId === last.turnId || q.text !== text || q.partial || q.truncated) break;
        return {accepted:true as const, requestId, receiptId:q.turnId};
      }
      throw unknown();
    } catch {
      if (!attempted) throw rejected();
      this.uncertain.add(id);
      throw unknown();
    } finally {
      this.writing.delete(id);
    }
  }
  close() { this.closed = true; }
}
