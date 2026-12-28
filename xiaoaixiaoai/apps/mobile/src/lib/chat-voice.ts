/**
 * Normal-chat voice controller: streams relay `assistant_speech` frames to native playback
 * and drives WeChat-style push-to-talk recording outside live voice calls.
 */
import { AppState, PermissionsAndroid, Platform } from "react-native";
import { create } from "zustand";
import type { ServerFrame } from "@xiaoaixiaoai/protocol";
import { XiaoaiNative } from "../../modules/xiaoaixiaoai-native";
import { applog } from "./applog";
import {
  requestAssistantSpeak,
  sendVoiceToAssistant,
  stopAssistantSpeakRemote,
  warmupAssistantVoice,
} from "./assistant";
import { isMockServer } from "./mock";
import { useLive, useSettings } from "./store";
import { useVoice } from "./voice";
import { voiceNotes, type PttState, type VoiceHold } from "./voice-note";

export type { PttState } from "./voice-note";

interface ChatVoiceStore {
  speakingItemId: string | null;
  activeUtteranceId: string | null;
  pttState: PttState;
  pttLevel: number;
}

export const useChatVoice = create<ChatVoiceStore>()(() => ({
  speakingItemId: null,
  activeUtteranceId: null,
  pttState: "idle",
  pttLevel: 0,
}));

const utteranceToItem = new Map<string, string>();
const finishedUtterances = new Set<string>();

function markUtteranceFinished(utteranceId: string): void {
  if (!utteranceId) return;
  utteranceToItem.delete(utteranceId);
  finishedUtterances.add(utteranceId);
  if (finishedUtterances.size > 64) {
    const oldest = finishedUtterances.values().next().value;
    if (oldest) finishedUtterances.delete(oldest);
  }
}

function inLiveCall(): boolean {
  const s = useVoice.getState().status;
  return s === "connecting" || s === "ready";
}

function wire(): void {
  if (XiaoaiNative) {
    XiaoaiNative.addListener("onSpeech", (e) => {
      if (e.state === "ended" || e.state === "stopped") {
        markUtteranceFinished(e.utteranceId);
        const cur = useChatVoice.getState();
        if (cur.activeUtteranceId === e.utteranceId) {
          useChatVoice.setState({ speakingItemId: null, activeUtteranceId: null });
        }
      }
    });
    XiaoaiNative.addListener("onPttLevel", (e) => {
      if (useChatVoice.getState().pttState === "recording") {
        useChatVoice.setState({ pttLevel: Math.max(0, Math.min(1, e.level)) });
      }
    });
  }

  AppState.addEventListener("change", (next) => {
    if (next !== "active") {
      if (useChatVoice.getState().speakingItemId || useChatVoice.getState().activeUtteranceId) {
        stopAssistantSpeech();
      }
      abortVoiceNote();
    }
  });

  useVoice.subscribe((s, prev) => {
    const active = s.status === "connecting" || s.status === "ready";
    const wasActive = prev.status === "connecting" || prev.status === "ready";
    if (active && !wasActive) {
      if (useChatVoice.getState().speakingItemId || useChatVoice.getState().activeUtteranceId) {
        stopAssistantSpeech();
      }
      abortVoiceNote();
    }
  });

  useSettings.subscribe((s, prev) => {
    if (s.server !== prev.server || s.deviceId !== prev.deviceId) abortVoiceNote();
  });
  useLive.subscribe((s, prev) => {
    if (s.link !== prev.link || s.self?.id !== prev.self?.id) abortVoiceNote();
  });
}

export function onAssistantSpeechFrame(f: ServerFrame): boolean {
  if (f.type !== "assistant_speech") return false;
  if (f.phase === "stop") {
    markUtteranceFinished(f.utteranceId);
    XiaoaiNative?.stopSpeech?.(f.utteranceId);
    const cur = useChatVoice.getState();
    if (!cur.activeUtteranceId || cur.activeUtteranceId === f.utteranceId) {
      useChatVoice.setState({ speakingItemId: null, activeUtteranceId: null });
    }
    if (f.error) applog("warn", "voice", `chat speech stopped: ${f.error}`);
    return true;
  }

  if (inLiveCall() || AppState.currentState !== "active") {
    markUtteranceFinished(f.utteranceId);
    XiaoaiNative?.stopSpeech?.(f.utteranceId);
    const cur = useChatVoice.getState();
    if (cur.activeUtteranceId === f.utteranceId) {
      useChatVoice.setState({ speakingItemId: null, activeUtteranceId: null });
    }
    return true;
  }

  if (f.phase === "start") {
    finishedUtterances.delete(f.utteranceId);
    utteranceToItem.set(f.utteranceId, f.itemId);
    useChatVoice.setState({ speakingItemId: f.itemId, activeUtteranceId: f.utteranceId });
    XiaoaiNative?.startSpeech?.(f.utteranceId, f.sampleRate ?? 48_000);
    return true;
  }

  if (f.phase === "chunk") {
    if (!f.pcmBase64) return true;
    const mappedItem = utteranceToItem.get(f.utteranceId) ?? f.itemId;
    utteranceToItem.set(f.utteranceId, mappedItem);
    const cur = useChatVoice.getState();
    if (cur.activeUtteranceId !== f.utteranceId) {
      useChatVoice.setState({ speakingItemId: mappedItem, activeUtteranceId: f.utteranceId });
    }
    XiaoaiNative?.feedSpeech?.(f.utteranceId, f.pcmBase64);
    return true;
  }

  if (f.phase === "done") {
    if (XiaoaiNative?.finishSpeech) {
      XiaoaiNative.finishSpeech(f.utteranceId);
    } else {
      markUtteranceFinished(f.utteranceId);
      const cur = useChatVoice.getState();
      if (cur.activeUtteranceId === f.utteranceId) {
        useChatVoice.setState({ speakingItemId: null, activeUtteranceId: null });
      }
    }
    return true;
  }

  return true;
}

export async function playAssistantItem(itemId: string, text?: string, adviceVersion?: string): Promise<string | null> {
  const server = useSettings.getState().server;
  if (isMockServer(server)) {
    try { await requestAssistantSpeak(itemId, text, adviceVersion); }
    catch (e) { return (e as Error).message; }
    stopAssistantSpeech();
    const utt = `demo-${Date.now()}`;
    useChatVoice.setState({ speakingItemId: itemId, activeUtteranceId: utt });
    setTimeout(() => {
      if (useChatVoice.getState().activeUtteranceId === utt) {
        useChatVoice.setState({ speakingItemId: null, activeUtteranceId: null });
      }
    }, 1800);
    return null;
  }
  if (inLiveCall()) return "通话中没法播放聊天语音";
  if (!XiaoaiNative?.startSpeech) return "这个版本的 App 还不支持聊天语音播报，装一下新版";
  stopAssistantSpeech();
  try {
    const utteranceId = await requestAssistantSpeak(itemId, text, adviceVersion);
    if (utteranceId) {
      if (inLiveCall() || AppState.currentState !== "active") {
        markUtteranceFinished(utteranceId);
        XiaoaiNative?.stopSpeech?.(utteranceId);
      } else if (!finishedUtterances.has(utteranceId)) {
        utteranceToItem.set(utteranceId, itemId);
        useChatVoice.setState({ speakingItemId: itemId, activeUtteranceId: utteranceId });
      }
    }
    return null;
  } catch (e) {
    useChatVoice.setState({ speakingItemId: null, activeUtteranceId: null });
    return (e as Error).message || "语音播报失败";
  }
}

export function stopAssistantSpeech(): void {
  const prevUtt = useChatVoice.getState().activeUtteranceId;
  if (prevUtt) markUtteranceFinished(prevUtt);
  useChatVoice.setState({ speakingItemId: null, activeUtteranceId: null });
  XiaoaiNative?.stopSpeech?.(null);
  void stopAssistantSpeakRemote();
}

const notes = voiceNotes({
  available() {
    if (inLiveCall() || AppState.currentState !== "active") return false;
    const { server, deviceId } = useSettings.getState();
    const { link, self } = useLive.getState();
    return isMockServer(server) || (!!server && !!deviceId && link === "online" && self?.id === deviceId);
  },
  checkPermission: () => PermissionsAndroid.check(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO),
  async requestPermission() {
    const granted = await PermissionsAndroid.request(PermissionsAndroid.PERMISSIONS.RECORD_AUDIO, {
      title: "用麦克风发送语音消息",
      message: "按住说话时录音并转成文字发给爱弥斯。",
      buttonPositive: "允许",
    });
    return granted === PermissionsAndroid.RESULTS.GRANTED
      ? "已开启麦克风权限，请重新按住说话"
      : "没有麦克风权限，可以在系统设置里打开";
  },
  start() {
    stopAssistantSpeech();
    void warmupAssistantVoice();
    return XiaoaiNative!.startVoiceNote!();
  },
  cancel: () => XiaoaiNative?.cancelVoiceNote?.(),
  stop: () => XiaoaiNative!.stopVoiceNote!(),
  send: sendVoiceToAssistant,
  state(pttState) {
    const demoLevel = pttState === "recording" && isMockServer(useSettings.getState().server);
    useChatVoice.setState({ pttState, pttLevel: demoLevel ? 0.35 : 0 });
  },
});

export async function beginVoiceNote(hold: VoiceHold): Promise<string | null> {
  if (inLiveCall()) return "通话中不能录语音消息";
  const demo = isMockServer(useSettings.getState().server);
  if (!demo && (Platform.OS !== "android" || !XiaoaiNative?.startVoiceNote ||
      !XiaoaiNative.stopVoiceNote || !XiaoaiNative.cancelVoiceNote)) {
    return "这个版本的 App 还不支持按住说话，装一下新版";
  }
  return notes.begin(hold, demo);
}

export const abortVoiceNote = notes.abort;
export const finishVoiceNote = notes.finish;
wire();
