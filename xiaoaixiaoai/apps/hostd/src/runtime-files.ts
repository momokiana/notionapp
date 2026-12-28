import { constants, closeSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, normalize } from "node:path";
import { INVALID } from "./runtime-errors.ts";
const uid = process.getuid?.();
function canonical(path: string): boolean {
  if (!isAbsolute(path) || normalize(path) !== path) return false;
  const resolved = realpathSync(path);
  return process.platform === "win32" ? resolved.toLowerCase() === path.toLowerCase() : resolved === path;
}
export function privateDirectory(path: string): boolean {
  const s = lstatSync(path);
  return s.isDirectory() && canonical(path) && (uid === undefined || (s.uid === uid && (s.mode & 0o077) === 0));
}
export function readPrivateText(rawPath: string, limit: number): string {
  const path = normalize(rawPath);
  if (!privateDirectory(dirname(path)) || !canonical(path)) throw INVALID();
  const fd = openSync(path, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
  try {
    const s = fstatSync(fd);
    if (!s.isFile() || s.size > limit || (uid !== undefined && (s.uid !== uid || (s.mode & 0o077) !== 0)))
      throw INVALID();
    return readFileSync(fd, "utf8");
  } finally {
    closeSync(fd);
  }
}
export function readPrivate(path: string, limit: number): unknown {
  return JSON.parse(readPrivateText(path, limit));
}
