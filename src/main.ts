import {
  getLukit,
  syncTheme,
  loadSettings,
  notifyUser,
  renderTextToImageDataUrl,
  openPinWindowFromDataUrl,
  extractPinInstanceId,
  loadPinRuntimeState,
  savePinRuntimeState,
  type CaptureSessionPayload,
  type DisplayBounds,
} from "./sdk";

const lukit = getLukit({ bindEscapeKey: true });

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

async function startCapture(mode: CaptureSessionPayload["mode"] = "capture"): Promise<void> {
  if (isLaunchingCapture) return;
  isLaunchingCapture = true;
  try {
    const [displaysRes, capture] = await Promise.all([
      lukit.screen.listDisplays(),
      lukit.screen.capture({
        target: "virtual",
        format: "raw_rgba",
        encoding: "frame",
        hideWindow: true,
        restoreWindow: false,
        hideDelayMs: 40,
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

async function pinFromClipboard(initialText?: string): Promise<void> {
  const settings = await loadSettings(lukit);
  try {
    const directText = (initialText || "").trim();
    if (directText) {
      const rendered = renderTextToImageDataUrl(directText);
      await openPinWindowFromDataUrl(lukit, rendered.dataUrl, rendered.width, rendered.height);
      return;
    }

    const img = await lukit.clipboard.readImage({ encoding: "dataUrl" }).catch(() => null);
    if (img && img.dataUrl) {
      const blobKey = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      await lukit.storage.writeBlob({ key: blobKey, dataUrl: img.dataUrl });

      const cursorInfo = await lukit.screen.getCursor().catch(() => ({ cursor: null }));
      const w = Math.max(120, Math.min(img.width || 480, 1200));
      const h = Math.max(90, Math.min(img.height || 360, 820));
      const cx = cursorInfo.cursor ? Math.round(cursorInfo.cursor.x - w / 2) : undefined;
      const cy = cursorInfo.cursor ? Math.round(cursorInfo.cursor.y - h / 2) : undefined;
      const hashParams = new URLSearchParams({
        key: blobKey,
        w: String(w),
        h: String(h),
        ...(cx !== undefined && cy !== undefined ? { x: String(cx), y: String(cy) } : {}),
      });

      await lukit.window.open({
        pageId: "pin",
        instanceId: blobKey,
        entry: `pin.html#${hashParams.toString()}`,
        mode: "custom",
        transparent: true,
        decorations: false,
        alwaysOnTop: true,
        resizable: true,
        excludeFromCapture: true,
        focus: true,
        hideMainWindow: false,
        reusable: false,
        performanceProfile: "balanced",
      });
      return;
    }

    const clipTextRes = await lukit.clipboard.read().catch(() => ({ text: "" }));
    const clipText = (clipTextRes?.text || "").trim();
    if (clipText) {
      const rendered = renderTextToImageDataUrl(clipText);
      await openPinWindowFromDataUrl(lukit, rendered.dataUrl, rendered.width, rendered.height);
      return;
    }

    await notifyUser(lukit, "剪贴板贴图", "当前剪贴板中没有可贴图的图片或文字", settings.showNotification);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "剪贴板贴图失败", msg, true);
  } finally {
    lukit.escape();
  }
}


async function toggleAllPinsPassthrough(): Promise<void> {
  const settings = await loadSettings(lukit);
  try {
    const listed = await lukit.window.list();
    const pins = (listed.items ?? []).filter((w) => extractPinInstanceId(w.label) !== null);
    if (pins.length === 0) {
      await notifyUser(lukit, "切换贴图穿透", "当前没有打开的贴图", settings.showNotification);
      return;
    }

    const runtime = await loadPinRuntimeState(lukit);
    const activeLabels = new Set(pins.map((p) => p.label));
    const currentPassthrough = new Set(
      runtime.passthroughLabels.filter((lbl) => activeLabels.has(lbl))
    );
    // 只要存在任意一张处于穿透态的贴图，按下快捷键优先全部解除穿透；否则全部开启穿透
    const nextIgnore = currentPassthrough.size === 0;

    await Promise.all(
      pins.map(async (pin) => {
        await lukit.window.setIgnoreCursorEvents(nextIgnore, pin.label).catch(() => {});
        await lukit.window
          .postMessage(pin.label, { type: "pin-set-passthrough", ignoreCursor: nextIgnore })
          .catch(() => {});
      })
    );

    runtime.passthroughLabels = nextIgnore ? pins.map((p) => p.label) : [];
    for (const lbl of Object.keys(runtime.hiddenPins)) {
      if (activeLabels.has(lbl)) {
        runtime.hiddenPins[lbl].ignoreCursor = nextIgnore;
      } else {
        delete runtime.hiddenPins[lbl];
      }
    }
    await savePinRuntimeState(lukit, runtime);

    await notifyUser(
      lukit,
      nextIgnore ? "已开启全部贴图鼠标穿透" : "已解除全部贴图鼠标穿透",
      nextIgnore
        ? `共 ${pins.length} 张贴图已穿透，再次按快捷键恢复操作`
        : `共 ${pins.length} 张贴图已恢复拖拽与右键菜单`,
      settings.showNotification
    );
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "切换贴图穿透失败", msg, true);
  } finally {
    lukit.escape();
  }
}

async function toggleAllPinsVisibility(): Promise<void> {
  const settings = await loadSettings(lukit);
  try {
    const listed = await lukit.window.list();
    const pins = (listed.items ?? []).filter((w) => extractPinInstanceId(w.label) !== null);
    if (pins.length === 0) {
      await notifyUser(lukit, "隐藏/显示全部贴图", "当前没有打开的贴图", settings.showNotification);
      return;
    }

    const runtime = await loadPinRuntimeState(lukit);
    const activeLabels = new Set(pins.map((p) => p.label));
    const passthroughSet = new Set(
      runtime.passthroughLabels.filter((lbl) => activeLabels.has(lbl))
    );
    const visiblePins = pins.filter((p) => p.visible);

    if (visiblePins.length > 0) {
      // 存在可见贴图：记录精确物理位置后全部隐藏
      await Promise.all(
        visiblePins.map(async (pin) => {
          const b = await lukit.window.getBounds(pin.label).catch(() => null);
          runtime.hiddenPins[pin.label] = {
            x: b?.physicalX ?? Math.round(pin.x),
            y: b?.physicalY ?? Math.round(pin.y),
            width: b?.physicalWidth ?? Math.max(24, Math.round(pin.width)),
            height: b?.physicalHeight ?? Math.max(24, Math.round(pin.height)),
            ignoreCursor: passthroughSet.has(pin.label),
          };
          await lukit.window.hide({ target: "plugin", label: pin.label }).catch(() => {});
        })
      );
      await savePinRuntimeState(lukit, runtime);
      await notifyUser(
        lukit,
        "已隐藏全部贴图",
        `共 ${visiblePins.length} 张，再次按快捷键恢复显示`,
        settings.showNotification
      );
    } else {
      // 全部处于隐藏态：按原物理坐标与穿透状态原地恢复显示
      await Promise.all(
        pins.map(async (pin) => {
          const instanceId = extractPinInstanceId(pin.label);
          if (!instanceId) return;
          const saved = runtime.hiddenPins[pin.label];
          const ignoreCursor = saved?.ignoreCursor ?? passthroughSet.has(pin.label);
          await lukit.window
            .open({
              pageId: "pin",
              instanceId,
              mode: "custom",
              transparent: true,
              decorations: false,
              alwaysOnTop: true,
              resizable: true,
              excludeFromCapture: true,
              focus: false,
              hideMainWindow: false,
              ignoreCursorEvents: ignoreCursor,
              performanceProfile: "balanced",
            })
            .catch(() => {});
          if (saved) {
            await lukit.window
              .setBounds({
                label: pin.label,
                x: saved.x,
                y: saved.y,
                width: Math.max(24, saved.width),
                height: Math.max(24, saved.height),
                unit: "physical",
              })
              .catch(() => {});
            delete runtime.hiddenPins[pin.label];
          }
          await lukit.window
            .setAlwaysOnTop(true, { label: pin.label, aboveTaskbar: true })
            .catch(() => {});
        })
      );
      await savePinRuntimeState(lukit, runtime);
      await notifyUser(
        lukit,
        "已恢复显示全部贴图",
        `共 ${pins.length} 张贴图已恢复`,
        settings.showNotification
      );
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "切换贴图显示状态失败", msg, true);
  } finally {
    lukit.escape();
  }
}

async function openSettings(): Promise<void> {
  try {
    await lukit.window.open({
      pageId: "settings",
      instanceId: "settings",
      mode: "custom",
      width: 580,
      height: 640,
      resizable: true,
      focus: true,
      performanceProfile: "low-memory",
    });
  } finally {
    lukit.escape();
  }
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

function dispatchFeature(code?: string | null, rawPayload = ""): void {
  handledFirstEnter = true;
  if (code === "settings") {
    void openSettings();
  } else if (code === "pin" || code === "pin-clipboard") {
    const trimmed = rawPayload.trim();
    const triggerWords = new Set(["贴图", "pin", "置顶图片", "文字贴图", "剪贴板贴图"]);
    const pinText = trimmed && !triggerWords.has(trimmed.toLowerCase()) ? trimmed : undefined;
    void pinFromClipboard(pinText);
  } else if (code === "ocr") {
    void startCapture("ocr");
  } else if (code === "long-capture") {
    void startCapture("long");
  } else if (code === "gif-record") {
    void startCapture("gif");
  } else if (code === "pin-toggle-passthrough") {
    void toggleAllPinsPassthrough();
  } else if (code === "pin-toggle-visibility") {
    void toggleAllPinsVisibility();
  } else {
    void startCapture("capture");
  }
}

async function init(): Promise<void> {
  await syncTheme(lukit);
  await registerTrayMenu();
  void prewarmOverlay();

  lukit.onEnter((event) => {
    const rawPayload =
      typeof event.input === "string"
        ? event.input
        : typeof event.params === "string"
          ? event.params
          : "";
    dispatchFeature(event.featureCode, rawPayload);
  });

  // 若宿主未触发带 featureCode 的 onEnter（例如直接点开插件图标），短暂等待后直接启动截图
  window.setTimeout(() => {
    if (!handledFirstEnter) {
      dispatchFeature("capture");
    }
  }, 50);
}

void init();
