import { registerHooks } from "node:module";

// The mobile workspace maps this package through Metro and tsconfig.
// Point Node at the same source without mocking wire behavior.
const protocol = new URL("../../../packages/protocol/src/index.ts", import.meta.url).href;
registerHooks({
  resolve(specifier, context, next) {
    return next(specifier === "@xiaoaixiaoai/protocol" ? protocol : specifier, context);
  },
});
