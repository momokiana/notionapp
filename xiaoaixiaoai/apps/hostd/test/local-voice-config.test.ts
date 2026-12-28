import assert from "node:assert/strict";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { loadLocalVoiceConfig } from "../src/local-voice-config.ts";
import { RuntimeError, loadRuntimeSessions } from "../src/runtime-sessions.ts";

const base = {
  pythonBin: "fixture",
  gptSovitsDir: "fixture",
  sovitsWeightsPath: "unit.pth",
  gptWeightsPath: "unit.ckpt",
  refAudioPath: "fixture.wav",
  refText: "测试",
};
const mood = { refAudioPath: "mood.wav", refText: "示例", speed: 1.5, topK: 1, topP: 0.05, temperature: 2 };
const invalid = (e: unknown) => e instanceof RuntimeError && e.code === "bad_request";

test("local voice validates disabled profiles, sampling bounds and individual mood references", () => {
  const disabled = { ...base, enable: false };
  assert.equal(loadLocalVoiceConfig(disabled), undefined);
  for (const patch of [
    { unknown: true },
    { enable: 0 },
    { refAudioPath: null },
    { asrModel: [] },
    { puncModel: 1 },
    { tightenPauses: 1 },
    { idleTimeoutMs: -1 },
    { idleTimeoutMs: Infinity },
    { sampleSteps: 2.5 },
    { sampleSteps: 65 },
    { cfgRate: NaN },
    { cfgRate: 5.1 },
    { topK: 201 },
    { topP: 0 },
    { temperature: -1 },
    { fragmentInterval: 2.001 },
  ])
    assert.throws(() => loadLocalVoiceConfig({ ...disabled, ...patch }), invalid);
  for (const moodRefs of [
    [],
    null,
    { " ": mood },
    { ["a".repeat(33)]: mood },
    Object.fromEntries(Array.from({ length: 17 }, (_, i) => [i, mood])),
    { happy: { refText: "缺少参考音频路径" } },
    { happy: { ...mood, speed: 0.49 } },
    { happy: { ...mood, refLang: false } },
    { happy: { ...mood, topK: 1.5 } },
    { happy: { ...mood, topP: 1.01 } },
    { happy: { ...mood, temperature: NaN } },
    { happy: { ...mood, device: "not a mood option" } },
  ])
    assert.throws(() => loadLocalVoiceConfig({ ...disabled, moodRefs }), invalid);
});

test("a voice-only runtime preserves normalized settings and starts its fixture worker only on demand", async (t) => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "voice-config-")));
  const path = join(dir, "profile.json");
  const worker = join(dir, "fixture.mjs");
  const snapshot = join(dir, "sample.json");
  t.after(() => {
    for (const file of [path, worker, snapshot]) if (existsSync(file)) unlinkSync(file);
    rmdirSync(dir);
  });
  writeFileSync(
    worker,
    [
      'import {createInterface} from "node:readline";',
      'import {writeFileSync} from "node:fs";',
      "const {sampleSteps,cfgRate,topK,topP,temperature,fragmentInterval,tightenPauses,moodRefs} = JSON.parse(process.env.LOCAL_VOICE_CONFIG_JSON);",
      'writeFileSync(new URL("./sample.json", import.meta.url),JSON.stringify({sampleSteps,cfgRate,topK,topP,temperature,fragmentInterval,tightenPauses,moodRefs}));',
      'console.log(JSON.stringify({type:"ready"}));',
      'createInterface({input:process.stdin}).on("line",line=>{ const {id,cmd}=JSON.parse(line); console.log(JSON.stringify({id,ok:cmd==="warmup"})); });',
    ].join("\n"),
  );
  const sampling = {
    sampleSteps: 64,
    cfgRate: 0,
    topK: 200,
    topP: 1,
    temperature: 0.05,
    fragmentInterval: 0,
    tightenPauses: false,
  };
  const profile = {
    viewerId: "voice-viewer",
    localVoice: { ...base, ...sampling, pythonBin: worker, moodRefs: { " Calm ": mood } },
  };
  writeFileSync(path, JSON.stringify(profile), { mode: 0o600 });
  const runtime = loadRuntimeSessions(path)!;
  try {
    assert.equal(runtime.localVoice?.enabled, true);
    assert.equal(existsSync(snapshot), false);
    assert.deepEqual(await runtime.localVoice?.warmup(), { ready: true });
    assert.deepEqual(JSON.parse(readFileSync(snapshot, "utf8")), { ...sampling, moodRefs: { calm: mood } });
  } finally {
    runtime.close();
  }
  assert.equal(runtime.localVoice?.enabled, false);
  writeFileSync(path, JSON.stringify({ ...profile, localVoice: { ...profile.localVoice, enable: false } }));
  assert.throws(() => loadRuntimeSessions(path), invalid);
});
