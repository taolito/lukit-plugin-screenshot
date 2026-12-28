import type { ColorFormat } from "../sdk";
import type { Rect } from "./types";

export function normalizeRect(x1: number, y1: number, x2: number, y2: number): Rect {
  return {
    x: Math.min(x1, x2),
    y: Math.min(y1, y2),
    w: Math.abs(x2 - x1),
    h: Math.abs(y2 - y1),
  };
}

export function clampRectToBounds(r: Rect, bounds: Rect): Rect | null {
  const x1 = Math.max(bounds.x, r.x);
  const y1 = Math.max(bounds.y, r.y);
  const x2 = Math.min(bounds.x + bounds.w, r.x + r.w);
  const y2 = Math.min(bounds.y + bounds.h, r.y + r.h);
  if (x2 - x1 < 4 || y2 - y1 < 4) return null;
  return { x: x1, y: y1, w: x2 - x1, h: y2 - y1 };
}

export function rectsAlmostEqual(a: Rect | null, b: Rect | null): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return (
    Math.abs(a.x - b.x) <= 1.5 &&
    Math.abs(a.y - b.y) <= 1.5 &&
    Math.abs(a.w - b.w) <= 1.5 &&
    Math.abs(a.h - b.h) <= 1.5
  );
}

export function pointInRect(r: Rect, x: number, y: number): boolean {
  return x >= r.x && x <= r.x + r.w && y >= r.y && y <= r.y + r.h;
}

export function distPointToRect(x: number, y: number, r: Rect): number {
  const dx = x < r.x ? r.x - x : x > r.x + r.w ? x - (r.x + r.w) : 0;
  const dy = y < r.y ? r.y - y : y > r.y + r.h ? y - (r.y + r.h) : 0;
  return Math.hypot(dx, dy);
}

export function pointToSegDist(px: number, py: number, x1: number, y1: number, x2: number, y2: number): number {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  if (len2 < 1e-4) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / len2));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

export function getHandles(r: Rect): Array<{ id: string; x: number; y: number }> {
  const mx = r.x + r.w / 2;
  const my = r.y + r.h / 2;
  return [
    { id: "nw", x: r.x, y: r.y },
    { id: "n", x: mx, y: r.y },
    { id: "ne", x: r.x + r.w, y: r.y },
    { id: "e", x: r.x + r.w, y: my },
    { id: "se", x: r.x + r.w, y: r.y + r.h },
    { id: "s", x: mx, y: r.y + r.h },
    { id: "sw", x: r.x, y: r.y + r.h },
    { id: "w", x: r.x, y: my },
  ];
}

export function hitHandle(r: Rect, x: number, y: number): string {
  for (const h of getHandles(r)) {
    if (Math.hypot(h.x - x, h.y - y) <= 9) return h.id;
  }
  return "";
}

export function findMonitorForPoint(monitorRectsCss: Rect[], x: number, y: number): Rect {
  for (const m of monitorRectsCss) {
    if (x >= m.x && x < m.x + m.w && y >= m.y && y < m.y + m.h) {
      return m;
    }
  }
  return monitorRectsCss[0] ?? { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
}

export function findMonitorForRect(monitorRectsCss: Rect[], r: Rect): Rect {
  return findMonitorForPoint(monitorRectsCss, r.x + r.w / 2, r.y + r.h / 2);
}

/**
 * 异构多屏混合 DPI 补偿系数：
 * 虚拟桌面全屏 WebView2 单窗口仅拥有主屏 devicePixelRatio，
 * 在低缩放副屏上按 targetMonitorScale / virtualWindowScale 补偿浮层与边框视觉尺寸。
 */
export function computeMonitorUiScaleAt(
  monitorRectsCss: Rect[],
  monitorScales: number[],
  winScale: number,
  x: number,
  y: number
): number {
  if (!Number.isFinite(winScale) || winScale <= 0) return 1;
  let monScale = winScale;
  for (let i = 0; i < monitorRectsCss.length; i++) {
    const m = monitorRectsCss[i];
    if (x >= m.x && x < m.x + m.w && y >= m.y && y < m.y + m.h) {
      monScale = monitorScales[i] ?? winScale;
      break;
    }
  }
  const ratio = monScale / winScale;
  return Math.max(0.35, Math.min(2.5, Math.round(ratio * 1000) / 1000));
}

export function rgbToHex(r: number, g: number, b: number): string {
  const h = (n: number) => n.toString(16).padStart(2, "0").toUpperCase();
  return `#${h(r)}${h(g)}${h(b)}`;
}

export function rgbToHsl(r: number, g: number, b: number): string {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = (gn - bn) / d + (gn < bn ? 6 : 0);
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h *= 60;
  }
  return `hsl(${Math.round(h)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
}

export function formatColor(r: number, g: number, b: number, fmt: ColorFormat): string {
  if (fmt === "RGB") return `rgb(${r}, ${g}, ${b})`;
  if (fmt === "HSL") return rgbToHsl(r, g, b);
  return rgbToHex(r, g, b);
}
