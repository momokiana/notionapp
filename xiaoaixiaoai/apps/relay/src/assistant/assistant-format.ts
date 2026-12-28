import { randomUUID } from "node:crypto";
import type { AgentStatus } from "@xiaoaixiaoai/protocol";
import { timeZone } from "./timezone.ts";

export const ACTION_TTL_MS = 10 * 60_000;
export const STATUS_ZH: Record<AgentStatus, string> = {
  blocked: "需要你",
  working: "工作中",
  done: "已完成",
  idle: "空闲",
  unknown: "未知",
};
export function fmtClock(t: number): string {
  return new Date(t).toLocaleString("zh-CN", {
    timeZone: timeZone(),
    hour12: false,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function headTail(s: string, head: number, tailN: number): string {
  const chars = Array.from(s);
  return chars.length <= head + tailN
    ? s
    : `${chars.slice(0, head).join("")}\n…（中间省略）…\n${chars.slice(-tailN).join("")}`;
}
export function tail(s: string, n: number): string {
  return s.length > n ? `…${s.slice(-n)}` : s;
}

export function ago(ms: number): string {
  const m = Math.floor(ms / 60_000);
  if (m < 1) return "刚刚";
  if (m < 60) return `${m} 分钟`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h} 小时`;
  return `${Math.floor(h / 24)} 天`;
}

export function tokens(n: number): string {
  return n >= 1_000_000 ? `${(n / 1_000_000).toFixed(1)}M` : n >= 1000 ? `${Math.round(n / 1000)}k` : String(n);
}

export function fmtTime(t: number): string {
  return new Date(t).toLocaleString("zh-CN", {
    timeZone: timeZone(),
    hour12: false,
    month: "numeric",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
  });
}

export function newId(prefix: string): string {
  return `${prefix}${Date.now().toString(36)}${randomUUID().slice(0, 6)}`;
}
