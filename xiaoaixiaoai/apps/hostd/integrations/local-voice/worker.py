#!/usr/bin/env python3
"""NDJSON stdio worker for local FunASR + GPT-SoVITS voice (single-threaded for Windows C-extension stability)."""
from __future__ import annotations

import base64
import json
import math
import os
import re
import sys

# Redirect library prints/warnings from Python stdout to stderr while keeping protocol stdout isolated.
_proto_out = sys.stdout
sys.stdout = sys.stderr


def emit(payload: dict) -> None:
    _proto_out.write(json.dumps(payload, ensure_ascii=False) + "\n")
    _proto_out.flush()


CONFIG = json.loads(os.environ.get("LOCAL_VOICE_CONFIG_JSON", "{}") or "{}")
CHUNK_BYTES = 15360
TARGET_OUT_RATE = 48000
TARGET_ASR_RATE = 16000

_cancelled_ids: set[str] = set()
_asr_model = None
_tts_engine = None
_tts_version = "v2ProPlus"
_jit_warmed = False
_resample_poly = None
_np = None


def _install_short_opener_guard(engine: object) -> None:
    """Keep upstream's <4-char '.' prefix only for short standalone lines, avoiding onset gasps on '太好了，...'."""
    tp = getattr(engine, "text_preprocessor", None)
    orig = getattr(tp, "pre_seg_text", None)
    if not callable(orig):
        return

    def wrapped(text: str, lang: str, text_split_method: str):
        items = orig(text, lang, text_split_method)
        stripped = str(text or "").lstrip()
        raw_len = len(re.sub(r"[^\w\u4e00-\u9fff]", "", stripped))
        if raw_len >= 4 and isinstance(items, list) and items and not stripped.startswith(("。", ".")):
            if items[0] in ("。", "."):
                items = items[1:]
            elif isinstance(items[0], str) and items[0].startswith(("。", ".")):
                items = [items[0][1:], *items[1:]]
        return items

    tp.pre_seg_text = wrapped  # type: ignore[attr-defined]


def _ensure_models() -> None:
    global _asr_model, _tts_engine, _tts_version, _resample_poly, _np
    if _asr_model is not None and _tts_engine is not None:
        return

    import numpy as np
    from scipy.signal import resample_poly

    _np = np
    _resample_poly = resample_poly

    gpt_dir = str(CONFIG.get("gptSovitsDir") or "")
    if not gpt_dir or not os.path.isdir(gpt_dir):
        raise RuntimeError(f"Invalid gptSovitsDir: {gpt_dir}")
    sovits_weights = str(CONFIG.get("sovitsWeightsPath") or "")
    gpt_weights = str(CONFIG.get("gptWeightsPath") or "")
    ref_audio = str(CONFIG.get("refAudioPath") or "")
    if not os.path.isfile(sovits_weights):
        raise RuntimeError(f"Missing sovitsWeightsPath: {sovits_weights}")
    if not os.path.isfile(gpt_weights):
        raise RuntimeError(f"Missing gptWeightsPath: {gpt_weights}")
    if not os.path.isfile(ref_audio):
        raise RuntimeError(f"Missing refAudioPath: {ref_audio}")

    device = str(CONFIG.get("device") or "cuda")
    is_half = device != "cpu"
    os.environ.setdefault("is_half", "True" if is_half else "False")

    if _asr_model is None:
        from funasr import AutoModel

        def find_asr_dir(subdir: str) -> str | None:
            cand = os.path.join(gpt_dir, "tools", "asr", "models", subdir)
            if os.path.isdir(cand):
                return cand
            parent = os.path.dirname(os.path.normpath(gpt_dir))
            if os.path.isdir(parent):
                for name in sorted(os.listdir(parent)):
                    sib = os.path.join(parent, name, "tools", "asr", "models", subdir)
                    if os.path.isdir(sib):
                        return sib
            return None

        asr_model = CONFIG.get("asrModel") or find_asr_dir("speech_paraformer-large_asr_nat-zh-cn-16k-common-vocab8404-pytorch") or "paraformer-zh"
        vad_model = CONFIG.get("vadModel") or find_asr_dir("speech_fsmn_vad_zh-cn-16k-common-pytorch")
        punc_model = CONFIG.get("puncModel") or find_asr_dir("punc_ct-transformer_zh-cn-common-vocab272727-pytorch")

        kwargs: dict = {
            "model": asr_model,
            "disable_update": True,
            "disable_pbar": True,
            "device": device,
        }
        if vad_model:
            kwargs["vad_model"] = vad_model
        if punc_model:
            kwargs["punc_model"] = punc_model
        _asr_model = AutoModel(**kwargs)

    if _tts_engine is None:
        os.chdir(gpt_dir)
        inner_dir = os.path.join(gpt_dir, "GPT_SoVITS")
        if gpt_dir not in sys.path:
            sys.path.insert(0, gpt_dir)
        if inner_dir not in sys.path:
            sys.path.insert(0, inner_dir)

        from GPT_SoVITS.TTS_infer_pack.TTS import TTS, TTS_Config

        tts_version = str(CONFIG.get("ttsVersion") or "v2ProPlus").strip() or "v2ProPlus"
        hubert_dir = os.path.join(inner_dir, "pretrained_models", "chinese-hubert-base")
        bert_dir = os.path.join(inner_dir, "pretrained_models", "chinese-roberta-wwm-ext-large")
        tts_cfg = TTS_Config({
            "custom": {
                "device": device,
                "is_half": is_half,
                "version": tts_version,
                "t2s_weights_path": gpt_weights,
                "vits_weights_path": sovits_weights,
                "cnhuhbert_base_path": hubert_dir,
                "bert_base_path": bert_dir,
            }
        })
        engine = TTS(tts_cfg)
        _install_short_opener_guard(engine)
        engine.set_ref_audio(ref_audio)
        _tts_version = tts_version
        _tts_engine = engine


def _handle_transcribe(msg: dict) -> dict:
    msg_id = msg.get("id")
    request_id = str(msg.get("requestId") or "")
    if request_id and request_id in _cancelled_ids:
        _cancelled_ids.discard(request_id)
        return {"id": msg_id, "ok": True, "text": "", "cancelled": True}

    raw_b64 = msg.get("audioBase64") or ""
    sample_rate = int(msg.get("sampleRate") or TARGET_ASR_RATE)
    pcm_bytes = base64.b64decode(raw_b64) if raw_b64 else b""
    if len(pcm_bytes) < 2:
        return {"id": msg_id, "ok": True, "text": ""}

    _ensure_models()
    assert _np is not None and _resample_poly is not None and _asr_model is not None

    audio_f32 = _np.frombuffer(pcm_bytes, dtype="<i2").astype(_np.float32) / 32768.0
    if sample_rate != TARGET_ASR_RATE and sample_rate > 0:
        g = math.gcd(TARGET_ASR_RATE, sample_rate)
        audio_f32 = _resample_poly(audio_f32, TARGET_ASR_RATE // g, sample_rate // g).astype(_np.float32)
    if audio_f32.shape[0] < 1600:
        return {"id": msg_id, "ok": True, "text": ""}

    res = _asr_model.generate(input=audio_f32, batch_size_s=300)
    raw_text = ""
    if isinstance(res, list) and res and isinstance(res[0], dict):
        raw_text = str(res[0].get("text") or "").strip()
    clean_text = re.sub(r"\s+", " ", raw_text).strip()
    if not clean_text or not re.search(r"[\w\u4e00-\u9fff]", clean_text):
        return {"id": msg_id, "ok": True, "text": ""}
    return {"id": msg_id, "ok": True, "text": clean_text}


def _cfg_int(value: object, default: int, lo: int, hi: int) -> int:
    try:
        n = int(value)  # type: ignore[arg-type]
        return max(lo, min(hi, n))
    except (TypeError, ValueError):
        return default


def _cfg_float(value: object, default: float, lo: float, hi: float) -> float:
    try:
        n = float(value)  # type: ignore[arg-type]
        if math.isnan(n) or math.isinf(n):
            return default
        return max(lo, min(hi, n))
    except (TypeError, ValueError):
        return default


def _resolve_ref_profile(mood: str, base_speed: float) -> tuple[str, str, str, float, int, float, float]:
    ref_audio = str(CONFIG.get("refAudioPath") or "")
    ref_text = str(CONFIG.get("refText") or "")
    ref_lang = str(CONFIG.get("refLang") or "zh")
    top_k = _cfg_int(CONFIG.get("topK"), 20, 1, 200)
    top_p = _cfg_float(CONFIG.get("topP"), 0.8, 0.05, 1.0)
    temperature = _cfg_float(CONFIG.get("temperature"), 0.8, 0.05, 2.0)
    speed = _cfg_float(base_speed, 1.0, 0.5, 1.5)

    mood_refs = CONFIG.get("moodRefs")
    if mood and isinstance(mood_refs, dict):
        entry = mood_refs.get(mood) or mood_refs.get(mood.lower())
        if isinstance(entry, dict):
            cand_audio = str(entry.get("refAudioPath") or "")
            cand_text = str(entry.get("refText") or "").strip()
            if cand_audio and cand_text and os.path.isfile(cand_audio):
                ref_audio = cand_audio
                ref_text = cand_text
                if entry.get("refLang"):
                    ref_lang = str(entry["refLang"])
                if entry.get("topK") is not None:
                    top_k = _cfg_int(entry["topK"], top_k, 1, 200)
                if entry.get("topP") is not None:
                    top_p = _cfg_float(entry["topP"], top_p, 0.05, 1.0)
                if entry.get("temperature") is not None:
                    temperature = _cfg_float(entry["temperature"], temperature, 0.05, 2.0)
                if entry.get("speed") is not None:
                    speed = _cfg_float(speed * _cfg_float(entry["speed"], 1.0, 0.5, 1.5), 1.0, 0.5, 1.5)

    return ref_audio, ref_text, ref_lang, speed, top_k, top_p, temperature


def _tighten_pauses(wave, sr: int):
    """Trim only abnormal dead silence while preserving soft breath onsets and natural cadence."""
    assert _np is not None
    if sr <= 0 or wave.shape[0] < int(0.6 * sr):
        return wave

    frame = max(1, round(sr * 0.02))
    rms = _np.array([
        float(_np.sqrt(_np.mean(wave[i : i + frame] ** 2)))
        for i in range(0, wave.shape[0], frame)
    ])
    # Use a low true-silence threshold so soft consonant/breath onsets are never clipped.
    quiet = rms < 0.0025
    if _np.all(quiet) or not _np.any(quiet):
        return wave

    edges = _np.diff(_np.r_[False, quiet, False].astype(_np.int8))
    starts = _np.flatnonzero(edges == 1)
    ends = _np.flatnonzero(edges == -1)

    cuts: list[tuple[int, int]] = []
    for s_idx, e_idx in zip(starts, ends):
        start = int(s_idx * frame)
        end = min(int(e_idx * frame), wave.shape[0])
        dur = (end - start) / sr
        if start == 0:
            if dur > 0.14:
                cut_end = max(0, end - round(0.09 * sr))
                if cut_end > 0:
                    cuts.append((0, cut_end))
        elif end == wave.shape[0]:
            if dur > 0.18:
                cut_start = min(end, start + round(0.12 * sr))
                if end > cut_start:
                    cuts.append((cut_start, end))
        elif dur >= 0.45:
            keep_half = round(0.11 * sr)
            cut_start = start + keep_half
            cut_end = end - keep_half
            if cut_end > cut_start:
                cuts.append((cut_start, cut_end))

    if cuts:
        segments = []
        cursor = 0
        for cs, ce in cuts:
            if cs > cursor:
                segments.append(wave[cursor:cs])
            cursor = ce
        if cursor < wave.shape[0]:
            segments.append(wave[cursor:])

        if segments:
            xfade = round(0.004 * sr)
            out = segments[0]
            for seg in segments[1:]:
                if xfade > 0 and out.shape[0] > xfade and seg.shape[0] > xfade:
                    fade_out = _np.linspace(1.0, 0.0, xfade, dtype=_np.float32)
                    fade_in = 1.0 - fade_out
                    mid = out[-xfade:] * fade_out + seg[:xfade] * fade_in
                    out = _np.concatenate([out[:-xfade], mid, seg[xfade:]])
                else:
                    out = _np.concatenate([out, seg])
            if out.shape[0] >= int(0.12 * sr):
                wave = out

    edge_fade = min(round(0.002 * sr), wave.shape[0] // 4)
    if edge_fade > 1:
        ramp = _np.linspace(0.0, 1.0, edge_fade, dtype=_np.float32)
        wave = wave.copy()
        wave[:edge_fade] *= ramp
        wave[-edge_fade:] *= ramp[::-1]
    return wave


def _run_tts_wave(text: str, base_speed: float, mood: str) -> tuple[int, object]:
    assert _np is not None and _tts_engine is not None
    ref_audio, ref_text, ref_lang, speed, top_k, top_p, temperature = _resolve_ref_profile(mood, base_speed)
    text_lang = str(CONFIG.get("textLang") or "zh")
    split_method = str(CONFIG.get("textSplitMethod") or "cut0")
    frag_interval = _cfg_float(CONFIG.get("fragmentInterval"), 0.0, 0.0, 2.0)
    is_v5 = _tts_version.startswith("v5")
    uses_flow = _tts_version in ("v3", "v4") or is_v5
    single_clause = split_method == "cut0"

    req: dict = {
        "text": text,
        "text_lang": text_lang,
        "ref_audio_path": ref_audio,
        "prompt_text": ref_text,
        "prompt_lang": ref_lang,
        "top_k": top_k,
        "top_p": top_p,
        "temperature": temperature,
        "text_split_method": split_method,
        "batch_size": 1,
        "speed_factor": speed,
        "parallel_infer": not single_clause,
        "split_bucket": not single_clause,
        "return_fragment": False,
        "streaming_mode": False,
        "fragment_interval": frag_interval,
    }
    if uses_flow:
        default_steps = 4 if _tts_version == "v5turbo" else 16
        req["sample_steps"] = _cfg_int(CONFIG.get("sampleSteps"), default_steps, 1, 64)
        req["use_flash_attention"] = False
    if is_v5:
        req["cfg_rate"] = _cfg_float(CONFIG.get("cfgRate"), 0.0 if _tts_version == "v5turbo" else 1.3, 0.0, 5.0)
        req["use_cuda_graph"] = False

    parts = []
    source_sr = 48000 if (_tts_version == "v4" or is_v5) else 32000
    for sr, chunk in _tts_engine.run(req):
        source_sr = int(sr)
        arr = _np.asarray(chunk).reshape(-1)
        if arr.size == 0:
            continue
        if _np.issubdtype(arr.dtype, _np.integer):
            arr = arr.astype(_np.float32) / 32768.0
        else:
            arr = arr.astype(_np.float32)
        parts.append(arr)

    if not parts:
        return source_sr, None
    return source_sr, _np.concatenate(parts)


def _warmup_tts_jit() -> None:
    global _jit_warmed
    if _jit_warmed:
        return
    _jit_warmed = True
    try:
        _run_tts_wave("你好。", 1.0, "")
    except Exception:
        pass


def _handle_synthesize(msg: dict) -> dict:
    global _jit_warmed
    msg_id = msg.get("id")
    request_id = str(msg.get("requestId") or "")
    text = re.sub(r"\s+", " ", str(msg.get("text") or "")).strip()
    speed = _cfg_float(msg.get("speed"), 1.0, 0.5, 1.5)
    mood = str(msg.get("mood") or "").strip().lower()

    if request_id and request_id in _cancelled_ids:
        _cancelled_ids.discard(request_id)
        return {"id": msg_id, "ok": True, "sampleRate": TARGET_OUT_RATE, "chunksBase64": [], "cancelled": True}
    if not text or not re.search(r"[\w\u4e00-\u9fff]", text):
        return {"id": msg_id, "ok": True, "sampleRate": TARGET_OUT_RATE, "chunksBase64": []}

    _ensure_models()
    assert _np is not None and _resample_poly is not None and _tts_engine is not None

    source_sr, wave = _run_tts_wave(text, speed, mood)
    _jit_warmed = True
    if wave is None:
        return {"id": msg_id, "ok": True, "sampleRate": TARGET_OUT_RATE, "chunksBase64": []}

    if CONFIG.get("tightenPauses", True) is not False:
        wave = _tighten_pauses(wave, source_sr)

    if source_sr != TARGET_OUT_RATE and source_sr > 0:
        g = math.gcd(TARGET_OUT_RATE, source_sr)
        wave = _resample_poly(wave, TARGET_OUT_RATE // g, source_sr // g).astype(_np.float32)

    pcm16 = _np.clip(_np.round(wave * 32767.0), -32768, 32767).astype("<i2").tobytes()
    chunks = [
        base64.b64encode(pcm16[i : i + CHUNK_BYTES]).decode("ascii")
        for i in range(0, len(pcm16), CHUNK_BYTES)
    ]
    return {"id": msg_id, "ok": True, "sampleRate": TARGET_OUT_RATE, "chunksBase64": chunks}


def main() -> None:
    emit({"type": "ready"})

    while True:
        raw = sys.stdin.buffer.readline()
        if not raw:
            return
        line = raw.decode("utf-8", errors="replace").strip()
        if not line:
            continue
        try:
            msg = json.loads(line)
        except Exception:
            continue
        if not isinstance(msg, dict):
            continue
        msg_id = msg.get("id")
        cmd = msg.get("cmd")
        req_id = msg.get("requestId")
        try:
            if cmd == "cancel":
                if isinstance(req_id, str) and req_id:
                    _cancelled_ids.add(req_id)
                emit({"id": msg_id, "ok": True, "cancelled": True})
            elif cmd == "warmup":
                _ensure_models()
                _warmup_tts_jit()
                emit({"id": msg_id, "ok": True, "ready": True})
            elif cmd == "transcribe":
                emit(_handle_transcribe(msg))
            elif cmd == "synthesize":
                emit(_handle_synthesize(msg))
            else:
                emit({"id": msg_id, "ok": False, "error": f"unknown cmd: {cmd}"})
        except Exception as err:
            emit({"id": msg_id, "ok": False, "error": str(err)})
        finally:
            if cmd != "cancel" and isinstance(req_id, str) and req_id:
                _cancelled_ids.discard(req_id)


if __name__ == "__main__":
    main()
