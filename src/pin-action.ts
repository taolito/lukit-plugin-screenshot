import { getLukit, getSelfLabel } from "./sdk";
import {
  pinFromClipboard,
  pinSelectedText,
  toggleAllPinsPassthrough,
  toggleAllPinsVisibility,
} from "./pin-actions";

const lukit = getLukit({ bindEscapeKey: false });

function resolveAction(): string {
  const hashRaw = window.location.hash.startsWith("#")
    ? window.location.hash.slice(1)
    : window.location.hash;
  const fromHash = new URLSearchParams(hashRaw).get("action");
  if (fromHash) return fromHash;
  return lukit.getWindowContext().featureCode || "";
}

async function runOnceAndClose(): Promise<void> {
  const selfLabel = getSelfLabel(lukit);
  try {
    const action = resolveAction();
    if (action === "pin-clipboard") {
      await pinFromClipboard(lukit);
    } else if (action === "pin-selected-text") {
      await pinSelectedText(lukit);
    } else if (action === "pin-toggle-passthrough") {
      await toggleAllPinsPassthrough(lukit);
    } else if (action === "pin-toggle-visibility") {
      await toggleAllPinsVisibility(lukit);
    }
  } finally {
    if (selfLabel) {
      await lukit.window.close(selfLabel).catch(() => {});
    }
  }
}

void runOnceAndClose();
