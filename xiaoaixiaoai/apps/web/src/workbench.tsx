import { createRoot } from "react-dom/client";
import { App } from "./App";
import type { Workbench } from "./lib/workspace";
import css from "./styles.css?inline";
import desk from "./desk.css?inline";

// The management page owns the credential and the change feed. This mount
// never pairs a viewer, writes authentication to storage or opens a socket.
export const version = __RELEASE__;
export function mount(host: HTMLElement, workbench: Workbench) {
  const shadow = host.shadowRoot ?? host.attachShadow({ mode: "open" });
  const styles = document.createElement("style");
  styles.textContent = css + desk;
  const node = document.createElement("div");
  node.id = "root";
  shadow.replaceChildren(styles, node);
  const root = createRoot(node);
  root.render(<App workbench={workbench} />);
  return () => { root.unmount(); shadow.replaceChildren(); };
}
