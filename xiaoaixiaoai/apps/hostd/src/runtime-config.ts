import { isRuntimeId, type SessionRuntime } from "@xiaoaixiaoai/protocol";
import { RuntimeError, INVALID } from "./runtime-errors.ts";
import { exact, label } from "./runtime-input.ts";
import type { RuntimeSessions } from "./runtime-sessions.ts";
import type { RuntimeAdapter } from "./runtime-adapter.ts";
import { AntigravityRuntime } from "./antigravity-runtime.ts";
import { CodexRuntime } from "./codex-runtime.ts";
import { CodexDesktopRuntime } from "./codex-desktop.ts";
import { DshRuntime } from "./dsh-runtime.ts";
import type { LocalVoiceBridge } from "./local-voice.ts";
import { readPrivate, readPrivateText } from "./runtime-files.ts";
import { dirname, isAbsolute, join, parse, resolve } from "node:path";
import { CodexLocalRuntime } from "./codex-local-runtime.ts";
import { loadLocalVoiceConfig } from "./local-voice-config.ts";
const MAX_CONFIG = 48 * 1024;

/** Explicit local config only. Never search DSH/Codex history, sockets or auth files. */
export function runtimeConfig(path: string | undefined): ConstructorParameters<typeof RuntimeSessions> | undefined {
  if (path === undefined) return undefined;
  try {
    const cfg = exact(readPrivate(path, MAX_CONFIG), [
      "viewerId",
      "viewerIds",
      "allowAllViewers",
      "dsh",
      "codex",
      "codexLocal",
      "codexDesktop",
      "antigravity",
      "publishAgents",
      "allowAssistant",
      "imageOutputDirs",
      "localVoice",
    ]);
    if (!isRuntimeId(cfg.viewerId)) throw INVALID();
    let viewerIds: string[] = [];
    if (cfg.viewerIds !== undefined) {
      if (!Array.isArray(cfg.viewerIds) || cfg.viewerIds.length > 16 || !cfg.viewerIds.every(isRuntimeId))
        throw INVALID();
      viewerIds = cfg.viewerIds as string[];
    }
    if (cfg.allowAllViewers !== undefined && typeof cfg.allowAllViewers !== "boolean") throw INVALID();
    if (cfg.publishAgents !== undefined && typeof cfg.publishAgents !== "boolean") throw INVALID();
    if (cfg.allowAssistant !== undefined && typeof cfg.allowAssistant !== "boolean") throw INVALID();
    let imageOutputDirs: string[] = [];
    if (cfg.imageOutputDirs !== undefined) {
      if (!Array.isArray(cfg.imageOutputDirs)) throw INVALID();
      imageOutputDirs = cfg.imageOutputDirs.map((dir: unknown) => {
        if (typeof dir !== "string" || dir.includes("\0") || !isAbsolute(dir)) throw INVALID();
        const root = resolve(dir);
        if (root === parse(root).root) throw INVALID();
        return root;
      });
    }
    if ([cfg.codex, cfg.codexLocal, cfg.codexDesktop].filter((x) => x !== undefined).length > 1) throw INVALID();
    const adapters: Partial<Record<SessionRuntime, RuntimeAdapter>> = {};
    let localVoice: LocalVoiceBridge | undefined;
    if (cfg.dsh !== undefined) {
      const d = exact(cfg.dsh, ["socketPath", "verifiedSessions"]);
      if (typeof d.socketPath !== "string" || (d.verifiedSessions !== undefined && !Array.isArray(d.verifiedSessions)))
        throw INVALID();
      adapters.dsh = new DshRuntime(d.socketPath, d.verifiedSessions);
    }
    if (cfg.codex !== undefined) {
      const c = exact(cfg.codex, ["url", "tokenFile", "threads", "exclusiveWriter"]);
      if (
        typeof c.url !== "string" ||
        typeof c.tokenFile !== "string" ||
        !Array.isArray(c.threads) ||
        !c.threads.length ||
        c.threads.length > 100
      )
        throw INVALID();
      const token = readPrivateText(c.tokenFile, 512).trim();
      if (c.exclusiveWriter !== undefined && typeof c.exclusiveWriter !== "boolean") throw INVALID();
      const threads = c.threads.map((item: unknown) => {
        const t = exact(item, ["id", "projectId", "projectTitle", "canSend", "verifiedWindowCwd"]);
        if (
          !isRuntimeId(t.id) ||
          !isRuntimeId(t.projectId) ||
          typeof t.projectTitle !== "string" ||
          (t.canSend !== undefined && typeof t.canSend !== "boolean")
        )
          throw INVALID();
        // A normal Desktop session is NOT exclusive. This must be a verified same-server, single-writer setup.
        if (
          t.verifiedWindowCwd !== undefined &&
          (typeof t.verifiedWindowCwd !== "string" || !t.verifiedWindowCwd.trim())
        )
          throw INVALID();
        return {
          id: t.id,
          projectId: t.projectId,
          verifiedWindowCwd: t.verifiedWindowCwd,
          projectTitle: label(t.projectTitle, "Codex"),
          canSend: c.exclusiveWriter === true && t.canSend === true,
        };
      });
      adapters.codex = new CodexRuntime({ url: c.url, token, threads });
    }
    if (cfg.codexDesktop !== undefined) {
      const d = exact(cfg.codexDesktop, ["codexHome", "threads", "discovery"]);
      const threads = d.threads === undefined ? [] : d.threads;
      const discovery = d.discovery === undefined ? undefined : exact(d.discovery, ["ownerHash", "access"]);
      if (process.platform !== "win32" || typeof d.codexHome !== "string" || !Array.isArray(threads)) throw INVALID();
      let policy;
      if (discovery) {
        const { ownerHash, access } = discovery;
        if (typeof ownerHash !== "string" || (access !== "status" && access !== "read" && access !== "control")) throw INVALID();
        policy = { ownerHash, access } as const;
      }
      adapters.codex = new CodexDesktopRuntime(
        d.codexHome,
        threads.map((item) => {
          const t = exact(item, ["id", "cwd", "name", "canSend"]);
          if (
            !isRuntimeId(t.id) ||
            typeof t.cwd !== "string" ||
            typeof t.name !== "string" ||
            (t.canSend !== undefined && typeof t.canSend !== "boolean")
          )
            throw INVALID();
          return { id: t.id, cwd: t.cwd, name: t.name, canSend: t.canSend === true };
        }),
        undefined,
        policy,
      );
    }
    if (cfg.codexLocal !== undefined) {
      const c = exact(cfg.codexLocal, ["codexHome", "codexBin", "enableSend"]);
      if (
        typeof c.codexHome !== "string" ||
        (c.codexBin !== undefined && typeof c.codexBin !== "string") ||
        (c.enableSend !== undefined && typeof c.enableSend !== "boolean")
      )
        throw INVALID();
      adapters.codex = new CodexLocalRuntime({
        codexHome: c.codexHome,
        codexBin: c.codexBin,
        enableSend: c.enableSend === true,
      });
    }
    if (cfg.antigravity !== undefined) {
      const a = exact(cfg.antigravity, ["brainDir", "agyBin", "enableSend", "desktop"]);
      if (
        typeof a.brainDir !== "string" ||
        (a.agyBin !== undefined && typeof a.agyBin !== "string") ||
        (a.enableSend !== undefined && typeof a.enableSend !== "boolean")
      )
        throw INVALID();
      adapters.antigravity = new AntigravityRuntime({
        brainDir: a.brainDir,
        agyBin: a.agyBin,
        enableSend: a.enableSend === true,
        desktop: a.desktop as import("./antigravity-desktop.ts").DesktopOptions | undefined,
      });
    }
    if (cfg.localVoice !== undefined) {
      localVoice = loadLocalVoiceConfig(cfg.localVoice);
    }
    if (!Object.keys(adapters).length && !localVoice) throw INVALID();
    return [
      cfg.viewerId,
      adapters,
      join(dirname(path), "runtime-dispatch"),
      {
        publishAgents: cfg.publishAgents === true,
        allowAssistant: cfg.allowAssistant === true,
        imageOutputDirs,
        allowAllViewers: cfg.allowAllViewers === true,
        ...(viewerIds.length ? { viewerIds } : {}),
        ...(localVoice ? { localVoice } : {}),
      },
    ];
  } catch {
    throw new RuntimeError("bad_request", "电脑端会话连接配置无效：请检查专用目录权限、允许的手机及连接器设置。");
  }
}
