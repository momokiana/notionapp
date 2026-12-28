import { LocalVoiceBridge, type LocalVoiceMoodRef, type LocalVoiceOptions } from "./local-voice.ts";
import { INVALID } from "./runtime-errors.ts";
import { exact } from "./runtime-input.ts";

function optFinite(v: unknown, min: number, max: number, int = false): v is number | undefined {
  if (v === undefined) return true;
  if (typeof v !== "number" || !Number.isFinite(v) || v < min || v > max) return false;
  return !int || Number.isInteger(v);
}

function parseMoodRefs(raw: unknown): Record<string, LocalVoiceMoodRef> {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) throw INVALID();
  const entries = Object.entries(raw as Record<string, unknown>);
  if (entries.length > 16) throw INVALID();
  const out: Record<string, LocalVoiceMoodRef> = {};
  for (const [mood, val] of entries) {
    const key = mood.trim().toLowerCase();
    if (!key || key.length > 32) throw INVALID();
    const r = exact(val, ["refAudioPath", "refText", "refLang", "speed", "topK", "topP", "temperature"]);
    if (
      typeof r.refAudioPath !== "string" ||
      typeof r.refText !== "string" ||
      (r.refLang !== undefined && typeof r.refLang !== "string") ||
      !optFinite(r.speed, 0.5, 1.5) ||
      !optFinite(r.topK, 1, 200, true) ||
      !optFinite(r.topP, 0.05, 1) ||
      !optFinite(r.temperature, 0.05, 2)
    ) {
      throw INVALID();
    }
    out[key] = {
      refAudioPath: r.refAudioPath,
      refText: r.refText,
      ...(typeof r.refLang === "string" ? { refLang: r.refLang } : {}),
      ...(typeof r.speed === "number" ? { speed: r.speed } : {}),
      ...(typeof r.topK === "number" ? { topK: r.topK } : {}),
      ...(typeof r.topP === "number" ? { topP: r.topP } : {}),
      ...(typeof r.temperature === "number" ? { temperature: r.temperature } : {}),
    };
  }
  return out;
}

/** Validate all options, including disabled profiles, before constructing the lazy bridge. */
export function loadLocalVoiceConfig(raw: unknown): LocalVoiceBridge | undefined {
  const lv = exact(raw, [
    "pythonBin",
    "gptSovitsDir",
    "sovitsWeightsPath",
    "gptWeightsPath",
    "refAudioPath",
    "refText",
    "refLang",
    "textLang",
    "idleTimeoutMs",
    "ttsVersion",
    "sampleSteps",
    "cfgRate",
    "topK",
    "topP",
    "temperature",
    "textSplitMethod",
    "fragmentInterval",
    "tightenPauses",
    "moodRefs",
    "device",
    "workerScript",
    "enable",
    "asrModel",
    "vadModel",
    "puncModel",
  ]);
  const optStr = (v: unknown) => v === undefined || typeof v === "string";
  if (
    typeof lv.pythonBin !== "string" ||
    typeof lv.gptSovitsDir !== "string" ||
    typeof lv.sovitsWeightsPath !== "string" ||
    typeof lv.gptWeightsPath !== "string" ||
    typeof lv.refAudioPath !== "string" ||
    typeof lv.refText !== "string" ||
    !optStr(lv.refLang) ||
    !optStr(lv.textLang) ||
    !optStr(lv.ttsVersion) ||
    !optStr(lv.textSplitMethod) ||
    !optStr(lv.device) ||
    !optStr(lv.workerScript) ||
    !optStr(lv.asrModel) ||
    !optStr(lv.vadModel) ||
    !optStr(lv.puncModel) ||
    (lv.enable !== undefined && typeof lv.enable !== "boolean") ||
    (lv.tightenPauses !== undefined && typeof lv.tightenPauses !== "boolean") ||
    !optFinite(lv.sampleSteps, 1, 64, true) ||
    !optFinite(lv.cfgRate, 0, 5) ||
    !optFinite(lv.topK, 1, 200, true) ||
    !optFinite(lv.topP, 0.05, 1) ||
    !optFinite(lv.temperature, 0.05, 2) ||
    !optFinite(lv.fragmentInterval, 0, 2) ||
    (lv.idleTimeoutMs !== undefined &&
      (typeof lv.idleTimeoutMs !== "number" || !Number.isFinite(lv.idleTimeoutMs) || lv.idleTimeoutMs < 0))
  ) {
    throw INVALID();
  }
  const moodRefs = lv.moodRefs !== undefined ? parseMoodRefs(lv.moodRefs) : undefined;
  if (lv.enable === false) return undefined;
  const voiceOpts: LocalVoiceOptions = {
    pythonBin: lv.pythonBin,
    gptSovitsDir: lv.gptSovitsDir,
    sovitsWeightsPath: lv.sovitsWeightsPath,
    gptWeightsPath: lv.gptWeightsPath,
    refAudioPath: lv.refAudioPath,
    refText: lv.refText,
    ...(typeof lv.refLang === "string" ? { refLang: lv.refLang } : {}),
    ...(typeof lv.textLang === "string" ? { textLang: lv.textLang } : {}),
    ...(typeof lv.ttsVersion === "string" ? { ttsVersion: lv.ttsVersion } : {}),
    ...(typeof lv.sampleSteps === "number" ? { sampleSteps: lv.sampleSteps } : {}),
    ...(typeof lv.cfgRate === "number" ? { cfgRate: lv.cfgRate } : {}),
    ...(typeof lv.topK === "number" ? { topK: lv.topK } : {}),
    ...(typeof lv.topP === "number" ? { topP: lv.topP } : {}),
    ...(typeof lv.temperature === "number" ? { temperature: lv.temperature } : {}),
    ...(typeof lv.textSplitMethod === "string" ? { textSplitMethod: lv.textSplitMethod } : {}),
    ...(typeof lv.fragmentInterval === "number" ? { fragmentInterval: lv.fragmentInterval } : {}),
    ...(typeof lv.tightenPauses === "boolean" ? { tightenPauses: lv.tightenPauses } : {}),
    ...(moodRefs ? { moodRefs } : {}),
    ...(typeof lv.device === "string" ? { device: lv.device } : {}),
    ...(typeof lv.idleTimeoutMs === "number" ? { idleTimeoutMs: lv.idleTimeoutMs } : {}),
    ...(typeof lv.workerScript === "string" ? { workerScript: lv.workerScript } : {}),
    ...(typeof lv.asrModel === "string" ? { asrModel: lv.asrModel } : {}),
    ...(typeof lv.vadModel === "string" ? { vadModel: lv.vadModel } : {}),
    ...(typeof lv.puncModel === "string" ? { puncModel: lv.puncModel } : {}),
    enable: true,
  };
  return new LocalVoiceBridge(voiceOpts);
}
