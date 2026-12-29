/** OTA and installation share a single check, state and user action. */
import { Linking } from "react-native";
import Constants from "expo-constants";
import { create } from "zustand";
import {
  RELEASE_REPO, RELEASES_PAGE, RELEASE_UPDATES_ENABLED, apkAssetName, compareVersions,
  inMainlandChina, releaseAssetUrl, releaseFromSums, releaseSources,
} from "@xiaoaixiaoai/protocol";
import { XiaoaiNative } from "../../modules/xiaoaixiaoai-native";
import { useSettings, type ReleaseInfo } from "./store";
import { applog } from "./applog";
import { updatesConfigured, UPDATES_DISABLED_NOTE } from "./update-policy";
import { createUpdateCheck, requiresInstaller, type CheckPhase } from "./ota-policy";
import { ota } from "./ota";

export type UpdatePhase = CheckPhase | "available" | "downloading" | "ready" | "permission";

interface UpdateState {
  phase: UpdatePhase;
  progress: number;
  path: string | null;
  note: string | null;
  release: ReleaseInfo | null;
}
const initial: UpdateState = { phase: "idle", progress: 0, path: null, note: null, release: null };
export const useUpdate = create<UpdateState>()(() => initial);
const set = (patch: Partial<UpdateState>) => useUpdate.setState(patch);
const releasesEnabled = () => updatesConfigured({
  enabled: RELEASE_UPDATES_ENABLED, repository: RELEASE_REPO, page: RELEASES_PAGE,
});

export function currentVersion(): string {
  return XiaoaiNative?.appVersion?.() ?? Constants.expoConfig?.version ?? "0.0.0";
}

export function useNewRelease(): ReleaseInfo | null {
  const release = useUpdate((s) => s.release);
  return releasesEnabled() ? release : null;
}

// An installation must be required by this paired deployment. GitHub and mirrors
// are download sources only, checked against its exact APK digest.
async function requiredApk(server: string): Promise<ReleaseInfo | null> {
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(), 10_000);
  try {
    const res = await fetch(server + "/v1/releases/SHA256SUMS", { signal: abort.signal, headers: { "Cache-Control": "no-cache" } });
    if (res.status === 404) return null;
    if (!res.ok) throw new Error("release manifest unavailable");
    const list = await res.text();
    const found = releaseFromSums(list);
    if (!found) throw new Error("release manifest malformed");
    const { version, sums } = found;
    const installed = currentVersion();
    if (compareVersions(version, installed) <= 0 || !requiresInstaller(list, installed, version)) return null;
    const fileName = apkAssetName(version);
    const url = releaseAssetUrl(version, fileName);
    if (!url || !sums[fileName]) throw new Error("missing Android package");
    return { version, fileName, url, sha256: sums[fileName], page: RELEASES_PAGE ?? "", notes: "", size: 0 };
  } finally {
    clearTimeout(timer);
  }
}

const coordinator = createUpdateCheck({
  ...ota, required: requiredApk,
  set(phase, release, manual) {
    if (manual && release) useSettings.getState().set({ updatePrompted: release.version });
    set({ ...initial, phase: release ? "available" : phase, release: release ?? null });
  },
});

function resetUpdates() {
  if (useUpdate.getState().phase === "downloading") XiaoaiNative?.cancelUpdate?.();
  coordinator.reset();
}
useSettings.subscribe((s, old) => {
  if (s.server !== old.server || s.deviceId !== old.deviceId) resetUpdates();
});

function applyDisabledPolicy(): boolean {
  if (releasesEnabled()) return false;
  resetUpdates();
  set({ note: UPDATES_DISABLED_NOTE });
  return true;
}

export async function checkForUpdate(manual = false): Promise<void> {
  if (applyDisabledPolicy()) return;
  const { phase } = useUpdate.getState();
  if (phase === "downloading" || phase === "ready" || phase === "permission") return;
  await coordinator.check(manual);
}

export async function applyOta() {
  if (useUpdate.getState().phase !== "staged" || !ota.active() || ota.paired()?.server !== ota.active()) return;
  try { await ota.reload(); }
  catch { set({ phase: "restart" }); }
}

/** Downloads the newer APK, then opens the installer. Without the native updater, opens the release page. */
export async function downloadUpdate(): Promise<void> {
  if (applyDisabledPolicy()) return;
  const { release: r, phase } = useUpdate.getState();
  const origin = ota.paired()?.server;
  if (!r || phase !== "available" || !r.sha256 || !origin || ota.active() !== origin) return;
  const current = () => useUpdate.getState().release === r && ota.paired()?.server === origin;
  const native = XiaoaiNative;
  if (!r.url || !native?.downloadUpdate || !native.installUpdate) {
    await Linking.openURL(r.page).catch(() => undefined);
    return;
  }
  set({ phase: "downloading", progress: 0, note: null });
  const sub = native.addListener("onUpdateProgress", (e) => {
    if (current() && e.total > 0) set({ progress: Math.min(1, e.received / e.total) });
  });
  try {
    let path: string | null = null;
    let failed: unknown;
    const relayApk = origin + "/v1/releases/" + r.fileName;
    const urls = [...new Set([relayApk, ...releaseSources(r.url, inMainlandChina())])];
    for (const url of urls) {
      if (!current()) return;
      try {
        path = await native.downloadUpdate(url, r.fileName, r.size, r.sha256 ?? "");
        break;
      } catch (e) {
        if (!current()) return;
        failed = e;
        applog("info", "update", `download of ${r.version} from ${url.replace(/^https?:\/\/([^/]+).*$/, "$1")} failed: ${(e as Error)?.message ?? String(e)}`);
        set({ progress: 0 });
      }
    }
    if (!current()) return;
    if (!path) throw failed;
    set({ phase: "ready", path, progress: 1 });
    installUpdate();
  } catch (e) {
    applog("warn", "update", `download of ${r.version} failed: ${(e as Error)?.message ?? String(e)}`);
    if (!current()) return;
    set({ phase: "available", progress: 0, note: "下载没成功，检查一下网络再试" });
  } finally {
    sub.remove();
  }
}

/** Opens the system installer; the first time, Android asks to allow installing from this app. */
export function installUpdate(): void {
  if (applyDisabledPolicy()) return;
  const { path, release } = useUpdate.getState();
  if (!release || !ota.active() || ota.active() !== ota.paired()?.server) return;
  if (!path || !XiaoaiNative?.installUpdate) return;
  const r = XiaoaiNative.installUpdate(path);
  if (r === "permission") set({ phase: "permission", note: null });
  else if (r === "missing") set({ phase: "available", path: null, note: null });
  else set({ phase: "ready", note: "按系统提示完成安装" });
}

/** Back from the "install unknown apps" settings page: carry on if it was allowed. */
export function resumeInstallIfAllowed(): void {
  if (applyDisabledPolicy()) return;
  if (useUpdate.getState().phase === "permission" && XiaoaiNative?.canInstallUpdates?.()) installUpdate();
}
