import type { ExtensionAPI } from "@oh-my-pi/pi-coding-agent";

export default function activate(pi: ExtensionAPI) {
  pi.on("input", event => {
    if (event.text === "fixture shortcut") return { text: "/prewalk contract-b/shared" };
  });
}
