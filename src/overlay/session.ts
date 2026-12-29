import type { LukitClient } from "@taolito/lukit-plugin-sdk";
import type { CaptureSessionPayload, DisplayBounds } from "../sdk";
import { captureScreenWithProbe } from "../ui-probe";

export function waitTwoAnimationFrames(timeoutMs = 60): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      resolve();
    };
    const timer = window.setTimeout(finish, timeoutMs);
    window.requestAnimationFrame(() => {
      window.requestAnimationFrame(finish);
    });
  });
}

export function extractSessionFromParams(raw: unknown): CaptureSessionPayload | null {
  if (!raw || typeof raw !== "object") return null;
  const obj = raw as Record<string, unknown>;
  const candidate = (obj.captureSession ?? obj.session ?? obj) as Partial<CaptureSessionPayload>;
  if (
    typeof candidate.sessionId === "string" &&
    typeof candidate.frameUrl === "string" &&
    typeof candidate.width === "number" &&
    typeof candidate.height === "number"
  ) {
    return candidate as CaptureSessionPayload;
  }
  return null;
}

export function parseHashMode(): CaptureSessionPayload["mode"] | null {
  const hashRaw = window.location.hash.startsWith("#")
    ? window.location.hash.slice(1)
    : window.location.hash;
  const hashModeRaw = new URLSearchParams(hashRaw).get("mode");
  if (
    hashModeRaw === "ocr" ||
    hashModeRaw === "long" ||
    hashModeRaw === "gif" ||
    hashModeRaw === "capture"
  ) {
    return hashModeRaw;
  }
  return null;
}

export function decodeFreshCachedSession(
  blob: { exists: boolean; base64?: string },
  maxAgeMs = 15000
): CaptureSessionPayload | null {
  if (!blob.exists || !blob.base64) return null;
  try {
    const decoded = new TextDecoder().decode(
      Uint8Array.from(atob(blob.base64), (c) => c.charCodeAt(0))
    );
    const parsed = JSON.parse(decoded) as CaptureSessionPayload;
    if (
      parsed &&
      typeof parsed.sessionId === "string" &&
      typeof parsed.frameUrl === "string" &&
      Date.now() - (parsed.createdAt || 0) < maxAgeMs
    ) {
      return parsed;
    }
  } catch {
    return null;
  }
  return null;
}

export async function captureSelfSession(
  lukit: LukitClient,
  mode: CaptureSessionPayload["mode"] = "capture",
  probeOpts?: {
    includeInitialElement?: boolean;
    preloadUiSnapshot?: boolean;
  }
): Promise<CaptureSessionPayload> {
  const includeInitialElement = probeOpts?.includeInitialElement ?? true;
  const preloadUiSnapshot = probeOpts?.preloadUiSnapshot ?? true;
  const [displaysRes, capture] = await Promise.all([
    lukit.screen.listDisplays(),
    captureScreenWithProbe(lukit, {
      target: "virtual",
      format: "raw_rgba",
      encoding: "frame",
      hideWindow: false,
      restoreWindow: false,
      includeInitialElement,
      includeAncestors: includeInitialElement,
      includeSiblings: includeInitialElement,
      maxAncestors: 24,
      maxSiblings: 48,
      maxDepth: 32,
      timeBudgetMs: 45,
      preloadUiSnapshot,
    }),
  ]);
  if (!capture.frameId || !capture.frameUrl) {
    throw new Error("宿主未返回零拷贝截屏帧");
  }
  const vb = displaysRes.virtualBounds;
  const displays: DisplayBounds[] = (displaysRes.displays ?? []).map((d) => ({
    id: d.id,
    x: d.bounds.x,
    y: d.bounds.y,
    width: d.bounds.width,
    height: d.bounds.height,
    scaleFactor: d.scaleFactor || 1,
    isPrimary: Boolean(d.isPrimary),
  }));
  const primary = displays.find((d) => d.isPrimary) ?? displays[0];
  return {
    sessionId: `self-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    frameId: capture.frameId,
    frameUrl: capture.frameUrl,
    width: capture.width,
    height: capture.height,
    virtualX: vb?.x ?? 0,
    virtualY: vb?.y ?? 0,
    scaleFactor: primary?.scaleFactor ?? window.devicePixelRatio ?? 1,
    displays,
    windows: [],
    cursor: capture.cursor ?? displaysRes.cursor ?? null,
    initialElement: capture.initialElement,
    uiSnapshotPreloading: capture.uiSnapshotPreloading,
    mode,
    createdAt: Date.now(),
  };
}
