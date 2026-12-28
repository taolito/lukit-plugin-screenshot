import type { LukitClient, OcrLine } from "@taolito/lukit-plugin-sdk";
import {
  buildTimestampName,
  canvasToPngBase64,
  canvasToPngDataUrl,
  notifyUser,
  saveSettings,
  smartOcrRecognize,
  type CaptureSessionPayload,
  type PluginSettings,
} from "../sdk";
import { drawAnnotation } from "./annotations";
import type { Annotation, Rect } from "./types";

export interface OverlayExportContext {
  lukit: LukitClient;
  getSelfLabel: () => string | undefined;
  getSession: () => CaptureSessionPayload | null;
  getSettings: () => PluginSettings;
  setSettings: (next: PluginSettings) => void;
  getSelection: () => Rect | null;
  getAnnotations: () => Annotation[];
  getBgCanvas: () => HTMLCanvasElement;
  scaleX: () => number;
  scaleY: () => number;
  rectCssToPhys: (r: Rect) => Rect;
  clearSelectedAnnotation: () => void;
  closeOverlay: (opts?: { keepFrameId?: string }) => Promise<void>;
  showToast: (msg: string, ms?: number) => void;
  onOcrStateChange: (state: {
    loading: boolean;
    lines: OcrLine[];
    langLabel: string;
    textResult: string | null;
    updateDrawer: boolean;
    refreshSelection?: boolean;
  }) => void;
}

export function createOverlayExporter(ctx: OverlayExportContext) {
  let exportInFlight = false;
  let ocrLoading = false;

  function compositeSelectionCanvas(): HTMLCanvasElement | null {
    const selection = ctx.getSelection();
    if (!selection) return null;
    const pr = ctx.rectCssToPhys(selection);
    const out = document.createElement("canvas");
    out.width = pr.w;
    out.height = pr.h;
    const c2d = out.getContext("2d")!;
    c2d.drawImage(ctx.getBgCanvas(), pr.x, pr.y, pr.w, pr.h, 0, 0, pr.w, pr.h);

    const sx = ctx.scaleX();
    const sy = ctx.scaleY();
    c2d.save();
    c2d.translate(-pr.x, -pr.y);
    for (const a of ctx.getAnnotations()) {
      drawAnnotation(c2d, a, sx, sy);
    }
    c2d.restore();
    return out;
  }

  function canUseZeroCopyFrame(): {
    frameId: string;
    region: { x: number; y: number; width: number; height: number };
  } | null {
    const selection = ctx.getSelection();
    const session = ctx.getSession();
    if (!selection || !session?.frameId || ctx.getAnnotations().length > 0) return null;
    const pr = ctx.rectCssToPhys(selection);
    if (pr.w <= 0 || pr.h <= 0) return null;
    return {
      frameId: session.frameId,
      region: { x: pr.x, y: pr.y, width: pr.w, height: pr.h },
    };
  }

  async function copySelectionBitmap(): Promise<void> {
    if (!ctx.getSelection() || exportInFlight) return;
    const showNotif = ctx.getSettings().showNotification;
    const zeroCopy = canUseZeroCopyFrame();
    exportInFlight = true;
    try {
      if (zeroCopy) {
        const { frameId, region } = zeroCopy;
        const writePromise = ctx.lukit.clipboard.writeImage({ frameId, region });
        await ctx.closeOverlay({ keepFrameId: frameId });
        try {
          await writePromise;
          await notifyUser(ctx.lukit, "截图已复制", `${region.width} × ${region.height} px`, showNotif);
        } catch (err) {
          await notifyUser(ctx.lukit, "复制截图失败", err instanceof Error ? err.message : String(err), true);
        } finally {
          void ctx.lukit.screen.releaseFrame({ frameId }).catch(() => {});
        }
        return;
      }

      const c = compositeSelectionCanvas();
      if (!c) return;
      const w = c.width;
      const h = c.height;
      const b64Promise = canvasToPngBase64(c);
      await ctx.closeOverlay();
      try {
        const base64 = await b64Promise;
        await ctx.lukit.clipboard.writeImage({ base64 });
        await notifyUser(ctx.lukit, "截图已复制", `${w} × ${h} px`, showNotif);
      } catch (err) {
        await notifyUser(ctx.lukit, "复制截图失败", err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      exportInFlight = false;
    }
  }

  async function copySelectionAsFile(): Promise<void> {
    if (!ctx.getSelection() || exportInFlight) return;
    const settings = ctx.getSettings();
    const showNotif = settings.showNotification;
    const fileName = buildTimestampName(settings.filePrefix, "png");
    const zeroCopy = canUseZeroCopyFrame();
    exportInFlight = true;
    try {
      if (zeroCopy) {
        const { frameId, region } = zeroCopy;
        const writePromise = ctx.lukit.clipboard.writeImageFile({
          frameId,
          region,
          compression: "fast",
          fileName,
        });
        await ctx.closeOverlay({ keepFrameId: frameId });
        try {
          await writePromise;
          await notifyUser(ctx.lukit, "已复制为图片文件", fileName, showNotif);
        } catch (err) {
          await notifyUser(ctx.lukit, "复制图片文件失败", err instanceof Error ? err.message : String(err), true);
        } finally {
          void ctx.lukit.screen.releaseFrame({ frameId }).catch(() => {});
        }
        return;
      }

      const c = compositeSelectionCanvas();
      if (!c) return;
      const b64Promise = canvasToPngBase64(c);
      await ctx.closeOverlay();
      try {
        const base64 = await b64Promise;
        await ctx.lukit.clipboard.writeImageFile({ base64, fileName });
        await notifyUser(ctx.lukit, "已复制为图片文件", fileName, showNotif);
      } catch (err) {
        await notifyUser(ctx.lukit, "复制图片文件失败", err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      exportInFlight = false;
    }
  }

  async function saveSelectionAs(): Promise<void> {
    if (!ctx.getSelection() || exportInFlight) return;
    const settings = ctx.getSettings();
    const showNotif = settings.showNotification;
    const defaultName = buildTimestampName(settings.filePrefix, "png");
    const filters = [{ name: "PNG 图像", extensions: ["png"] }];
    const zeroCopy = canUseZeroCopyFrame();
    exportInFlight = true;
    try {
      const hasTwoStageSave =
        typeof ctx.lukit.dialog.pickSavePath === "function" &&
        typeof ctx.lukit.dialog.writeSaveTarget === "function";

      if (zeroCopy) {
        const { frameId, region } = zeroCopy;
        if (hasTwoStageSave) {
          const picked = await ctx.lukit.dialog.pickSavePath({
            title: "保存截图",
            defaultName,
            filters,
          });
          if (picked.canceled || !picked.saveToken) return;
          const writePromise = ctx.lukit.dialog.writeSaveTarget({
            saveToken: picked.saveToken,
            frameId,
            region,
            compression: "balanced",
          });
          await ctx.closeOverlay({ keepFrameId: frameId });
          try {
            const written = await writePromise;
            await notifyUser(ctx.lukit, "截图已保存", written.path || picked.path || defaultName, showNotif);
          } catch (err) {
            await notifyUser(ctx.lukit, "保存截图失败", err instanceof Error ? err.message : String(err), true);
          } finally {
            void ctx.lukit.screen.releaseFrame({ frameId }).catch(() => {});
          }
          return;
        }

        const res = await ctx.lukit.dialog.saveFile({
          title: "保存截图",
          defaultName,
          filters,
          frameId,
          region,
          compression: "balanced",
        });
        if (!res.canceled && res.path) {
          await ctx.closeOverlay();
          await notifyUser(ctx.lukit, "截图已保存", res.path, showNotif);
        }
        return;
      }

      const c = compositeSelectionCanvas();
      if (!c) return;
      if (hasTwoStageSave) {
        const b64Promise = canvasToPngBase64(c);
        const picked = await ctx.lukit.dialog.pickSavePath({
          title: "保存截图",
          defaultName,
          filters,
        });
        if (picked.canceled || !picked.saveToken) return;
        await ctx.closeOverlay();
        try {
          const base64 = await b64Promise;
          const written = await ctx.lukit.dialog.writeSaveTarget({
            saveToken: picked.saveToken,
            base64,
          });
          await notifyUser(ctx.lukit, "截图已保存", written.path || picked.path || defaultName, showNotif);
        } catch (err) {
          await notifyUser(ctx.lukit, "保存截图失败", err instanceof Error ? err.message : String(err), true);
        }
        return;
      }

      const base64 = await canvasToPngBase64(c);
      const res = await ctx.lukit.dialog.saveFile({
        title: "保存截图",
        defaultName,
        filters,
        base64,
      });
      if (!res.canceled && res.path) {
        await ctx.closeOverlay();
        await notifyUser(ctx.lukit, "截图已保存", res.path, showNotif);
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!/cancel|取消/i.test(msg)) {
        await notifyUser(ctx.lukit, "保存截图失败", msg, true);
      }
    } finally {
      exportInFlight = false;
    }
  }

  async function quickSaveSelection(): Promise<void> {
    if (!ctx.getSelection() || exportInFlight) return;
    let settings = ctx.getSettings();
    const showNotif = settings.showNotification;
    exportInFlight = true;
    try {
      let dirId = settings.quickSaveDirId;
      if (!dirId) {
        const picked = await ctx.lukit.fs.pickDirectory("选择快速保存目录");
        if (picked.canceled || !picked.dirId) return;
        dirId = picked.dirId;
        settings = await saveSettings(ctx.lukit, {
          quickSaveDirId: picked.dirId,
          quickSaveDirPath: picked.path ?? picked.name ?? picked.dirId,
        });
        ctx.setSettings(settings);
      }
      const fileName = buildTimestampName(settings.filePrefix, "png");
      const zeroCopy = canUseZeroCopyFrame();
      if (zeroCopy) {
        const { frameId, region } = zeroCopy;
        const writePromise = ctx.lukit.fs.writeAuthorizedFile({
          dirId,
          fileName,
          frameId,
          region,
          compression: "fast",
        });
        await ctx.closeOverlay({ keepFrameId: frameId });
        try {
          const written = await writePromise;
          await notifyUser(ctx.lukit, "快速保存成功", written.path, showNotif);
        } catch (err) {
          await notifyUser(ctx.lukit, "快速保存失败", err instanceof Error ? err.message : String(err), true);
        } finally {
          void ctx.lukit.screen.releaseFrame({ frameId }).catch(() => {});
        }
        return;
      }

      const c = compositeSelectionCanvas();
      if (!c) return;
      const b64Promise = canvasToPngBase64(c);
      await ctx.closeOverlay();
      try {
        const base64 = await b64Promise;
        const written = await ctx.lukit.fs.writeAuthorizedFile({ dirId, fileName, base64 });
        await notifyUser(ctx.lukit, "快速保存成功", written.path, showNotif);
      } catch (err) {
        await notifyUser(ctx.lukit, "快速保存失败", err instanceof Error ? err.message : String(err), true);
      }
    } finally {
      exportInFlight = false;
    }
  }

  async function pinSelection(): Promise<void> {
    const selection = ctx.getSelection();
    if (!selection) return;
    const c = compositeSelectionCanvas();
    if (!c) return;
    try {
      const dataUrl = await canvasToPngDataUrl(c);
      const blobKey = `pin-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
      await ctx.lukit.storage.writeBlob({ key: blobKey, dataUrl });

      const session = ctx.getSession();
      const pr = ctx.rectCssToPhys(selection);
      const absX = (session?.virtualX ?? 0) + pr.x;
      const absY = (session?.virtualY ?? 0) + pr.y;
      const sf = session?.scaleFactor || window.devicePixelRatio || 1;
      const hashParams = new URLSearchParams({
        key: blobKey,
        x: String(absX),
        y: String(absY),
        w: String(pr.w),
        h: String(pr.h),
      });

      const pinWin = await ctx.lukit.window.open({
        pageId: "pin",
        instanceId: blobKey,
        entry: `pin.html#${hashParams.toString()}`,
        mode: "custom",
        width: Math.max(24, Math.round(pr.w / sf)),
        height: Math.max(24, Math.round(pr.h / sf)),
        transparent: true,
        decorations: false,
        alwaysOnTop: true,
        resizable: true,
        excludeFromCapture: true,
        hideOnBlur: false,
        focus: true,
        performanceProfile: "balanced",
      });
      if (pinWin?.label) {
        await ctx.lukit.window
          .setAlwaysOnTop(true, { label: pinWin.label, aboveTaskbar: true })
          .catch(() => {});
      }
      await ctx.closeOverlay();
    } catch (err) {
      ctx.showToast(`贴图失败：${err instanceof Error ? err.message : String(err)}`, 2400);
    }
  }

  async function runOcrOnSelection(): Promise<void> {
    if (!ctx.getSelection() || ocrLoading) return;
    const c = compositeSelectionCanvas();
    if (!c) return;

    ocrLoading = true;
    const settings = ctx.getSettings();
    const silentMode = Boolean(settings.ocrAutoCopyAndClose);
    if (silentMode) {
      ctx.showToast("正在识别文字...", 8000);
    } else {
      ctx.onOcrStateChange({
        loading: true,
        lines: [],
        langLabel: "",
        textResult: "",
        updateDrawer: true,
      });
    }

    try {
      const res = await smartOcrRecognize(ctx.lukit, c);
      ocrLoading = false;
      const text = (res.text || "").trim();
      if (silentMode) {
        if (text) {
          await ctx.lukit.clipboard.write(text);
          await notifyUser(ctx.lukit, "OCR 已自动复制", text.slice(0, 80), settings.showNotification);
          await ctx.closeOverlay();
          return;
        }
        ctx.showToast("未检测到文字，请扩大选区重试", 2200);
        return;
      }
      ctx.onOcrStateChange({
        loading: false,
        lines: res.lines ?? [],
        langLabel: res.language || "auto",
        textResult: text || "(未检测到文字，请尝试扩大选区或确保系统已安装对应语言包)",
        updateDrawer: true,
        refreshSelection: true,
      });
    } catch (err) {
      ocrLoading = false;
      if (silentMode) {
        ctx.showToast(`OCR 失败：${err instanceof Error ? err.message : String(err)}`, 2400);
        return;
      }
      ctx.onOcrStateChange({
        loading: false,
        lines: [],
        langLabel: "",
        textResult: `识别失败：${err instanceof Error ? err.message : String(err)}`,
        updateDrawer: true,
        refreshSelection: true,
      });
    }
  }

  /**
   * 统一启动独立悬浮控制条（长截图 / GIF&MP4 录屏），消除重复的显示器边界计算与窗口清理逻辑
   */
  async function launchLiveHud(mode: "long" | "gif"): Promise<void> {
    const selection = ctx.getSelection();
    if (!selection) return;
    ctx.clearSelectedAnnotation();

    const session = ctx.getSession();
    const pr = ctx.rectCssToPhys(selection);
    const absRect = {
      x: (session?.virtualX ?? 0) + pr.x,
      y: (session?.virtualY ?? 0) + pr.y,
      w: pr.w,
      h: pr.h,
    };
    const cx = absRect.x + absRect.w / 2;
    const cy = absRect.y + absRect.h / 2;
    const matchedDisplay =
      session?.displays && session.displays.length > 0
        ? (session.displays.find(
            (d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height
          ) ?? session.displays[0])
        : null;
    const monPhys = matchedDisplay
      ? { x: matchedDisplay.x, y: matchedDisplay.y, w: matchedDisplay.width, h: matchedDisplay.height }
      : {
          x: session?.virtualX ?? 0,
          y: session?.virtualY ?? 0,
          w: session?.width ?? Math.max(1920, absRect.w),
          h: session?.height ?? Math.max(1080, absRect.h),
        };
    const sf =
      (matchedDisplay?.scaleFactor && matchedDisplay.scaleFactor > 0 ? matchedDisplay.scaleFactor : 0) ||
      (session?.scaleFactor && session.scaleFactor > 0 ? session.scaleFactor : 0) ||
      window.devicePixelRatio ||
      1;

    const selfLabel = ctx.getSelfLabel();
    try {
      const listed = await ctx.lukit.window.list();
      for (const item of listed.items ?? []) {
        if (
          item.label &&
          item.label !== selfLabel &&
          (item.label.includes("long-hud") || item.label.includes("long-frame"))
        ) {
          await ctx.lukit.window.close(item.label).catch(() => {});
        }
      }
    } catch {
      // ignore
    }

    const hudCssW = mode === "gif" ? 650 : 620;
    const hudCssH = 46;
    const hudPhysW = Math.round(hudCssW * sf);
    const hudPhysH = Math.round(hudCssH * sf);
    const pad = Math.round(10 * sf);

    const hudAbsX = Math.max(
      monPhys.x + pad,
      Math.min(monPhys.x + monPhys.w - hudPhysW - pad, absRect.x)
    );
    const hudAbsY =
      absRect.y - hudPhysH - pad >= monPhys.y + 4
        ? absRect.y - hudPhysH - pad
        : absRect.y + absRect.h + pad + hudPhysH <= monPhys.y + monPhys.h - 4
          ? absRect.y + absRect.h + pad
          : monPhys.y + pad;

    const hashParams = new URLSearchParams({
      ...(mode === "gif" ? { mode: "gif" } : {}),
      x: String(absRect.x),
      y: String(absRect.y),
      w: String(absRect.w),
      h: String(absRect.h),
      sf: String(sf),
    });

    try {
      const hudInfo = await ctx.lukit.window.open({
        pageId: "long-hud",
        instanceId: "hud",
        entry: `long-hud.html#${hashParams.toString()}`,
        mode: "custom",
        width: hudCssW,
        height: hudCssH,
        transparent: true,
        decorations: false,
        alwaysOnTop: true,
        resizable: false,
        skipTaskbar: true,
        excludeFromCapture: true,
        ignoreCursorEvents: false,
        focus: true,
        hideOnBlur: false,
        hideMainWindow: false,
        reusable: false,
        performanceProfile: "balanced",
      });
      if (hudInfo?.label && hudInfo.label !== selfLabel) {
        await ctx.lukit.window
          .setBounds({
            label: hudInfo.label,
            x: hudAbsX,
            y: hudAbsY,
            width: hudPhysW,
            height: hudPhysH,
            unit: "physical",
          })
          .catch(() => {});
        await ctx.lukit.window.setIgnoreCursorEvents(false, hudInfo.label).catch(() => {});
        await ctx.lukit.window.setExcludeFromCapture(true, hudInfo.label).catch(() => {});
      }
    } catch (err) {
      await notifyUser(
        ctx.lukit,
        mode === "gif" ? "GIF 录屏启动失败" : "长截图启动失败",
        err instanceof Error ? err.message : String(err),
        true
      );
      return;
    }

    await ctx.closeOverlay();
  }

  function resetOcrLoading(): void {
    ocrLoading = false;
  }

  return {
    compositeSelectionCanvas,
    copySelectionBitmap,
    copySelectionAsFile,
    saveSelectionAs,
    quickSaveSelection,
    pinSelection,
    runOcrOnSelection,
    startLongCapture: () => launchLiveHud("long"),
    startGifRecord: () => launchLiveHud("gif"),
    resetOcrLoading,
  };
}
