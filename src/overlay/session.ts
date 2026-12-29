import type { DesktopWindowInfo, LukitClient } from "@taolito/lukit-plugin-sdk";
import type { CaptureSessionPayload, DisplayBounds } from "../sdk";
import { captureScreenWithProbe } from "../ui-probe";
import { IGNORED_PROCESS_NAMES, IGNORED_WINDOW_TITLES } from "./types";

/**
 * 确定性等待透明清空帧提交至 WebView2/DWM 合成交换链：
 * - 页面不可见时立即返回，不空等；
 * - 可见时等待双 rAF 提交，并在期间页面转隐藏时立刻取消并结束（无 setTimeout 盲等）。
 */
export function waitForCompositorCommit(): Promise<void> {
  if (document.visibilityState !== "visible") {
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let raf1 = 0;
    let raf2 = 0;
    let settled = false;

    const finish = () => {
      if (settled) return;
      settled = true;
      document.removeEventListener("visibilitychange", onVisibilityChange);
      if (raf1) window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      resolve();
    };

    const onVisibilityChange = () => {
      if (document.visibilityState !== "visible") {
        finish();
      }
    };

    document.addEventListener("visibilitychange", onVisibilityChange);
    raf1 = window.requestAnimationFrame(() => {
      raf1 = 0;
      raf2 = window.requestAnimationFrame(() => {
        raf2 = 0;
        finish();
      });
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

export function filterVisibleWindows(list: DesktopWindowInfo[]): DesktopWindowInfo[] {
  return list.filter((w) => {
    const titleLower = (w.title || "").trim().toLowerCase();
    const procLower = (w.processName || "").trim().toLowerCase();
    if (IGNORED_WINDOW_TITLES.has(titleLower)) return false;
    if (IGNORED_PROCESS_NAMES.has(procLower)) return false;
    return w.bounds.width >= 24 && w.bounds.height >= 24;
  });
}

export interface CreateCaptureSessionOptions {
  mode?: CaptureSessionPayload["mode"];
  prefix?: string;
  hideWindow?: boolean;
  hideDelayMs?: number;
  includeInitialElement?: boolean;
  preloadUiSnapshot?: boolean;
  includeWindows?: boolean;
}

/**
 * 统一创建零拷贝截图会话（供 main.ts 与 overlay.ts 复用）：
 * - 并行拉取屏幕零拷贝帧（含 P0-1 初始元素/光标/P1 快照预热）与桌面可见窗口列表；
 * - 优先复用 screen.capture 已带回的 displays/bounds，省去冗余 listDisplays IPC。
 */
export async function createCaptureSession(
  lukit: LukitClient,
  opts?: CreateCaptureSessionOptions
): Promise<CaptureSessionPayload> {
  const mode = opts?.mode ?? "capture";
  const prefix = opts?.prefix ?? "cap";
  const includeInitialElement = opts?.includeInitialElement ?? true;
  const preloadUiSnapshot = opts?.preloadUiSnapshot ?? true;
  const includeWindows = opts?.includeWindows ?? true;

  const [capture, windowsRes] = await Promise.all([
    captureScreenWithProbe(lukit, {
      target: "virtual",
      format: "raw_rgba",
      encoding: "frame",
      hideWindow: opts?.hideWindow ?? false,
      restoreWindow: false,
      ...(opts?.hideDelayMs !== undefined ? { hideDelayMs: opts.hideDelayMs } : {}),
      includeInitialElement,
      includeAncestors: includeInitialElement,
      includeSiblings: includeInitialElement,
      maxAncestors: 24,
      maxSiblings: 48,
      maxDepth: 32,
      timeBudgetMs: 45,
      preloadUiSnapshot,
    }),
    includeWindows
      ? lukit.screen.listWindows({ includeMinimized: false }).catch(() => ({ windows: [] }))
      : Promise.resolve({ windows: [] as DesktopWindowInfo[] }),
  ]);

  if (!capture.frameId || !capture.frameUrl) {
    throw new Error("宿主未返回零拷贝截屏帧");
  }

  let rawDisplays = capture.displays;
  let virtualX = capture.bounds?.x ?? 0;
  let virtualY = capture.bounds?.y ?? 0;
  let fallbackCursor: { x: number; y: number } | null = null;

  if (!rawDisplays || rawDisplays.length === 0) {
    const displaysRes = await lukit.screen.listDisplays().catch(() => null);
    if (displaysRes) {
      rawDisplays = displaysRes.displays;
      virtualX = displaysRes.virtualBounds?.x ?? virtualX;
      virtualY = displaysRes.virtualBounds?.y ?? virtualY;
      fallbackCursor = displaysRes.cursor ?? null;
    }
  }

  const displays: DisplayBounds[] = (rawDisplays ?? []).map((d) => ({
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
    sessionId: `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
    frameId: capture.frameId,
    frameUrl: capture.frameUrl,
    width: capture.width,
    height: capture.height,
    virtualX,
    virtualY,
    scaleFactor: primary?.scaleFactor ?? capture.scaleFactor ?? window.devicePixelRatio ?? 1,
    displays,
    windows: filterVisibleWindows(windowsRes.windows ?? []),
    cursor: capture.cursor ?? fallbackCursor,
    initialElement: capture.initialElement,
    uiSnapshotPreloading: capture.uiSnapshotPreloading,
    mode,
    createdAt: Date.now(),
  };
}
