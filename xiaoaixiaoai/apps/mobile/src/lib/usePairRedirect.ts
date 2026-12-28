import { useEffect } from "react";
import { router, useNavigation } from "expo-router";
import { useSettings } from "./store";
import { sameRegistration } from "./registration";

/** A successful invitation may finish while a newer link is already open. */
export function usePairRedirect(paired: boolean) {
  const navigation = useNavigation();
  useEffect(() => {
    if (!paired) return;
    const owner = useSettings.getState();
    const timer = setTimeout(() => {
      if (navigation.isFocused() && sameRegistration(owner, useSettings.getState())) router.replace("/");
    }, 1200);
    return () => clearTimeout(timer);
  }, [paired, navigation]);
}
