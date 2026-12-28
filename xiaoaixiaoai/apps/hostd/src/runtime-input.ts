import { INVALID } from "./runtime-errors.ts";

export function row(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}
export function exact(value: unknown, fields: readonly string[]): Record<string, unknown> {
  const r = row(value);
  if (!r || Object.keys(r).some((k) => !fields.includes(k))) throw INVALID();
  return r;
}
export function label(value: unknown, fallback: string): string {
  if (typeof value !== "string" || value.length > 4096) return fallback;
  return (
    Array.from(
      value
        .replace(/[\p{Cc}\p{Cf}]/gu, " ")
        .replace(/\s+/g, " ")
        .trim(),
    )
      .slice(0, 120)
      .join("") || fallback
  );
}
