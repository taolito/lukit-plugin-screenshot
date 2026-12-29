export interface AbsRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface DisplayBox {
  x: number;
  y: number;
  width: number;
  height: number;
  scaleFactor?: number;
}

export const HUD_CSS_HEIGHT = 46;

export function getHudCssWidth(mode: "long" | "gif"): number {
  return mode === "gif" ? 650 : 620;
}

/**
 * 计算长截图 / 录屏悬浮控制条在物理桌面坐标系中的贴边位置，
 * 自动匹配所在显示器并严格防越界，供 overlay/export.ts 与 long-hud 共同复用。
 */
export function computeHudBoundsForRect(
  absRect: AbsRect,
  mode: "long" | "gif",
  displays: readonly DisplayBox[],
  fallbackScaleFactor: number,
  fallbackMonitor?: { x: number; y: number; width: number; height: number } | null
): { x: number; y: number; w: number; h: number; scaleFactor: number } {
  const cx = absRect.x + absRect.w / 2;
  const cy = absRect.y + absRect.h / 2;
  const matchedDisplay =
    displays.length > 0
      ? (displays.find(
          (d) => cx >= d.x && cx < d.x + d.width && cy >= d.y && cy < d.y + d.height
        ) ?? displays[0])
      : null;

  const sf =
    (matchedDisplay?.scaleFactor && matchedDisplay.scaleFactor > 0 ? matchedDisplay.scaleFactor : 0) ||
    (fallbackScaleFactor > 0 ? fallbackScaleFactor : 0) ||
    window.devicePixelRatio ||
    1;

  const hudPhysW = Math.round(getHudCssWidth(mode) * sf);
  const hudPhysH = Math.round(HUD_CSS_HEIGHT * sf);
  const gap = Math.round(10 * sf);

  const mon = matchedDisplay ?? fallbackMonitor ?? null;
  if (mon) {
    const hudAbsX = Math.max(
      mon.x + gap,
      Math.min(mon.x + mon.width - hudPhysW - gap, absRect.x)
    );
    const hudAbsY =
      absRect.y - hudPhysH - gap >= mon.y + 4
        ? absRect.y - hudPhysH - gap
        : absRect.y + absRect.h + gap + hudPhysH <= mon.y + mon.height - 4
          ? absRect.y + absRect.h + gap
          : mon.y + gap;
    return { x: hudAbsX, y: hudAbsY, w: hudPhysW, h: hudPhysH, scaleFactor: sf };
  }

  const hudAbsY =
    absRect.y - hudPhysH - gap >= 4 ? absRect.y - hudPhysH - gap : absRect.y + absRect.h + gap;
  return { x: absRect.x, y: hudAbsY, w: hudPhysW, h: hudPhysH, scaleFactor: sf };
}
