/**
 * Runtime text-model & provider overrides persisted in SQLite (`settings` table).
 * Env / POCKET_CONFIG targets are the defaults until explicitly overridden. Console changes
 * apply immediately via `Assistant.setModelRuntime()` without restarting the
 * relay, and can be reverted cleanly with `reset()`. API keys are never returned
 * in full to clients—only masked tails (`…xxxx`).
 */
import type { Store } from "../store.ts";
import { record } from "./model-protocol.ts";
import type { AuthStyle, GptLoginTarget, HttpLlmTarget, LlmProvider, LlmTarget } from "./llm.ts";
import { TEXT_PRESETS } from "./providers.ts";

const SETTING_MODELS = "assistant.models.override";
const RESERVED_IDS = new Set(["assistant", "voice", "moss", "admin", "public", "trust", "port", "host", "db", "config", "gpt-login"]);

export interface StoredProviderOverride {
  label?: string;
  protocol: "anthropic" | "openai";
  baseUrl: string;
  apiKey?: string;
  auth?: AuthStyle;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
}

export interface ModelOrderItem {
  provider: string;
  model: string;
}

interface StoredModelOverride {
  rev: number;
  updatedAt: number;
  updatedBy: string;
  providers: Record<string, StoredProviderOverride>;
  order?: ModelOrderItem[];
}

export interface ProviderSummary {
  id: string;
  label: string;
  protocol: "anthropic" | "openai" | "pi-openai-oauth";
  baseUrl: string;
  maskedKey: string;
  hasKey: boolean;
  source: "server" | "console" | "preset";
  overridden: boolean;
  readOnly: boolean;
  auth?: AuthStyle;
  maxTokensField?: "max_tokens" | "max_completion_tokens";
}

export interface ModelConfigView {
  modified: boolean;
  rev: number;
  updatedAt: number | null;
  updatedBy: string | null;
  providers: ProviderSummary[];
  order: Array<{
    index: number;
    provider: string;
    model: string;
    protocol: string;
    endpointHost: string;
    isPrimary: boolean;
  }>;
  presets: Array<{ id: string; label: string; protocol: "anthropic" | "openai"; baseUrl: string }>;
}

type ServerProviderEntry =
  | {
      kind: "http";
      id: string;
      protocol: "anthropic" | "openai";
      baseUrl: string;
      apiKey?: string;
      auth?: AuthStyle;
      headers?: Record<string, string>;
      maxTokensField?: "max_tokens" | "max_completion_tokens";
      extraBody?: Record<string, unknown>;
    }
  | {
      kind: "oauth";
      id: string;
      target: Omit<GptLoginTarget, "model">;
    };

function maskSecret(key: string | undefined): string {
  const k = (key ?? "").trim();
  if (!k) return "";
  if (k.length <= 4) return "••••";
  return `…${k.slice(-4)}`;
}

function validUrl(u: string): string {
  const trimmed = u.trim().replace(/\/+$/, "");
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("Base URL 格式不正确");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("Base URL 只支持 http:// 或 https://");
  }
  return trimmed;
}

function hostOf(u: string): string {
  try {
    return new URL(u).host;
  } catch {
    return "";
  }
}

export class ModelConfigService {
  private store: Store;
  private serverTargets: LlmTarget[];
  private serverProviders = new Map<string, ServerProviderEntry>();
  private now: () => number;

  constructor(
    store: Store,
    serverTargets: LlmTarget[] = [],
    extraProviders: LlmProvider[] = [],
    now: () => number = () => Date.now(),
  ) {
    this.store = store;
    this.serverTargets = [...serverTargets];
    this.now = now;
    const register = (p: LlmProvider) => {
      if (this.serverProviders.has(p.provider)) return;
      if (p.protocol === "pi-openai-oauth") {
        this.serverProviders.set(p.provider, {
          kind: "oauth",
          id: p.provider,
          target: { ...p },
        });
      } else {
        this.serverProviders.set(p.provider, {
          kind: "http",
          id: p.provider,
          protocol: p.protocol,
          baseUrl: p.baseUrl,
          apiKey: p.apiKey,
          auth: p.auth,
          headers: p.headers ? { ...p.headers } : undefined,
          maxTokensField: p.maxTokensField,
          extraBody: p.extraBody ? { ...p.extraBody } : undefined,
        });
      }
    };
    for (const t of serverTargets) register(t);
    for (const p of extraProviders) register(p);
  }

  private loadSaved(): StoredModelOverride | null {
    const raw = this.store.getSetting<Partial<StoredModelOverride>>(SETTING_MODELS);
    if (raw == null) return null;
    if (!record(raw)) return { rev: 0, updatedAt: 0, updatedBy: "", providers: {}, order: [] };
    return {
      rev: typeof raw.rev === "number" ? raw.rev : 1,
      updatedAt: typeof raw.updatedAt === "number" ? raw.updatedAt : this.now(),
      updatedBy: typeof raw.updatedBy === "string" ? raw.updatedBy : "admin",
      providers: record(raw.providers) ? raw.providers : {},
      order: raw.order === undefined ? undefined : Array.isArray(raw.order) ? raw.order : [],
    };
  }

  private save(next: StoredModelOverride): void {
    this.store.putSetting(SETTING_MODELS, next);
  }

  private resolveProvider(id: string, saved: StoredModelOverride | null): ServerProviderEntry | null {
    const srv = this.serverProviders.get(id);
    if (srv?.kind === "oauth") return srv;
    if (!saved || !Object.hasOwn(saved.providers, id)) return srv ?? null;
    const ov = saved.providers[id];
    if (!ov || (ov.protocol !== "openai" && ov.protocol !== "anthropic") || typeof ov.baseUrl !== "string") return null;
    // An override may change endpoint. Never borrow a key or private headers intended for another recipient.
    const same = srv?.baseUrl.replace(/\/+$/, "") === ov.baseUrl.replace(/\/+$/, "") ? srv : undefined;
    const apiKey = ov.apiKey || same?.apiKey;
    const auth = ov.auth ?? same?.auth;
    if (!apiKey && auth !== "none" && !TEXT_PRESETS[id]?.keyless) return null;
    return {
      kind: "http", id, protocol: ov.protocol, baseUrl: ov.baseUrl, apiKey, auth,
      headers: same?.headers, maxTokensField: ov.maxTokensField ?? same?.maxTokensField, extraBody: same?.extraBody,
    };
  }

  /** Returns active ordered `LlmTarget[]` for runtime LLM calls & probes. */
  targets(): LlmTarget[] {
    const saved = this.loadSaved();
    const out: LlmTarget[] = [];
    for (const item of saved?.order ?? this.serverTargets) {
      // Preserve indices for manual probes. A missing slot must never promote the next provider.
      if (!item || typeof item.provider !== "string" || typeof item.model !== "string" || !item.model.trim()) break;
      const p = this.resolveProvider(item.provider, saved);
      if (!p) break;
      if (p.kind === "oauth") {
        out.push({ ...p.target, model: item.model });
      } else {
        const t: HttpLlmTarget = {
          provider: p.id,
          protocol: p.protocol,
          baseUrl: p.baseUrl,
          model: item.model,
          ...(p.apiKey ? { apiKey: p.apiKey } : {}),
          ...(p.auth ? { auth: p.auth } : {}),
          ...(p.headers ? { headers: p.headers } : {}),
          ...(p.maxTokensField ? { maxTokensField: p.maxTokensField } : {}),
          ...(p.extraBody ? { extraBody: p.extraBody } : {}),
        };
        out.push(t);
      }
    }
    return out;
  }

  /** Safe redacted view for `/admin` and admin API responses (never returns raw keys). */
  view(): ModelConfigView {
    const saved = this.loadSaved();
    const ids = new Set<string>([...this.serverProviders.keys(), ...Object.keys(saved?.providers ?? {})]);
    const providers: ProviderSummary[] = [];
    for (const id of ids) {
      const srv = this.serverProviders.get(id);
      const ov = saved?.providers[id];
      const resolved = this.resolveProvider(id, saved);
      if (!resolved) continue;
      if (resolved.kind === "oauth") {
        providers.push({
          id,
          label: "OpenAI GPT OAuth",
          protocol: "pi-openai-oauth",
          baseUrl: resolved.target.baseUrl,
          maskedKey: "OAuth",
          hasKey: true,
          source: "server",
          overridden: false,
          readOnly: true,
        });
      } else {
        const key = resolved.apiKey;
        providers.push({
          id,
          label: ov?.label ?? TEXT_PRESETS[id]?.label ?? id,
          protocol: resolved.protocol,
          baseUrl: resolved.baseUrl,
          maskedKey: maskSecret(key),
          hasKey: Boolean(key || resolved.auth === "none" || TEXT_PRESETS[id]?.keyless),
          source: srv ? "server" : "console",
          overridden: Boolean(ov),
          readOnly: false,
          auth: resolved.auth,
          maxTokensField: resolved.maxTokensField,
        });
      }
    }
    return {
      modified: Boolean(saved && (Object.keys(saved.providers).length > 0 || saved.order !== undefined)),
      rev: saved?.rev ?? 0,
      updatedAt: saved?.updatedAt ?? null,
      updatedBy: saved?.updatedBy ?? null,
      providers,
      order: (saved?.order ?? this.serverTargets).map((item, idx) => {
        const provider = typeof item?.provider === "string" ? item.provider : "";
        const model = typeof item?.model === "string" ? item.model : "";
        const p = providers.find(p => p.id === provider);
        return { index: idx + 1, provider, model, protocol: p?.protocol ?? "unavailable",
          endpointHost: p ? hostOf(p.baseUrl) : "", isPrimary: idx === 0 };
      }),
      presets: Object.entries(TEXT_PRESETS).map(([id, p]) => ({
        id,
        label: p.label,
        protocol: (p.protocol === "anthropic" ? "anthropic" : "openai") as "anthropic" | "openai",
        baseUrl: p.baseUrl,
      })),
    };
  }

  /** Creates or updates a provider override in SQLite (empty `apiKey` preserves existing key). */
  upsertProvider(
    input: {
      id: string;
      label?: string;
      protocol: string;
      baseUrl: string;
      apiKey?: string;
      auth?: string;
      maxTokensField?: string;
    },
    by: string,
  ): ModelConfigView {
    const id = String(input.id ?? "").trim().toLowerCase();
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(id) || RESERVED_IDS.has(id)) {
      throw new Error("服务商 ID 需为小写字母开头（仅限 a-z、0-9、-，且不能用保留字）");
    }
    const existingSrv = this.serverProviders.get(id);
    if (existingSrv?.kind === "oauth") {
      throw new Error("OAuth 服务商不支持从控制台修改");
    }
    const protocol = String(input.protocol ?? "").trim().toLowerCase();
    if (protocol !== "anthropic" && protocol !== "openai") {
      throw new Error("协议只支持 openai 或 anthropic");
    }
    const baseUrl = validUrl(String(input.baseUrl ?? ""));
    const cur = this.loadSaved();
    const old = cur?.providers[id];
    const prevOv = old?.baseUrl === baseUrl ? old : undefined;
    const matchingServer = existingSrv?.baseUrl.replace(/\/+$/, "") === baseUrl ? existingSrv : undefined;
    const apiKeyInput = typeof input.apiKey === "string" ? input.apiKey.trim() : "";
    const keepKey = apiKeyInput || prevOv?.apiKey || matchingServer?.apiKey;
    const preset = TEXT_PRESETS[id];
    const auth = input.auth && ["bearer", "x-api-key", "api-key", "none"].includes(input.auth)
      ? (input.auth as AuthStyle)
      : (prevOv?.auth ?? matchingServer?.auth);
    if (!keepKey && !preset?.keyless && auth !== "none") {
      throw new Error("请填写 API Key");
    }
    const field =
      input.maxTokensField === "max_tokens" || input.maxTokensField === "max_completion_tokens"
        ? input.maxTokensField
        : (prevOv?.maxTokensField ?? matchingServer?.maxTokensField);
    const label = typeof input.label === "string" && input.label.trim() ? input.label.trim().slice(0, 40) : undefined;
    const ov: StoredProviderOverride = {
      ...(label ? { label } : {}),
      protocol,
      baseUrl,
      // Keep env key in RAM when user didn't supply a replacement key.
      ...(apiKeyInput ? { apiKey: apiKeyInput } : prevOv?.apiKey ? { apiKey: prevOv.apiKey } : {}),
      ...(auth ? { auth } : {}),
      ...(field ? { maxTokensField: field } : {}),
    };
    const next: StoredModelOverride = {
      rev: (cur?.rev ?? 0) + 1,
      updatedAt: this.now(),
      updatedBy: by,
      providers: { ...(cur?.providers ?? {}), [id]: ov },
      ...(cur?.order !== undefined ? { order: cur.order } : {}),
    };
    this.save(next);
    return this.view();
  }

  /** Reverts a server preset override or deletes a console-added provider. */
  removeProvider(idRaw: string, by: string): ModelConfigView {
    const id = idRaw.trim().toLowerCase();
    const cur = this.loadSaved();
    if (!cur || !Object.hasOwn(cur.providers, id)) {
      throw new Error(this.serverProviders.has(id) ? "服务器预设服务商本身没有可还原的修改" : "没有这个服务商");
    }
    if ((cur.order ?? this.serverTargets)[0]?.provider === id) {
      throw new Error("请先选择其他首选模型，或明确重置为服务器配置。");
    }
    const providers = { ...cur.providers };
    delete providers[id];
    const order = this.serverProviders.has(id) ? cur.order : cur.order?.filter(m => m?.provider !== id);
    if (!Object.keys(providers).length && order === undefined) {
      this.store.putSetting(SETTING_MODELS, null);
      return this.view();
    }
    this.save({
      rev: cur.rev + 1,
      updatedAt: this.now(),
      updatedBy: by,
      providers,
      ...(order !== undefined ? { order } : {}),
    });
    return this.view();
  }

  /** Replaces the active ordered model priority list (index 0 = primary model). */
  setOrder(items: Array<{ provider: string; model: string }>, by: string): ModelConfigView {
    if (!Array.isArray(items) || !items.length) {
      throw new Error("至少保留一个模型在顺位列表里");
    }
    const cur = this.loadSaved();
    const normalized: ModelOrderItem[] = [];
    const seen = new Set<string>();
    for (const raw of items.slice(0, 20)) {
      const provider = String(raw?.provider ?? "").trim().toLowerCase();
      const model = String(raw?.model ?? "").trim();
      if (!provider || !model || /[\r\n\0]/.test(model) || model.length > 120) {
        throw new Error("模型 ID 格式无效");
      }
      if (!this.resolveProvider(provider, cur)) {
        throw new Error(`未知服务商 "${provider}"，请先配置服务商`);
      }
      const dedupKey = `${provider}:${model}`;
      if (seen.has(dedupKey)) continue;
      seen.add(dedupKey);
      normalized.push({ provider, model });
    }
    if (!normalized.length) throw new Error("没有有效的模型顺位");
    this.save({
      rev: (cur?.rev ?? 0) + 1,
      updatedAt: this.now(),
      updatedBy: by,
      providers: cur?.providers ?? {},
      order: normalized,
    });
    return this.view();
  }

  /** Clears all overrides and reverts to startup server targets. */
  reset(): ModelConfigView {
    this.store.putSetting(SETTING_MODELS, null);
    return this.view();
  }

  /** Fetches available model IDs from a configured HTTP provider's `/models` endpoint. */
  async fetchProviderModels(providerId: string): Promise<{ provider: string; models: string[]; note?: string }> {
    const id = providerId.trim().toLowerCase();
    const p = this.resolveProvider(id, this.loadSaved());
    if (!p) throw new Error(`未知服务商 "${id}"`);
    if (p.kind === "oauth") {
      // The pinned provider catalog is local. A list operation needs no credential access.
      const { openaiProvider } = await import("@earendil-works/pi-ai/providers/openai");
      const list = openaiProvider().getModels()
        .filter((m) => m.api === "openai-responses")
        .map((m) => m.id);
      return {
        provider: id,
        models: [...new Set(list)],
        note: "ChatGPT OAuth 内置目录。助理只使用手动选定的 Astra，实际可用性取决于账号权限。",
      };
    }
    const base = p.baseUrl.replace(/\/+$/, "");
    const url = p.protocol === "anthropic" ? `${base}/v1/models` : `${base}/models`;
    const headers: Record<string, string> = { ...(p.headers ?? {}) };
    if (p.apiKey) {
      const style = p.auth ?? (p.protocol === "anthropic" ? "x-api-key" : "bearer");
      if (style === "bearer") headers.authorization = `Bearer ${p.apiKey}`;
      else if (style === "x-api-key") headers["x-api-key"] = p.apiKey;
      else if (style === "api-key") headers["api-key"] = p.apiKey;
    }
    if (p.protocol === "anthropic") headers["anthropic-version"] = "2023-06-01";
    const res = await fetch(url, { headers, redirect: "error", signal: AbortSignal.timeout(12_000) });
    if (!res.ok) {
      await res.body?.cancel();
      throw new Error(`HTTP ${res.status}`);
    }
    const json = (await res.json().catch(() => ({}))) as { data?: Array<{ id?: unknown }> };
    const models = (Array.isArray(json?.data) ? json.data : [])
      .map((x) => (typeof x?.id === "string" ? x.id.trim() : ""))
      .filter(Boolean);
    return { provider: id, models: [...new Set(models)] };
  }
}
