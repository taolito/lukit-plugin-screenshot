import type { LukitClient, PluginTrayMenuItem } from "@taolito/lukit-plugin-sdk";
import { notifyUser, type CaptureSessionPayload } from "./sdk";
import {
  closeAllPins,
  pinFromClipboard,
  pinSelectedText,
  toggleAllPinsPassthrough,
  toggleAllPinsVisibility,
} from "./pin-actions";
import { createCaptureSession } from "./overlay/session";

export const TRAY_MENU_ID = {
  CAPTURE: "tray-capture",
  OCR: "tray-ocr",
  LONG_CAPTURE: "tray-long-capture",
  GIF_RECORD: "tray-gif-record",
  PIN_CLIPBOARD: "tray-pin-clipboard",
  PIN_SELECTED_TEXT: "tray-pin-selected-text",
  PIN_TOGGLE_VISIBILITY: "tray-pin-toggle-visibility",
  PIN_TOGGLE_PASSTHROUGH: "tray-pin-toggle-passthrough",
  PIN_CLOSE_ALL: "tray-pin-close-all",
  SETTINGS: "tray-settings",
} as const;

export type TrayMenuItemId = (typeof TRAY_MENU_ID)[keyof typeof TRAY_MENU_ID];

export const OVERLAY_WINDOW_BASE_OPTS = {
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

const TRAY_DEDUPE_KEY = "lukit-screenshot:last-tray-click";
const TRAY_DEDUPE_LOCK = "lukit-screenshot:tray-click-lock";
const TRAY_DEDUPE_WINDOW_MS = 450;

let isLaunchingTrayCapture = false;

function formatLabel(title: string, shortcut?: string): string {
  const trimmed = (shortcut || "").trim();
  return trimmed ? `${title} (${trimmed})` : title;
}

export function buildTrayMenuItems(
  shortcutMap: ReadonlyMap<string, string> = new Map()
): PluginTrayMenuItem[] {
  return [
    {
      id: TRAY_MENU_ID.CAPTURE,
      label: formatLabel("截图", shortcutMap.get("capture")),
    },
    {
      id: TRAY_MENU_ID.OCR,
      label: formatLabel("截图识字 (OCR)", shortcutMap.get("ocr")),
    },
    {
      id: TRAY_MENU_ID.LONG_CAPTURE,
      label: formatLabel("滚动长截图", shortcutMap.get("long-capture")),
    },
    {
      id: TRAY_MENU_ID.GIF_RECORD,
      label: formatLabel("录制 (GIF / MP4)", shortcutMap.get("gif-record")),
    },
    { id: "tray-sep-capture", separator: true },
    {
      id: TRAY_MENU_ID.PIN_CLIPBOARD,
      label: formatLabel("剪贴板贴图", shortcutMap.get("pin-clipboard")),
    },
    {
      id: TRAY_MENU_ID.PIN_SELECTED_TEXT,
      label: formatLabel("选中文字贴图", shortcutMap.get("pin-selected-text")),
    },
    { id: "tray-sep-pin", separator: true },
    {
      id: TRAY_MENU_ID.PIN_TOGGLE_VISIBILITY,
      label: formatLabel("隐藏/显示全部贴图", shortcutMap.get("pin-toggle-visibility")),
    },
    {
      id: TRAY_MENU_ID.PIN_TOGGLE_PASSTHROUGH,
      label: formatLabel("切换贴图穿透", shortcutMap.get("pin-toggle-passthrough")),
    },
    {
      id: TRAY_MENU_ID.PIN_CLOSE_ALL,
      label: "关闭全部贴图",
    },
    { id: "tray-sep-settings", separator: true },
    {
      id: TRAY_MENU_ID.SETTINGS,
      label: "截图设置",
    },
  ];
}

export async function syncTrayMenu(
  lukit: LukitClient,
  existingShortcutMap?: ReadonlyMap<string, string>
): Promise<void> {
  try {
    let shortcutMap: ReadonlyMap<string, string> = existingShortcutMap ?? new Map();
    if (!existingShortcutMap) {
      const map = new Map<string, string>();
      try {
        const listed = await lukit.shortcuts.list();
        for (const item of listed.items ?? []) {
          const key = item.shortcut || (item as unknown as { hotkey?: string }).hotkey;
          if (item.featureCode && key) {
            map.set(item.featureCode, key);
          }
        }
      } catch {
        // 快捷键列表读取失败时仍使用默认标签注册托盘菜单
      }
      shortcutMap = map;
    }
    await lukit.tray.setMenu(buildTrayMenuItems(shortcutMap));
  } catch {
    // tray menu optional
  }
}

async function claimTrayClick(itemId: string): Promise<boolean> {
  const tryClaim = (): boolean => {
    try {
      const now = Date.now();
      const raw = window.localStorage.getItem(TRAY_DEDUPE_KEY);
      if (raw) {
        const parsed = JSON.parse(raw) as { id?: string; ts?: number };
        if (
          parsed.id === itemId &&
          typeof parsed.ts === "number" &&
          now - parsed.ts < TRAY_DEDUPE_WINDOW_MS
        ) {
          return false;
        }
      }
      window.localStorage.setItem(TRAY_DEDUPE_KEY, JSON.stringify({ id: itemId, ts: now }));
      return true;
    } catch {
      return true;
    }
  };

  if (typeof navigator !== "undefined" && typeof navigator.locks?.request === "function") {
    try {
      return await navigator.locks.request(TRAY_DEDUPE_LOCK, async () => tryClaim());
    } catch {
      return tryClaim();
    }
  }
  return tryClaim();
}

export async function launchCaptureFromTray(
  lukit: LukitClient,
  mode: CaptureSessionPayload["mode"] = "capture",
  hideDelayMs = 80
): Promise<void> {
  if (isLaunchingTrayCapture) return;
  isLaunchingTrayCapture = true;
  try {
    const session = await createCaptureSession(lukit, {
      mode,
      prefix: "cap",
      hideWindow: true,
      hideDelayMs,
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
    isLaunchingTrayCapture = false;
  }
}

export async function openSettingsWindow(
  lukit: LukitClient,
  onFallbackInline?: () => Promise<void> | void
): Promise<boolean> {
  try {
    await lukit.window.open({
      pageId: "settings-window",
      entry: "settings.html",
      title: "截图设置",
      mode: "custom",
      width: 660,
      height: 680,
      transparent: false,
      decorations: true,
      alwaysOnTop: false,
      resizable: true,
      excludeFromCapture: false,
      focus: true,
      hideMainWindow: false,
      hideOnBlur: false,
      reusable: true,
      performanceProfile: "balanced",
    });
    return true;
  } catch (err) {
    if (onFallbackInline) {
      await onFallbackInline();
      return false;
    }
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "打开截图设置失败", msg, true);
    return false;
  }
}

export interface RegisterTrayMenuClickOptions {
  onBeforeAction?: () => void;
  onAfterAction?: () => void;
  onFallbackInlineSettings?: () => Promise<void> | void;
}

export function registerTrayMenuClickHandler(
  lukit: LukitClient,
  opts?: RegisterTrayMenuClickOptions
): () => void {
  return lukit.onTrayMenuClick((event) => {
    const itemId = event.itemId;
    if (!itemId) return;

    void (async () => {
      const claimed = await claimTrayClick(itemId);
      if (!claimed) return;

      switch (itemId) {
        case TRAY_MENU_ID.CAPTURE:
          opts?.onBeforeAction?.();
          await launchCaptureFromTray(lukit, "capture", 80);
          opts?.onAfterAction?.();
          break;
        case TRAY_MENU_ID.OCR:
          opts?.onBeforeAction?.();
          await launchCaptureFromTray(lukit, "ocr", 80);
          opts?.onAfterAction?.();
          break;
        case TRAY_MENU_ID.LONG_CAPTURE:
          opts?.onBeforeAction?.();
          await launchCaptureFromTray(lukit, "long", 80);
          opts?.onAfterAction?.();
          break;
        case TRAY_MENU_ID.GIF_RECORD:
          opts?.onBeforeAction?.();
          await launchCaptureFromTray(lukit, "gif", 80);
          opts?.onAfterAction?.();
          break;
        case TRAY_MENU_ID.PIN_CLIPBOARD:
          opts?.onBeforeAction?.();
          await pinFromClipboard(lukit);
          opts?.onAfterAction?.();
          break;
        case TRAY_MENU_ID.PIN_SELECTED_TEXT:
          opts?.onBeforeAction?.();
          await pinSelectedText(lukit);
          opts?.onAfterAction?.();
          break;
        case TRAY_MENU_ID.PIN_TOGGLE_VISIBILITY:
          opts?.onBeforeAction?.();
          await toggleAllPinsVisibility(lukit, { notifyIfEmpty: true });
          opts?.onAfterAction?.();
          break;
        case TRAY_MENU_ID.PIN_TOGGLE_PASSTHROUGH:
          opts?.onBeforeAction?.();
          await toggleAllPinsPassthrough(lukit, { notifyIfEmpty: true });
          opts?.onAfterAction?.();
          break;
        case TRAY_MENU_ID.PIN_CLOSE_ALL:
          opts?.onBeforeAction?.();
          await closeAllPins(lukit, { notifyIfEmpty: true });
          opts?.onAfterAction?.();
          break;
        case TRAY_MENU_ID.SETTINGS: {
          opts?.onBeforeAction?.();
          const openedStandalone = await openSettingsWindow(lukit, opts?.onFallbackInlineSettings);
          if (openedStandalone) {
            opts?.onAfterAction?.();
          }
          break;
        }
        default:
          break;
      }
    })();
  });
}
