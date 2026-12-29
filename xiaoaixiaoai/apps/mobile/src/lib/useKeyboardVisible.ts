import { useSyncExternalStore } from "react";
import { Keyboard } from "react-native";

function subscribe(change: () => void) {
  const show = Keyboard.addListener("keyboardDidShow", change);
  const hide = Keyboard.addListener("keyboardDidHide", change);
  return () => { show.remove(); hide.remove(); };
}

// On Android the back key can hide the IME while the input retains focus.
const visible = () => Keyboard.isVisible?.() ?? false;

export function useKeyboardVisible() {
  return useSyncExternalStore(subscribe, visible, () => false);
}
