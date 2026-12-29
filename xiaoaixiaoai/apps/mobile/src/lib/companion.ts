import { actionDelivery } from "./delivery-evidence.ts";
import type { Affair, AssistantItem, AssistantState } from "@xiaoaixiaoai/protocol";

// The measured list already excludes the composer, inset, tab bar and
// banners. Once expanded it also excludes the portrait, so charge it once.
export function hasPortraitRoom(listHeight: number, fontScale: number, portrait: number, expanded: boolean, keyboard: boolean) {
  const readingSpace = 140 * Math.max(1, fontScale);
  return !keyboard && listHeight >= readingSpace + (expanded ? 0 : portrait + 10);
}

type Activity = {
  online: boolean;
  ready: boolean;
  loaded: boolean;
  demo: boolean;
  inCall: boolean;
  speaking: boolean;
  recording: boolean;
  thinking: boolean;
  quiet: boolean;
  latest?: AssistantItem;
  follows: readonly Affair[];
};

/** Transient, local-only presence. A delayed receipt never stands for a
 * reply. No private reminder text or inferred mood enters the heading. */
export function presence(a: Activity) {
  if (a.recording) return { phase: "listening", line: "嗯，我在听" } as const;
  if (a.speaking) return { phase: "speaking", line: "听得见我的声音吗？" } as const;
  if (a.inCall) return { phase: "idle", line: "通话中" } as const;
  if (!a.online) return { phase: "waiting", line: "断线了，等网络恢复" } as const;
  if (a.thinking) return { phase: "thinking", line: "让我想想…" } as const;
  if (!a.loaded) return { phase: "waiting", line: "正在连接…" } as const;
  if (a.demo) return { phase: a.quiet ? "quiet" : "idle", line: a.quiet ? "陪你歇会儿 · 演示" : "我在这边哦 · 演示" } as const;
  if (a.quiet) return { phase: "quiet", line: "好，先陪你歇会儿" } as const;
  const notice = a.latest?.role === "notice" ? a.latest.notice : undefined;
  const follow = notice?.affairId ? a.follows.find(f => f.id === notice.affairId) : undefined;
  if (follow?.takeover && follow.state === "paused")
    return { phase: "quiet", line: "电脑接手了，跟进已暂停" } as const;
  if (notice?.kind !== "reminder" && notice?.eventId && follow?.observed === notice.eventId &&
      follow.latest && !follow.takeover && follow.state !== "paused" && follow.state !== "cancelled")
    return { phase: "news", line: "有一封回信，给你留着呢" } as const;
  const action = a.latest?.action;
  const delivery = action && actionDelivery(action);
  if (action?.kind === "send" && delivery?.status === "accepted" && !delivery.replyId &&
      a.follows.some(f => f.actionId === action.id && f.state === "waiting" && !f.latest && f.replyReceivedAt === undefined && !f.takeover))
    return { phase: "waiting", line: "我在等这次的回信" } as const;
  if (action?.kind === "send" && action.state === "pending")
    return { phase: "idle", line: "写好啦，等你过目" } as const;
  if (!a.ready) return { phase: "waiting", line: "模型离线 · 事务可用" } as const;
  return { phase: "idle", line: "我在屏幕这边哦" } as const;
}

// Only the relay can select a current, consented topic. Never turn a
// message, reminder, nickname or the contents of the memory editor into
// welcome copy. Unrecognised server values cannot become screen text.
export function greeting(hour: number, quiet: boolean, cue?: AssistantState["welcome"], now?: number) {
  if (quiet) return ["嘘，轻一点。", "这会儿就我们俩。"];
  if (cue && Number.isSafeInteger(cue.expiresAt) && now !== undefined && now < cue.expiresAt) {
    if (cue.tone === "listen") return ["我在呢。", "慢慢讲，今天我当听众。"];
    if (cue.tone === "brief") return ["来啦。", "我在听。"];
    const hello = hour < 5 ? "星星还亮着呢。" : hour < 11 ? "早呀，接到你啦！" : "你来啦！";
    switch (cue.topic) {
      case "walk": return [hello, "要是出去走走，你想带我去哪条路？"];
      case "book": return [hello, "最近读到哪一页，想多停一会儿？"];
      case "music": return [hello, "分我一只耳机吧。今天想听哪首歌？"];
      case "game": return [hello, "今天想带我去哪个游戏世界逛逛？"];
    }
  }
  if (hour < 5) return ["呀，夜猫子碰面了。", "睡不着的话，我陪你看一会儿星星？"];
  if (hour < 11) return ["早呀，接到你啦！", "今天睁开眼，第一件想到的事是什么？"];
  if (hour < 18) return ["你来啦，刚刚好！", "今天的故事，从哪一段讲起？"];
  return ["你来啦，刚好。", "今天有没有哪一秒，想偷偷存起来？"];
}
