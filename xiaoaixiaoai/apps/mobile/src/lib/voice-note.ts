export type PttState = "idle" | "recording" | "transcribing";

type Touch = {
  identifier: number | string;
  pageY: number;
  touches: readonly unknown[];
  changedTouches: readonly unknown[];
};

// A new object for every press. Android may recycle the same pointer ID immediately.
export type VoiceHold = Pick<Touch, "identifier" | "pageY">;

export function holdPosition(hold: VoiceHold, touch: Touch, release = false) {
  if (touch.identifier !== hold.identifier || touch.touches.length !== (release ? 0 : 1) ||
      touch.changedTouches.length !== 1 || !Number.isFinite(touch.pageY) || !Number.isFinite(hold.pageY)) {
    return "abort";
  }
  return hold.pageY - touch.pageY >= 55 ? "cancel" : "keep";
}

export function showVoiceHold(pttMode: boolean, chatVoice: boolean, inCall: boolean) {
  return pttMode && chatVoice && !inCall;
}

interface Recorder {
  available(): boolean;
  checkPermission(): Promise<boolean>;
  requestPermission(): Promise<string>;
  start(): Promise<boolean>;
  cancel(): void;
  stop(): Promise<{ audioBase64: string; durationMs: number; sampleRate: number }>;
  send(audio: string, sampleRate: number): Promise<string>;
  state(value: PttState): void;
}

type Capture = {
  hold: VoiceHold;
  demo: boolean;
  phase: "checking" | "starting" | "recording" | "stopping" | "sending";
  cancelled: boolean;
};

/** One native recorder shared across screens. A late start/stop must settle before
 * another press can own it. A permission check never owns the microphone. */
export function voiceNotes(io: Recorder) {
  let active: Capture | null = null;
  function valid(c: Capture) {
    return active === c && !c.cancelled && io.available();
  }
  function clear(c: Capture) {
    if (active !== c) return;
    active = null;
    io.state("idle");
  }
  function abort(hold?: VoiceHold) {
    const c = active;
    if (!c || (hold && c.hold !== hold) || c.cancelled) return;
    c.cancelled = true;
    if (c.phase === "recording" && !c.demo) io.cancel();
    // Native start/stop run on worker threads. Their finally blocks release the lock.
    if (c.phase !== "starting" && c.phase !== "stopping") clear(c);
  }
  async function begin(hold: VoiceHold, demo = false): Promise<string | null> {
    if (active) return "上一段语音还在处理，请稍后再试";
    if (!io.available()) return "连接恢复后再按住说话";
    const c: Capture = { hold, demo, phase: "checking", cancelled: false };
    active = c;
    if (demo) {
      c.phase = "recording";
      io.state("recording");
      return null;
    }
    try {
      const allowed = await io.checkPermission();
      if (!valid(c)) return null;
      if (!allowed) {
        // Releasing to answer the OS dialog must never arm a recording.
        clear(c);
        return await io.requestPermission();
      }
      c.phase = "starting";
      const started = await io.start();
      if (!valid(c)) return null;
      if (!started) return "无法启动录音";
      c.phase = "recording";
      io.state("recording");
      return null;
    } catch (e) {
      return valid(c) ? (e as Error).message || "无法启动录音" : null;
    } finally {
      if (c.phase === "starting") io.cancel();
      if (c.phase !== "recording") clear(c);
    }
  }
  async function finish(hold: VoiceHold): Promise<string | null> {
    const c = active;
    if (!c || c.hold !== hold || c.cancelled || c.phase === "stopping" || c.phase === "sending") return null;
    if (c.phase !== "recording" || !valid(c)) {
      abort(hold);
      return c.phase === "starting" ? "说话时间太短啦" : null;
    }
    c.phase = "stopping";
    io.state("transcribing");
    try {
      const rec = c.demo ? null : await io.stop();
      if (!valid(c)) return null;
      if (rec && (!rec.audioBase64 || !(rec.durationMs >= 350))) return "说话时间太短啦";
      c.phase = "sending";
      const text = await io.send(rec?.audioBase64 ?? "", rec?.sampleRate || 16_000);
      return valid(c) && !text.trim() ? "没听清你说什么，再说一遍试试" : null;
    } catch (e) {
      if (c.phase === "stopping") io.cancel();
      return valid(c) ? (e as Error).message || "语音发送失败" : null;
    } finally {
      clear(c);
    }
  }
  return { begin, abort, finish };
}
