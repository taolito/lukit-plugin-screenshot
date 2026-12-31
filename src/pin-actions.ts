import type { LukitClient } from "@taolito/lukit-plugin-sdk";
import {
  syncTheme,
  loadSettings,
  notifyUser,
  renderTextToImageDataUrl,
  openPinWindow,
  extractPinInstanceId,
  loadPinRuntimeState,
  savePinRuntimeState,
  setPluginWindowPinned,
} from "./sdk";

export async function pinFromClipboard(lukit: LukitClient, initialText?: string): Promise<void> {
  await syncTheme(lukit);
  const settings = await loadSettings(lukit);
  try {
    const directText = (initialText || "").trim();
    if (directText) {
      const rendered = renderTextToImageDataUrl(directText);
      await openPinWindow(lukit, {
        dataUrl: rendered.dataUrl,
        width: rendered.width,
        height: rendered.height,
        unit: "css",
      });
      return;
    }

    const img = await lukit.clipboard.readImage({ encoding: "dataUrl" }).catch(() => null);
    if (img && img.dataUrl) {
      await openPinWindow(lukit, {
        dataUrl: img.dataUrl,
        width: Math.max(120, img.width || 480),
        height: Math.max(90, img.height || 360),
        unit: "physical",
        maxPhysW: 1200,
        maxPhysH: 820,
      });
      return;
    }

    const clipTextRes = await lukit.clipboard.read().catch(() => ({ text: "" }));
    const clipText = (clipTextRes?.text || "").trim();
    if (clipText) {
      const rendered = renderTextToImageDataUrl(clipText);
      await openPinWindow(lukit, {
        dataUrl: rendered.dataUrl,
        width: rendered.width,
        height: rendered.height,
        unit: "css",
      });
      return;
    }

    await notifyUser(lukit, "剪贴板贴图", "当前剪贴板中没有可贴图的图片或文字", settings.showNotification);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "剪贴板贴图失败", msg, true);
  }
}

export interface PinBatchActionOptions {
  notifyIfEmpty?: boolean;
}

export async function toggleAllPinsPassthrough(
  lukit: LukitClient,
  opts?: PinBatchActionOptions
): Promise<void> {
  try {
    const listed = await lukit.window.list();
    const pins = (listed.items ?? []).filter((w) => extractPinInstanceId(w.label) !== null);
    if (pins.length === 0) {
      if (opts?.notifyIfEmpty) {
        const settings = await loadSettings(lukit);
        await notifyUser(lukit, "切换贴图穿透", "当前没有已打开的贴图", settings.showNotification);
      }
      return;
    }

    const runtime = await loadPinRuntimeState(lukit);
    const activeLabels = new Set(pins.map((p) => p.label));
    const currentPassthrough = new Set(
      runtime.passthroughLabels.filter((lbl) => activeLabels.has(lbl))
    );
    const nextIgnore = currentPassthrough.size === 0;

    await Promise.all(
      pins.map(async (pin) => {
        await setPluginWindowPinned(lukit, pin.label, true);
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
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "切换贴图穿透失败", msg, true);
  }
}

export async function toggleAllPinsVisibility(
  lukit: LukitClient,
  opts?: PinBatchActionOptions
): Promise<void> {
  try {
    const listed = await lukit.window.list();
    const pins = (listed.items ?? []).filter((w) => extractPinInstanceId(w.label) !== null);
    if (pins.length === 0) {
      if (opts?.notifyIfEmpty) {
        const settings = await loadSettings(lukit);
        await notifyUser(lukit, "隐藏/显示全部贴图", "当前没有已打开的贴图", settings.showNotification);
      }
      return;
    }

    const runtime = await loadPinRuntimeState(lukit);
    const activeLabels = new Set(pins.map((p) => p.label));
    const passthroughSet = new Set(
      runtime.passthroughLabels.filter((lbl) => activeLabels.has(lbl))
    );
    const visiblePins = pins.filter((p) => p.visible);

    if (visiblePins.length > 0) {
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
    } else {
      const sf = window.devicePixelRatio || 1;
      await Promise.all(
        pins.map(async (pin) => {
          const instanceId = extractPinInstanceId(pin.label);
          if (!instanceId) return;
          const blob = await lukit.storage.readBlob(instanceId).catch(() => ({ exists: false }));
          if (!blob.exists) {
            delete runtime.hiddenPins[pin.label];
            runtime.passthroughLabels = runtime.passthroughLabels.filter((l) => l !== pin.label);
            await lukit.window.close(pin.label).catch(() => {});
            return;
          }
          const saved = runtime.hiddenPins[pin.label];
          const ignoreCursor = saved?.ignoreCursor ?? passthroughSet.has(pin.label);
          // 宿主 hide_plugin_window 会将 hide_on_blur 置为 true，恢复前先重新钉住防止失焦销毁
          await setPluginWindowPinned(lukit, pin.label, true);
          await lukit.window
            .open({
              pageId: "pin",
              instanceId,
              mode: "custom",
              ...(saved
                ? {
                    width: Math.max(24, Math.round(saved.width / sf)),
                    height: Math.max(24, Math.round(saved.height / sf)),
                  }
                : {}),
              transparent: true,
              decorations: false,
              alwaysOnTop: true,
              resizable: true,
              excludeFromCapture: true,
              hideOnBlur: false,
              focus: true,
              hideMainWindow: false,
              reusable: false,
              ignoreCursorEvents: ignoreCursor,
              performanceProfile: "balanced",
            })
            .catch(() => {});
          await setPluginWindowPinned(lukit, pin.label, true);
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
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "切换贴图显示状态失败", msg, true);
  }
}


export async function pinSelectedText(lukit: LukitClient): Promise<void> {
  await syncTheme(lukit);
  const settings = await loadSettings(lukit);
  try {
    const res = await lukit.selection.read({
      strategy: "auto",
      restoreClipboard: true,
      restoreExternalFocus: true,
    });
    const selectedText = (res?.text || "").trim();
    if (!res?.hasSelection || !selectedText) {
      await notifyUser(lukit, "选中文字贴图", "未检测到当前选中的文字", settings.showNotification);
      return;
    }

    const rendered = renderTextToImageDataUrl(selectedText);
    await openPinWindow(lukit, {
      dataUrl: rendered.dataUrl,
      width: rendered.width,
      height: rendered.height,
      unit: "css",
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "选中文字贴图失败", msg, true);
  }
}

export async function closeAllPins(
  lukit: LukitClient,
  opts?: PinBatchActionOptions
): Promise<void> {
  try {
    const listed = await lukit.window.list();
    const pins = (listed.items ?? []).filter((w) => extractPinInstanceId(w.label) !== null);
    const runtime = await loadPinRuntimeState(lukit);

    if (pins.length === 0) {
      if (runtime.passthroughLabels.length > 0 || Object.keys(runtime.hiddenPins).length > 0) {
        runtime.passthroughLabels = [];
        runtime.hiddenPins = {};
        await savePinRuntimeState(lukit, runtime);
      }
      if (opts?.notifyIfEmpty) {
        const settings = await loadSettings(lukit);
        await notifyUser(lukit, "关闭全部贴图", "当前没有已打开的贴图", settings.showNotification);
      }
      return;
    }

    await Promise.all(
      pins.map(async (pin) => {
        const instanceId = extractPinInstanceId(pin.label);
        if (instanceId) {
          await lukit.storage.deleteBlob(instanceId).catch(() => {});
        }
        await lukit.window.close(pin.label).catch(() => {});
      })
    );

    runtime.passthroughLabels = [];
    runtime.hiddenPins = {};
    await savePinRuntimeState(lukit, runtime);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    await notifyUser(lukit, "关闭全部贴图失败", msg, true);
  }
}
