import {
  getLukit,
  syncTheme,
  notifyUser,
  type CaptureSessionPayload,
  type DisplayBounds,
} from "./sdk";
import {
  pinFromClipboard,
  pinSelectedText,
  toggleAllPinsPassthrough,
  toggleAllPinsVisibility,
} from "./pin-actions";
import { isSettingsRecordingShortcut, mountSettingsView } from "./settings";
import { captureScreenWithProbe } from "./ui-probe";

const lukit = getLukit({ bindEscapeKey: false });

let isLaunchingCapture = false;
let overlayPrewarmStarted = false;
let hostSupportsMemoryParams: boolean | null = null;
let handledFirstEnter = false;

const OVERLAY_WINDOW_BASE_OPTS = {
  pageId: "overlay",
  mode: "fullscreen-overlay" as const,
  display: "virtual" as const,
  transparent: true,
  decorations: false,
  alwaysOnTop: true,
  resizable: false,
  excludeFromCapture: true,
  hideOnBlur: false,
  reusable: true,
  performanceProfile: "high" as const,
};

async function prewarmOverlay(): Promise<void> {
  if (overlayPrewarmStarted) return;
  overlayPrewarmStarted = true;
  try {
    await lukit.window.prewarm({
      ...OVERLAY_WINDOW_BASE_OPTS,
      focus: false,
    });
    hostSupportsMemoryParams = true;
  } catch {
    hostSupportsMemoryParams = false;
  }
}

function clearInlineView(): void {
  document.body.className = "page-main";
  const app = document.getElementById("app");
  if (app) app.innerHTML = "";
}

async function startCapture(mode: CaptureSessionPayload["mode"] = "capture"): Promise<void> {
  if (isLaunchingCapture) return;
  isLaunchingCapture = true;
  clearInlineView();
  try {
    const [displaysRes, capture] = await Promise.all([
      lukit.screen.listDisplays(),
      captureScreenWithProbe(lukit, {
        target: "virtual",
        format: "raw_rgba",
        encoding: "frame",
        hideWindow: true,
        restoreWindow: false,
        hideDelayMs: 16,
        includeInitialElement: true,
        includeAncestors: true,
        includeSiblings: true,
        maxAncestors: 24,
        maxSiblings: 48,
        maxDepth: 32,
        timeBudgetMs: 45,
        preloadUiSnapshot: true,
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

    const session: CaptureSessionPayload = {
      sessionId: `cap-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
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

    if (hostSupportsMemoryParams === false) {
      await lukit.storage.writeBlob({
        key: "active-capture-session",
        text: JSON.stringify(session),
      });
    } else if (hostSupportsMemoryParams === null) {
      void lukit.storage
        .writeBlob({
          key: "active-capture-session",
          text: JSON.stringify(session),
        })
        .catch(() => {});
    }

    const winInfo = await lukit.window.open({
      ...OVERLAY_WINDOW_BASE_OPTS,
      focus: true,
      params: session,
    });
    if (winInfo?.label) {
      void lukit.window.postMessage(winInfo.label, { captureSession: session }).catch(() => {});
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "截图启动失败", msg, true);
  } finally {
    isLaunchingCapture = false;
    // 无界面直接退出插件主面板，确保取消或确认截图后均不残留插件界面
    lukit.escape();
  }
}

async function openSettingsInline(): Promise<void> {
  const app = document.getElementById("app");
  if (!app) return;
  document.body.className = "page-settings";
  await mountSettingsView(lukit, app);
}

async function registerTrayMenu(): Promise<void> {
  try {
    await lukit.tray.setMenu([
      { id: "tray-capture", label: "截图" },
      { id: "tray-sep", separator: true },
      { id: "tray-settings", label: "截图设置" },
    ]);
  } catch {
    // tray menu optional
  }
}

function extractPageIdFromParams(params: unknown): string | null {
  if (!params || typeof params !== "object") return null;
  const pageId = (params as Record<string, unknown>).pageId;
  return typeof pageId === "string" && pageId.trim() ? pageId.trim() : null;
}

function resolveActionCode(
  featureCode?: string | null,
  route?: string | null,
  params?: unknown
): string {
  const pageId = extractPageIdFromParams(params);
  if (pageId && pageId !== "main") {
    return pageId;
  }
  const normalizedRoute = typeof route === "string" ? route.trim().replace(/^\/+/, "") : "";
  if (normalizedRoute && normalizedRoute !== "main") {
    return normalizedRoute;
  }
  return (featureCode || "capture").trim() || "capture";
}

function extractInputPayload(input: unknown, params: unknown): string {
  if (typeof input === "string") return input;
  if (input && typeof input === "object" && typeof (input as { value?: unknown }).value === "string") {
    return (input as { value: string }).value;
  }
  return typeof params === "string" ? params : "";
}

function dispatchFeature(code?: string | null, rawPayload = ""): void {
  handledFirstEnter = true;
  if (code === "settings") {
    void openSettingsInline();
  } else if (code === "pin" || code === "pin-clipboard") {
    clearInlineView();
    const trimmed = rawPayload.trim();
    const triggerWords = new Set(["贴图", "pin", "置顶图片", "文字贴图", "剪贴板贴图"]);
    const pinText = trimmed && !triggerWords.has(trimmed.toLowerCase()) ? trimmed : undefined;
    void pinFromClipboard(lukit, pinText).finally(() => lukit.escape());
  } else if (code === "ocr") {
    void startCapture("ocr");
  } else if (code === "long-capture") {
    void startCapture("long");
  } else if (code === "gif-record") {
    void startCapture("gif");
  } else if (code === "pin-selected-text") {
    clearInlineView();
    void pinSelectedText(lukit).finally(() => lukit.escape());
  } else if (code === "pin-toggle-passthrough") {
    clearInlineView();
    void toggleAllPinsPassthrough(lukit).finally(() => lukit.escape());
  } else if (code === "pin-toggle-visibility") {
    clearInlineView();
    void toggleAllPinsVisibility(lukit).finally(() => lukit.escape());
  } else {
    void startCapture("capture");
  }
}

function init(): void {
  window.addEventListener("keydown", (e) => {
    if (e.key === "Escape" && !e.defaultPrevented && !isSettingsRecordingShortcut()) {
      lukit.escape();
    }
  });

  // 同步优先注册 onEnter / onRouteChange，避免在 async IPC 期间错过宿主首帧事件或触发兜底误截图
  lukit.onEnter((event) => {
    const actionCode = resolveActionCode(event.featureCode, event.route, event.params);
    const rawPayload = extractInputPayload(event.input, event.params);
    dispatchFeature(actionCode, rawPayload);
  });

  lukit.onRouteChange((event) => {
    const pageId = extractPageIdFromParams(event.params);
    const routeCode = typeof event.route === "string" ? event.route.trim().replace(/^\/+/, "") : "";
    if (!pageId && !routeCode) return;
    const actionCode = resolveActionCode(undefined, event.route, event.params);
    const rawPayload = extractInputPayload(undefined, event.params);
    dispatchFeature(actionCode, rawPayload);
  });

  void syncTheme(lukit).catch(() => {});
  void registerTrayMenu().catch(() => {});
  void prewarmOverlay();

  // 仅兼容极旧宿主未派发 onEnter 的场景；350ms 足够等待正常首帧事件到达
  window.setTimeout(() => {
    if (!handledFirstEnter) {
      dispatchFeature("capture");
    }
  }, 350);
}

init();
