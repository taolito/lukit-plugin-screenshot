import { wasmApplyFilterInPlace } from "../wasm-bridge";
import { normalizeRect, pointToSegDist } from "./geometry";
import type { Annotation, Rect, ToolKind } from "./types";

let annoIdSeq = 1;
export function nextAnnoId(): string {
  return `a-${annoIdSeq++}`;
}

export function cloneAnnotation(a: Annotation): Annotation {
  return {
    ...a,
    points: a.points ? a.points.map((pt) => ({ ...pt })) : undefined,
  };
}

export function cloneAnnotations(list: Annotation[]): Annotation[] {
  return list.map(cloneAnnotation);
}

export function hasFilteredAnnotations(list: Annotation[]): boolean {
  return list.some((a) => a.kind === "mosaic" || a.kind === "blur");
}

export function isAnnotationInteractive(a: Annotation, activeTool: ToolKind): boolean {
  if (a.kind === "pen" || a.kind === "highlighter") return false;
  return activeTool === a.kind;
}

function unionRects(a: Rect | null, b: Rect | null): Rect | null {
  if (!a) return b;
  if (!b) return a;
  const x1 = Math.min(a.x, b.x);
  const y1 = Math.min(a.y, b.y);
  const x2 = Math.max(a.x + a.w, b.x + b.w);
  const y2 = Math.max(a.y + a.h, b.y + b.h);
  return { x: x1, y: y1, w: Math.max(1, x2 - x1), h: Math.max(1, y2 - y1) };
}

/**
 * 局部脏矩形 CPU-RAM 马赛克/模糊重建：
 * - 仅从内存 origImageData 拷贝「上次脏区 ∪ 本次滤镜区」的最小包围盒，0 次 GPU getImageData 回读；
 * - 仅上传脏矩形到 bgCtx，彻底避免双屏 4K 每次重绘上传 30-66MB 全屏纹理！
 */
export async function rebuildFilteredLayer(
  origImageData: ImageData | null,
  bgCtx: CanvasRenderingContext2D,
  annotations: Annotation[],
  rectCssToPhys: (r: Rect) => Rect,
  prevDirtyRect: Rect | null
): Promise<Rect | null> {
  if (!origImageData) return null;

  const pixelEffects: Array<{ kind: "mosaic" | "blur"; rect: Rect; strength: number }> = [];
  let curBounds: Rect | null = null;

  for (const a of annotations) {
    if (a.kind !== "mosaic" && a.kind !== "blur") continue;
    const r = rectCssToPhys(normalizeRect(a.x1, a.y1, a.x2, a.y2));
    if (r.w < 2 || r.h < 2) continue;
    pixelEffects.push({
      kind: a.kind,
      rect: r,
      strength: a.kind === "mosaic" ? Math.max(4, Math.round(a.strokeWidth)) : Math.max(3, Math.round(a.strokeWidth * 0.7)),
    });
    curBounds = unionRects(curBounds, r);
  }

  const dirty = unionRects(prevDirtyRect, curBounds);
  if (!dirty) return null;

  // 无任何马赛克/模糊时，仅用 7 参数 putImageData 局部恢复旧脏区即可，零全屏纹理上传
  if (pixelEffects.length === 0) {
    bgCtx.putImageData(origImageData, 0, 0, dirty.x, dirty.y, dirty.w, dirty.h);
    return null;
  }

  const srcW = origImageData.width;
  const srcH = origImageData.height;
  const ux = Math.max(0, Math.min(srcW - 1, dirty.x));
  const uy = Math.max(0, Math.min(srcH - 1, dirty.y));
  const uw = Math.max(1, Math.min(srcW - ux, dirty.w));
  const uh = Math.max(1, Math.min(srcH - uy, dirty.h));

  // 直接从 CPU 侧 origImageData 拷贝局部脏矩形，彻底免除 GPU -> CPU readback 停顿
  const roiBuf = new Uint8ClampedArray(uw * uh * 4);
  const srcData = origImageData.data;
  const srcStride = srcW * 4;
  const dstStride = uw * 4;
  for (let row = 0; row < uh; row++) {
    const srcOff = (uy + row) * srcStride + ux * 4;
    roiBuf.set(srcData.subarray(srcOff, srcOff + dstStride), row * dstStride);
  }

  for (const fx of pixelEffects) {
    const localRect = {
      x: fx.rect.x - ux,
      y: fx.rect.y - uy,
      w: fx.rect.w,
      h: fx.rect.h,
    };
    await wasmApplyFilterInPlace(fx.kind, roiBuf, uw, uh, localRect, fx.strength);
  }

  bgCtx.putImageData(new ImageData(roiBuf, uw, uh), ux, uy);
  return curBounds;
}

let measureCtx: CanvasRenderingContext2D | null = null;
export function measureTextBox(text: string, fontSize: number): { w: number; h: number } {
  if (!measureCtx) {
    const c = document.createElement("canvas");
    measureCtx = c.getContext("2d");
  }
  if (!measureCtx) return { w: Math.max(24, text.length * fontSize * 0.7), h: Math.round(fontSize * 1.3) };
  measureCtx.font = `600 ${fontSize}px "Segoe UI", "Microsoft YaHei", sans-serif`;
  const m = measureCtx.measureText(text || " ");
  return {
    w: Math.max(18, Math.ceil(m.width) + 6),
    h: Math.max(18, Math.ceil(fontSize * 1.28)),
  };
}

export function getAnnotationBounds(a: Annotation): {
  x: number;
  y: number;
  w: number;
  h: number;
  cx: number;
  cy: number;
} {
  if (a.kind === "text") {
    const fs = a.fontSize ?? Math.max(14, a.strokeWidth * 5);
    const sz = a.textW && a.textH ? { w: a.textW, h: a.textH } : measureTextBox(a.text ?? "", fs);
    a.textW = sz.w;
    a.textH = sz.h;
    return { x: a.x1, y: a.y1, w: sz.w, h: sz.h, cx: a.x1 + sz.w / 2, cy: a.y1 + sz.h / 2 };
  }
  if (a.kind === "step") {
    const r = Math.max(10, a.strokeWidth || 14);
    return { x: a.x1 - r, y: a.y1 - r, w: r * 2, h: r * 2, cx: a.x1, cy: a.y1 };
  }
  if (a.kind === "pen" || a.kind === "highlighter") {
    const pts = a.points ?? [{ x: a.x1, y: a.y1 }];
    let minX = Infinity,
      minY = Infinity,
      maxX = -Infinity,
      maxY = -Infinity;
    for (const pt of pts) {
      if (pt.x < minX) minX = pt.x;
      if (pt.y < minY) minY = pt.y;
      if (pt.x > maxX) maxX = pt.x;
      if (pt.y > maxY) maxY = pt.y;
    }
    const pad = Math.max(6, a.strokeWidth * (a.kind === "highlighter" ? 2.2 : 1));
    const x = minX - pad;
    const y = minY - pad;
    const w = Math.max(16, maxX - minX + pad * 2);
    const h = Math.max(16, maxY - minY + pad * 2);
    return { x, y, w, h, cx: x + w / 2, cy: y + h / 2 };
  }
  const minX = Math.min(a.x1, a.x2);
  const minY = Math.min(a.y1, a.y2);
  const w = Math.max(12, Math.abs(a.x2 - a.x1));
  const h = Math.max(12, Math.abs(a.y2 - a.y1));
  return { x: minX, y: minY, w, h, cx: minX + w / 2, cy: minY + h / 2 };
}

export function worldToLocal(a: Annotation, wx: number, wy: number): { x: number; y: number } {
  const b = getAnnotationBounds(a);
  const rot = a.rotation || 0;
  if (Math.abs(rot) < 1e-4) return { x: wx, y: wy };
  const dx = wx - b.cx;
  const dy = wy - b.cy;
  const c = Math.cos(-rot);
  const s = Math.sin(-rot);
  return { x: b.cx + dx * c - dy * s, y: b.cy + dx * s + dy * c };
}

export function hitTestAnnotation(a: Annotation, wx: number, wy: number): boolean {
  const pt = worldToLocal(a, wx, wy);
  const b = getAnnotationBounds(a);
  if (a.kind === "pen" || a.kind === "highlighter") {
    return false;
  }
  if (a.kind === "line") {
    const tol = Math.max(8, a.strokeWidth / 2 + 5);
    return pointToSegDist(pt.x, pt.y, a.x1, a.y1, a.x2, a.y2) <= tol;
  }
  if (a.kind === "arrow") {
    const tol = Math.max(8, a.strokeWidth / 2 + 5);
    if (pointToSegDist(pt.x, pt.y, a.x1, a.y1, a.x2, a.y2) <= tol) return true;
    const head = Math.max(12, a.strokeWidth * 4);
    const angle = Math.atan2(a.y2 - a.y1, a.x2 - a.x1);
    const lx = a.x2 - head * Math.cos(angle - Math.PI / 6);
    const ly = a.y2 - head * Math.sin(angle - Math.PI / 6);
    const rx = a.x2 - head * Math.cos(angle + Math.PI / 6);
    const ry = a.y2 - head * Math.sin(angle + Math.PI / 6);
    return (
      pointToSegDist(pt.x, pt.y, a.x2, a.y2, lx, ly) <= tol ||
      pointToSegDist(pt.x, pt.y, a.x2, a.y2, rx, ry) <= tol ||
      pointToSegDist(pt.x, pt.y, lx, ly, rx, ry) <= tol
    );
  }
  if (a.kind === "ellipse") {
    const dx = pt.x - b.cx;
    const dy = pt.y - b.cy;
    const rx = Math.max(1, b.w / 2);
    const ry = Math.max(1, b.h / 2);
    const tol = Math.max(7, a.strokeWidth / 2 + 5);
    const outerRx = rx + tol;
    const outerRy = ry + tol;
    const outerVal = (dx * dx) / (outerRx * outerRx) + (dy * dy) / (outerRy * outerRy);
    if (outerVal > 1) return false;
    const innerRx = rx - tol;
    const innerRy = ry - tol;
    if (innerRx <= 0 || innerRy <= 0) return true;
    const innerVal = (dx * dx) / (innerRx * innerRx) + (dy * dy) / (innerRy * innerRy);
    return innerVal >= 1;
  }
  if (a.kind === "rect") {
    const tol = Math.max(7, a.strokeWidth / 2 + 5);
    const inOuter =
      pt.x >= b.x - tol && pt.x <= b.x + b.w + tol && pt.y >= b.y - tol && pt.y <= b.y + b.h + tol;
    if (!inOuter) return false;
    const inInner =
      b.w > tol * 2 &&
      b.h > tol * 2 &&
      pt.x > b.x + tol &&
      pt.x < b.x + b.w - tol &&
      pt.y > b.y + tol &&
      pt.y < b.y + b.h - tol;
    return !inInner;
  }
  if (a.kind === "step") {
    return Math.hypot(pt.x - b.cx, pt.y - b.cy) <= Math.max(14, b.w / 2 + 5);
  }
  if (a.kind === "text" || a.kind === "mosaic" || a.kind === "blur") {
    return pt.x >= b.x - 6 && pt.x <= b.x + b.w + 6 && pt.y >= b.y - 6 && pt.y <= b.y + b.h + 6;
  }
  return false;
}

export function findTopAnnotationAt(
  annotations: Annotation[],
  activeTool: ToolKind,
  wx: number,
  wy: number
): Annotation | null {
  for (let i = annotations.length - 1; i >= 0; i--) {
    const a = annotations[i];
    if (isAnnotationInteractive(a, activeTool) && hitTestAnnotation(a, wx, wy)) return a;
  }
  return null;
}

export function hitAnnotationHandle(a: Annotation, wx: number, wy: number): string {
  const pt = worldToLocal(a, wx, wy);
  const b = getAnnotationBounds(a);
  if (a.kind !== "mosaic" && a.kind !== "blur") {
    if (Math.hypot(pt.x - b.cx, pt.y - (b.y - 24)) <= 10) return "rotate";
  }
  if (a.kind === "arrow" || a.kind === "line") {
    if (Math.hypot(pt.x - a.x1, pt.y - a.y1) <= 10) return "p1";
    if (Math.hypot(pt.x - a.x2, pt.y - a.y2) <= 10) return "p2";
  }
  const corners: Array<[string, number, number]> = [
    ["nw", b.x, b.y],
    ["ne", b.x + b.w, b.y],
    ["se", b.x + b.w, b.y + b.h],
    ["sw", b.x, b.y + b.h],
  ];
  for (const [id, hx, hy] of corners) {
    if (Math.hypot(pt.x - hx, pt.y - hy) <= 9) return id;
  }
  return "";
}

export function cursorForResizeHandle(handle: string, rotationRad = 0): string {
  const baseAngles: Record<string, number> = {
    e: 0,
    w: 0,
    se: 45,
    nw: 45,
    s: 90,
    n: 90,
    sw: 135,
    ne: 135,
  };
  const base = baseAngles[handle];
  if (base === undefined) return "grab";
  const deg = (((base + (rotationRad * 180) / Math.PI) % 180) + 180) % 180;
  if (deg < 22.5 || deg >= 157.5) return "ew-resize";
  if (deg < 67.5) return "nwse-resize";
  if (deg < 112.5) return "ns-resize";
  return "nesw-resize";
}

export function drawAnnotationSelection(
  ctx: CanvasRenderingContext2D,
  a: Annotation,
  sx: number,
  sy: number
): void {
  const b = getAnnotationBounds(a);
  ctx.save();
  ctx.translate(b.cx * sx, b.cy * sy);
  if (a.rotation) ctx.rotate(a.rotation);
  ctx.translate(-b.cx * sx, -b.cy * sy);

  ctx.strokeStyle = "#3aa0ff";
  ctx.lineWidth = Math.max(1, sx);
  ctx.setLineDash([4 * sx, 3 * sx]);
  ctx.strokeRect(b.x * sx, b.y * sy, b.w * sx, b.h * sy);
  ctx.setLineDash([]);

  if (a.kind !== "mosaic" && a.kind !== "blur") {
    const topY = b.y * sy;
    const rotY = (b.y - 24) * sy;
    ctx.beginPath();
    ctx.moveTo(b.cx * sx, topY);
    ctx.lineTo(b.cx * sx, rotY);
    ctx.stroke();

    ctx.fillStyle = "#ffffff";
    ctx.strokeStyle = "#0f6cbd";
    ctx.lineWidth = Math.max(1.2, 1.2 * sx);
    ctx.beginPath();
    ctx.arc(b.cx * sx, rotY, Math.max(4, 4.5 * sx), 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }

  const hr = Math.max(3.2, 3.6 * sx);
  const handles: Array<[number, number]> =
    a.kind === "arrow" || a.kind === "line"
      ? [
          [a.x1, a.y1],
          [a.x2, a.y2],
        ]
      : [
          [b.x, b.y],
          [b.x + b.w, b.y],
          [b.x + b.w, b.y + b.h],
          [b.x, b.y + b.h],
        ];
  ctx.fillStyle = "#ffffff";
  ctx.strokeStyle = "#0f6cbd";
  ctx.lineWidth = Math.max(1.2, 1.2 * sx);
  for (const [hx, hy] of handles) {
    ctx.beginPath();
    ctx.arc(hx * sx, hy * sy, hr, 0, Math.PI * 2);
    ctx.fill();
    ctx.stroke();
  }
  ctx.restore();
}

export function drawAnnotation(
  ctx: CanvasRenderingContext2D,
  a: Annotation,
  sx: number,
  sy: number
): void {
  if (a.kind === "mosaic" || a.kind === "blur") return;
  ctx.save();
  if (a.rotation) {
    const b = getAnnotationBounds(a);
    ctx.translate(b.cx * sx, b.cy * sy);
    ctx.rotate(a.rotation);
    ctx.translate(-b.cx * sx, -b.cy * sy);
  }
  ctx.strokeStyle = a.color;
  ctx.fillStyle = a.color;
  ctx.lineWidth = a.strokeWidth * sx;
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  const x1 = a.x1 * sx;
  const y1 = a.y1 * sy;
  const x2 = a.x2 * sx;
  const y2 = a.y2 * sy;

  if (a.kind === "rect") {
    ctx.strokeRect(Math.min(x1, x2), Math.min(y1, y2), Math.abs(x2 - x1), Math.abs(y2 - y1));
  } else if (a.kind === "ellipse") {
    const cx = (x1 + x2) / 2;
    const cy = (y1 + y2) / 2;
    const rx = Math.abs(x2 - x1) / 2;
    const ry = Math.abs(y2 - y1) / 2;
    ctx.beginPath();
    ctx.ellipse(cx, cy, rx, ry, 0, 0, Math.PI * 2);
    ctx.stroke();
  } else if (a.kind === "line") {
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
  } else if (a.kind === "arrow") {
    const head = Math.max(12, a.strokeWidth * 4) * sx;
    const angle = Math.atan2(y2 - y1, x2 - x1);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.beginPath();
    ctx.moveTo(x2, y2);
    ctx.lineTo(x2 - head * Math.cos(angle - Math.PI / 6), y2 - head * Math.sin(angle - Math.PI / 6));
    ctx.lineTo(x2 - head * Math.cos(angle + Math.PI / 6), y2 - head * Math.sin(angle + Math.PI / 6));
    ctx.closePath();
    ctx.fill();
  } else if (a.kind === "pen" || a.kind === "highlighter") {
    if (a.kind === "highlighter") {
      ctx.globalAlpha = 0.36;
      ctx.lineWidth = a.strokeWidth * 4.5 * sx;
    }
    const pts = a.points ?? [];
    if (pts.length > 1) {
      ctx.beginPath();
      ctx.moveTo(pts[0].x * sx, pts[0].y * sy);
      for (let i = 1; i < pts.length; i++) {
        ctx.lineTo(pts[i].x * sx, pts[i].y * sy);
      }
      ctx.stroke();
    }
  } else if (a.kind === "text" && a.text) {
    const fs = a.fontSize ?? Math.max(14, a.strokeWidth * 5);
    const fontSize = fs * sx;
    ctx.font = `600 ${fontSize}px "Segoe UI", "Microsoft YaHei", sans-serif`;
    ctx.textBaseline = "top";
    ctx.fillText(a.text, x1, y1);
  } else if (a.kind === "step") {
    const r = Math.max(10, a.strokeWidth || 14) * sx;
    ctx.beginPath();
    ctx.arc(x1, y1, r, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = "#ffffff";
    ctx.font = `700 ${Math.round(r * 0.96)}px "Segoe UI", sans-serif`;
    ctx.textAlign = "center";
    ctx.textBaseline = "middle";
    ctx.fillText(String(a.stepNum ?? 1), x1, y1 + 1);
  }
  ctx.restore();
}
