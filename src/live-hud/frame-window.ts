import type { LukitClient } from "@taolito/lukit-plugin-sdk";
import { createLatestRunner } from "../async-queue";
import { computeHudBoundsForRect, type AbsRect, type DisplayBox } from "./geometry";

const FRAME_BORDER_PAD = 3; // 2px 边框 + 1px 外描边完全落在截取区域之外

export interface BorderFrameControllerDeps {
  lukit: LukitClient;
  mode: "long" | "gif";
  getSelfLabel: () => string | undefined;
  isAlive: () => boolean;
  isEditable: () => boolean;
  getRect: () => AbsRect;
  setRect: (next: AbsRect) => void;
  getScaleFactor: () => number;
  setScaleFactor: (sf: number) => void;
  getDisplays: () => readonly DisplayBox[];
  onRectSizeChanged: () => void;
}

export interface BorderFrameController {
  open: (opts?: { forceRecordingBorder?: boolean }) => Promise<string | null>;
  syncHudFromFrameBounds: (
    physicalX: number,
    physicalY: number,
    physicalWidth?: number,
    physicalHeight?: number,
    frameSf?: number
  ) => void;
  transitionToRecordingBorder: () => Promise<AbsRect>;
  closeAll: () => Promise<void>;
  cancelPendingHudMove: () => void;
}

export function createBorderFrameController(
  deps: BorderFrameControllerDeps
): BorderFrameController {
  let frameLabel: string | null = null;
  let openSeq = 0;
  let lastSyncedX: number | null = null;
  let lastSyncedY: number | null = null;
  let lastSyncedW: number | null = null;
  let lastSyncedH: number | null = null;

  const hudMoveRunner = createLatestRunner<{ x: number; y: number; w: number; h: number }>(
    async (target) => {
      const selfLabel = deps.getSelfLabel();
      if (!selfLabel || !deps.isAlive()) return;
      await deps.lukit.window
        .setBounds({
          label: selfLabel,
          x: target.x,
          y: target.y,
          width: target.w,
          height: target.h,
          unit: "physical",
        })
        .catch(() => {});
    }
  );

  function syncHudFromFrameBounds(
    physicalX: number,
    physicalY: number,
    physicalWidth?: number,
    physicalHeight?: number,
    frameSf?: number
  ): void {
    const curRect = deps.getRect();
    const rx = Math.round(physicalX);
    const ry = Math.round(physicalY);
    const rw =
      typeof physicalWidth === "number" && Number.isFinite(physicalWidth) && physicalWidth >= 32
        ? Math.round(physicalWidth)
        : curRect.w + FRAME_BORDER_PAD * 2;
    const rh =
      typeof physicalHeight === "number" && Number.isFinite(physicalHeight) && physicalHeight >= 32
        ? Math.round(physicalHeight)
        : curRect.h + FRAME_BORDER_PAD * 2;

    if (
      lastSyncedX === rx &&
      lastSyncedY === ry &&
      lastSyncedW === rw &&
      lastSyncedH === rh
    ) {
      return;
    }
    const sizeChanged = lastSyncedW !== rw || lastSyncedH !== rh;
    lastSyncedX = rx;
    lastSyncedY = ry;
    lastSyncedW = rw;
    lastSyncedH = rh;

    const nextRect: AbsRect = {
      x: rx + FRAME_BORDER_PAD,
      y: ry + FRAME_BORDER_PAD,
      w: Math.max(32, rw - FRAME_BORDER_PAD * 2),
      h: Math.max(32, rh - FRAME_BORDER_PAD * 2),
    };
    deps.setRect(nextRect);
    if (sizeChanged && deps.isEditable()) {
      deps.onRectSizeChanged();
    }

    const hudBounds = computeHudBoundsForRect(
      nextRect,
      deps.mode,
      deps.getDisplays(),
      frameSf && frameSf > 0 ? frameSf : deps.getScaleFactor()
    );
    deps.setScaleFactor(hudBounds.scaleFactor);
    hudMoveRunner.enqueue({
      x: hudBounds.x,
      y: hudBounds.y,
      w: hudBounds.w,
      h: hudBounds.h,
    });
  }

  async function open(opts?: { forceRecordingBorder?: boolean }): Promise<string | null> {
    const seq = ++openSeq;
    const rect = deps.getRect();
    const fx = rect.x - FRAME_BORDER_PAD;
    const fy = rect.y - FRAME_BORDER_PAD;
    const fw = rect.w + FRAME_BORDER_PAD * 2;
    const fh = rect.h + FRAME_BORDER_PAD * 2;
    try {
      const selfLabel = deps.getSelfLabel();
      const editable = !opts?.forceRecordingBorder && deps.isEditable();
      const instanceId = opts?.forceRecordingBorder
        ? "border-rec"
        : editable
          ? "border-edit"
          : "border";
      const frameEntry = editable
        ? `long-frame.html#mode=${deps.mode === "gif" ? "gif-ready" : "long-ready"}&hud=${encodeURIComponent(selfLabel ?? "")}`
        : deps.mode === "gif"
          ? "long-frame.html#mode=gif"
          : "long-frame.html#mode=long";
      const sf = deps.getScaleFactor() || 1;
      const info = await deps.lukit.window.open({
        pageId: "long-frame",
        instanceId,
        entry: frameEntry,
        mode: "custom",
        width: Math.max(32, Math.round(fw / sf)),
        height: Math.max(32, Math.round(fh / sf)),
        transparent: true,
        decorations: false,
        alwaysOnTop: true,
        resizable: false,
        skipTaskbar: true,
        excludeFromCapture: true,
        ignoreCursorEvents: !editable,
        focus: false,
        hideOnBlur: false,
        hideMainWindow: false,
        reusable: false,
        performanceProfile: "low-memory",
      });
      if (!info?.label || (selfLabel && info.label === selfLabel)) {
        return null;
      }
      if (seq !== openSeq || !deps.isAlive()) {
        await deps.lukit.window.close(info.label).catch(() => {});
        return null;
      }
      frameLabel = info.label;
      await deps.lukit.window
        .setBounds({
          label: info.label,
          x: fx,
          y: fy,
          width: fw,
          height: fh,
          unit: "physical",
        })
        .catch(() => {});
      // 仅在创建期指定 ignoreCursorEvents，不在已显示透明窗上动态翻转，避免 DirectComposition 叠 WS_EX_LAYERED 变透明不可见
      await deps.lukit.window.setExcludeFromCapture(true, info.label).catch(() => {});
      lastSyncedX = fx;
      lastSyncedY = fy;
      lastSyncedW = fw;
      lastSyncedH = fh;
      return info.label;
    } catch {
      return null;
    }
  }

  /**
   * 统一锁定用户拖动/缩放后的最新物理选区，并无缝切换为「出生即穿透」的录制/长截图态边框窗。
   */
  async function transitionToRecordingBorder(): Promise<AbsRect> {
    hudMoveRunner.cancel();
    const oldEditLabel = frameLabel;
    if (oldEditLabel) {
      try {
        const b = await deps.lukit.window.getBounds(oldEditLabel);
        if (b && Number.isFinite(b.physicalX) && Number.isFinite(b.physicalY)) {
          const cur = deps.getRect();
          const nextW =
            Number.isFinite(b.physicalWidth) && b.physicalWidth >= 32
              ? Math.max(32, Math.round(b.physicalWidth - FRAME_BORDER_PAD * 2))
              : cur.w;
          const nextH =
            Number.isFinite(b.physicalHeight) && b.physicalHeight >= 32
              ? Math.max(32, Math.round(b.physicalHeight - FRAME_BORDER_PAD * 2))
              : cur.h;
          syncHudFromFrameBounds(
            b.physicalX,
            b.physicalY,
            b.physicalWidth,
            b.physicalHeight,
            b.scaleFactor
          );
          deps.setRect({
            x: Math.round(b.physicalX + FRAME_BORDER_PAD),
            y: Math.round(b.physicalY + FRAME_BORDER_PAD),
            w: nextW,
            h: nextH,
          });
        }
      } catch {
        // 保留当前 rect
      }
    }

    const recLabel = await open({ forceRecordingBorder: true });
    if (oldEditLabel && oldEditLabel !== recLabel) {
      await deps.lukit.window.close(oldEditLabel).catch(() => {});
    }
    return deps.getRect();
  }

  async function closeAll(): Promise<void> {
    openSeq++;
    hudMoveRunner.cancel();
    const targets = new Set<string>([
      "plugin-win-screenshot-long-frame-border",
      "plugin-win-screenshot-long-frame-border-edit",
      "plugin-win-screenshot-long-frame-border-rec",
    ]);
    if (frameLabel) {
      targets.add(frameLabel);
      frameLabel = null;
    }
    try {
      const listed = await deps.lukit.window.list();
      for (const item of listed.items ?? []) {
        if (item.label && item.label.includes("long-frame")) {
          targets.add(item.label);
        }
      }
    } catch {
      // ignore
    }
    const selfLabel = deps.getSelfLabel();
    for (const lbl of targets) {
      if (selfLabel && lbl === selfLabel) continue;
      await deps.lukit.window.close(lbl).catch(() => {});
    }
  }

  return {
    open,
    syncHudFromFrameBounds,
    transitionToRecordingBorder,
    closeAll,
    cancelPendingHudMove: () => hudMoveRunner.cancel(),
  };
}
