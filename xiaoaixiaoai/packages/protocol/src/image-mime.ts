import type { MEDIA_LIMITS } from "./index.ts";

type ImageMime = (typeof MEDIA_LIMITS.mimes)[number];

/** Supported file signatures, shared across the host and the relay. */
export function detectImageMime(bytes: Uint8Array): ImageMime | null {
  const at = (offset: number, ...signature: number[]) =>
    signature.every((b, i) => bytes[i + offset] === b);
  if (bytes.length > 3 && at(0, 0xff, 0xd8, 0xff)) return "image/jpeg";
  if (bytes.length > 8 && at(0, 0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) return "image/png";
  if (bytes.length > 6 && at(0, 71, 73, 70, 56) && (bytes[4] === 55 || bytes[4] === 57) && bytes[5] === 97)
    return "image/gif";
  if (bytes.length > 12 && at(0, 82, 73, 70, 70) && at(8, 87, 69, 66, 80)) return "image/webp";
  return null;
}
