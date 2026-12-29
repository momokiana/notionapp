import { create } from "zustand";
import type { ImageQuote } from "../../../../packages/protocol/src/artwork-view.ts";
import { useSettings } from "./store";

// Ephemeral and scoped to the paired viewer. Do not put a filename or an
// address in the router history, persisted drafts, clipboard or message text.
export const useImageDraft = create<{ selected?: ImageQuote }>(() => ({}));
export function selectImage(selected?: ImageQuote) {
  useImageDraft.setState({ selected });
}
export function acknowledgeImage(submitted: ImageQuote | undefined) {
  if (submitted && submitted === useImageDraft.getState().selected) selectImage();
}
useSettings.subscribe((s, old) => {
  if (s.server !== old.server || s.deviceId !== old.deviceId) selectImage();
});
