// Keep pure phone tests usable when the Expo dependencies live in WSL.
// Integration tests use the installed Zustand implementation.
export const create = () => initialize => {
  const initial = initialize();
  let state = initial;
  return {
    getInitialState: () => initial,
    getState: () => state,
    setState(patch, replace) {
      const next = typeof patch === "function" ? patch(state) : patch;
      state = replace ? next : { ...state, ...next };
    },
  };
};
