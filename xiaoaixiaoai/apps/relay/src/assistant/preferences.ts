import type {
  AssistantConfirm,
  AssistantPersonaConfig,
  AssistantReplyMode,
  AssistantSettings,
  PersonaPresetSummary,
} from "@xiaoaixiaoai/protocol";
import type { Store } from "../store.ts";
import type { EventInput } from "../eventlog.ts";
import { DEFAULT_ASSISTANT_NAME, PERSONA_PRESETS, buildDefaultServerPersona, sanitizePersonaPatch } from "./persona.ts";
import type { AssistantHost, AssistantOptions } from "./assistant-ports.ts";
import { currentPresetText } from "./persona.ts";

const SETTING_REPLY_MODE = "assistant.replyMode";
const SETTING_PROFILE = "assistant.profile";

interface Ports {
  now: () => number;
  event: (e: EventInput) => void;
  opts: Pick<AssistantOptions, "name" | "persona" | "chatVoice" | "confirm">;
  store: Pick<Store, "getSetting" | "putSetting">;
  host: Pick<AssistantHost, "toViewers">;
  refreshVoice: () => void;
  stopChatSpeech: (release: boolean) => void;
}

export class Preferences {
  private readonly ports: Ports;
  constructor(ports: Ports) {
    this.ports = ports;
  }

  confirmMode(): AssistantConfirm {
    const saved = this.ports.store.getSetting<AssistantConfirm>("assistantSendPolicy");
    return saved === "always" || saved === "explicit" ? saved : this.defaultConfirm();
  }

  /** Normal chat reply mode: voice (dual-track) by default when local chatVoice is enabled on the relay. */
  replyMode(): AssistantReplyMode {
    if (!this.ports.opts.chatVoice) return "text";
    const saved = this.ports.store.getSetting<AssistantReplyMode>(SETTING_REPLY_MODE);
    return saved === "voice" || saved === "text" ? saved : "voice";
  }

  settings(): AssistantSettings {
    return this.ports.opts.chatVoice
      ? { name: this.name, confirm: this.confirmMode(), replyMode: this.replyMode() }
      : { name: this.name, confirm: this.confirmMode() };
  }

  get name(): string {
    return this.profile().name || DEFAULT_ASSISTANT_NAME;
  }

  get persona(): string | undefined {
    const p = this.profile().personaText.trim();
    return p || undefined;
  }

  get userCall(): string | undefined {
    const c = this.profile().userCall.trim();
    return c || undefined;
  }

  presets(): PersonaPresetSummary[] {
    return [...PERSONA_PRESETS];
  }

  profile(): AssistantPersonaConfig {
    const fallback = buildDefaultServerPersona({ name: this.ports.opts.name, persona: this.ports.opts.persona });
    const saved = this.ports.store.getSetting<Partial<AssistantPersonaConfig>>(SETTING_PROFILE);
    if (!saved || typeof saved !== "object") return fallback;
    return {
      name: typeof saved.name === "string" && saved.name.trim() ? saved.name.trim() : fallback.name,
      userCall: typeof saved.userCall === "string" ? saved.userCall : fallback.userCall,
      presetId: typeof saved.presetId === "string" && saved.presetId.trim() ? saved.presetId.trim() : fallback.presetId,
      personaText:
        typeof saved.personaText === "string"
          ? saved.presetId === "wuthering_aemeath"
            ? currentPresetText(saved.personaText)
            : saved.personaText
          : fallback.personaText,
      autoMemory: typeof saved.autoMemory === "boolean" ? saved.autoMemory : fallback.autoMemory,
      updatedAt: typeof saved.updatedAt === "number" ? saved.updatedAt : fallback.updatedAt,
    };
  }

  setProfile(patch: Record<string, unknown>, by: string): AssistantPersonaConfig {
    const next = sanitizePersonaPatch(this.profile(), patch, this.ports.now());
    this.ports.store.putSetting(SETTING_PROFILE, next);
    this.ports.event({
      kind: "settings",
      msg: `profile updated (name=${next.name}, userCall=${next.userCall || "你"}, preset=${next.presetId}, autoMemory=${next.autoMemory}) by ${by}`,
    });
    this.ports.host.toViewers({ type: "assistant_profile", profile: next });
    this.ports.host.toViewers({ type: "assistant_reset" });
    this.ports.refreshVoice();
    return next;
  }

  defaultConfirm(): AssistantConfirm { return this.ports.opts.confirm === "always" ? "always" : "explicit"; }
  setConfirm(confirm: AssistantConfirm, _by: string): AssistantSettings {
    if (confirm !== "always" && confirm !== "explicit") throw new Error("请选择明确委托时直接发送或逐条确认。");
    this.ports.store.putSetting("assistantSendPolicy", confirm);
    this.ports.host.toViewers({ type: "assistant_reset" });
    return this.settings();
  }

  setReplyMode(mode: AssistantReplyMode, by: string): AssistantSettings {
    const before = this.replyMode();
    this.ports.store.putSetting(SETTING_REPLY_MODE, mode);
    if (mode === "text") this.ports.stopChatSpeech(true);
    if (before !== mode) {
      this.ports.event({ kind: "settings", msg: `reply mode: ${before} -> ${mode} (by ${by})` });
      this.ports.host.toViewers({ type: "assistant_reset" });
    }
    return this.settings();
  }

  async invoke(name: string, input: Record<string, unknown>): Promise<{ out: string; step?: string }> {
    switch (name) {
      case "set_reply_mode": {
        if (!this.ports.opts.chatVoice) throw new Error("当前服务器未开启本地语音双轨播报");
        if (input.mode !== "voice" && input.mode !== "text") throw new Error("mode 需要是 voice 或 text");
        const s = this.setReplyMode(input.mode, "assistant");
        return {
          out:
            s.replyMode === "voice"
              ? "已切换为语音加文字双轨模式：从现在这条回复开始都会一边出文字一边用语音说。"
              : "已切换为纯文字模式：从现在开始只发文字气泡，不再语音播报。",
          step: s.replyMode === "voice" ? "切到了语音回复" : "切到了纯文字回复",
        };
      }
      default:
        throw new Error("未知工具。");
    }
  }
}
