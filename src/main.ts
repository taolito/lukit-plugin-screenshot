import {
  getLukit,
  syncTheme,
  notifyUser,
  type CaptureSessionPayload,
} from "./sdk";
import {
  pinFromClipboard,
  pinSelectedText,
  toggleAllPinsPassthrough,
  toggleAllPinsVisibility,
} from "./pin-actions";
import { isSettingsRecordingShortcut, mountSettingsView } from "./settings";
import { createCaptureSession } from "./overlay/session";

const lukit = getLukit({ bindEscapeKey: false });

let isLaunchingCapture = false;
let overlayPrewarmStarted = false;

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
  } catch {
    // 预热为性能优化，失败不影响正常打开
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
    const session = await createCaptureSession(lukit, {
      mode,
      prefix: "cap",
      hideWindow: true,
      hideDelayMs: 16,
    });

    await lukit.window.open({
      ...OVERLAY_WINDOW_BASE_OPTS,
      focus: true,
      params: session,
    });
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

  // 同步注册宿主原子进入、路由与托盘菜单事件，完全事件驱动，不依赖盲等定时器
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

  lukit.onTrayMenuClick((event) => {
    if (event.itemId === "tray-capture") {
      void startCapture("capture");
    } else if (event.itemId === "tray-settings") {
      void openSettingsInline();
    }
  });

  void syncTheme(lukit).catch(() => {});
  void registerTrayMenu().catch(() => {});
  void prewarmOverlay();
}

init();
