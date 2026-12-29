import type { CaptureSessionPayload } from "../sdk";
import type { OverlayPhase, Rect } from "./types";

export interface MagnifierControllerDeps {
  getPhase: () => OverlayPhase;
  getCursorPos: () => { x: number; y: number };
  getRawRgba: () => Uint8ClampedArray | null;
  getSession: () => CaptureSessionPayload | null;
  samplePixelFast: (cssX: number, cssY: number) => [number, number, number];
  cssToPhys: (x: number, y: number) => { x: number; y: number };
  getMonitorForPoint: (x: number, y: number) => Rect;
  getMonitorUiScaleAt: (x: number, y: number) => number;
  formatColor: (r: number, g: number, b: number) => string;
}

export interface MagnifierController {
  mount: (parent: HTMLElement) => void;
  update: () => void;
  hide: () => void;
}

export function createMagnifierController(deps: MagnifierControllerDeps): MagnifierController {
  let magnifierEl: HTMLDivElement | null = null;
  let magCtx: CanvasRenderingContext2D | null = null;
  let magSrcCanvas: HTMLCanvasElement | null = null;
  let magSrcCtx: CanvasRenderingContext2D | null = null;
  let magSrcImg: ImageData | null = null;
  let magCoordEl: HTMLDivElement | null = null;
  let magSwatchEl: HTMLSpanElement | null = null;
  let magColorEl: HTMLSpanElement | null = null;
  let lastPhysX = -99999;
  let lastPhysY = -99999;
  let lastLeft = -99999;
  let lastTop = -99999;
  let lastScale = -1;
  let lastColorStr = "";

  function mount(parent: HTMLElement): void {
    magnifierEl = document.createElement("div");
    magnifierEl.className = "magnifier-box hidden";

    const magCanvas = document.createElement("canvas");
    magCanvas.className = "magnifier-canvas";
    // 15×11 源像素整数 10× 放大至 150×110，中心像素 (7, 5) 严格对齐无半像素偏移
    magCanvas.width = 150;
    magCanvas.height = 110;
    magCtx = magCanvas.getContext("2d")!;
    magCtx.imageSmoothingEnabled = false;

    magSrcCanvas = document.createElement("canvas");
    magSrcCanvas.width = 15;
    magSrcCanvas.height = 11;
    magSrcCtx = magSrcCanvas.getContext("2d")!;
    magSrcImg = magSrcCtx.createImageData(15, 11);

    const meta = document.createElement("div");
    meta.className = "magnifier-meta";
    magCoordEl = document.createElement("div");
    const colorRow = document.createElement("div");
    colorRow.className = "magnifier-color-row";
    magSwatchEl = document.createElement("span");
    magSwatchEl.className = "magnifier-swatch";
    magColorEl = document.createElement("span");
    colorRow.appendChild(magSwatchEl);
    colorRow.appendChild(magColorEl);
    const hint = document.createElement("div");
    hint.className = "magnifier-hint";
    hint.textContent = "C 取色 · Shift 格式 · 滚轮/Tab 切区域";
    meta.appendChild(magCoordEl);
    meta.appendChild(colorRow);
    meta.appendChild(hint);

    magnifierEl.appendChild(magCanvas);
    magnifierEl.appendChild(meta);
    parent.appendChild(magnifierEl);
  }

  function hide(): void {
    magnifierEl?.classList.add("hidden");
    lastPhysX = -99999;
    lastPhysY = -99999;
    lastLeft = -99999;
    lastTop = -99999;
    lastScale = -1;
    lastColorStr = "";
  }

  function update(): void {
    if (!magnifierEl || !magCtx || !magSrcCanvas || !magSrcCtx || !magSrcImg) return;
    const phase = deps.getPhase();
    if (phase !== "idle" && phase !== "selecting") {
      magnifierEl.classList.add("hidden");
      return;
    }
    magnifierEl.classList.remove("hidden");
    const cursorPos = deps.getCursorPos();
    const [r, g, b] = deps.samplePixelFast(cursorPos.x, cursorPos.y);
    const phys = deps.cssToPhys(cursorPos.x, cursorPos.y);
    const mon = deps.getMonitorForPoint(cursorPos.x, cursorPos.y);

    const s = deps.getMonitorUiScaleAt(cursorPos.x, cursorPos.y);
    const boxW = 154 * s;
    const boxH = 174 * s;
    const off = 20 * s;
    const offFlip = 18 * s;
    const pad = 8 * s;
    let left = cursorPos.x + off;
    let top = cursorPos.y + off;
    if (left + boxW > mon.x + mon.w - pad) left = cursorPos.x - boxW - offFlip;
    if (top + boxH > mon.y + mon.h - pad) top = cursorPos.y - boxH - offFlip;
    left = Math.max(mon.x + pad, Math.min(mon.x + mon.w - boxW - pad, left));
    top = Math.max(mon.y + pad, Math.min(mon.y + mon.h - boxH - pad, top));

    const rl = Math.round(left);
    const rt = Math.round(top);
    if (rl !== lastLeft || rt !== lastTop || s !== lastScale) {
      lastLeft = rl;
      lastTop = rt;
      lastScale = s;
      magnifierEl.style.transform = `translate3d(${rl}px, ${rt}px, 0) scale(${s})`;
    }

    const colorStr = deps.formatColor(r, g, b);
    if (phys.x !== lastPhysX || phys.y !== lastPhysY) {
      lastPhysX = phys.x;
      lastPhysY = phys.y;
      const rawRgba = deps.getRawRgba();
      const session = deps.getSession();
      if (rawRgba && session) {
        const sw = session.width;
        const sh = session.height;
        const dst = magSrcImg.data;
        const x0 = phys.x - 7;
        const y0 = phys.y - 5;
        let di = 0;
        for (let dy = 0; dy < 11; dy++) {
          const sy = y0 + dy;
          const inY = sy >= 0 && sy < sh;
          const rowOff = inY ? sy * sw * 4 : 0;
          for (let dx = 0; dx < 15; dx++) {
            const sx = x0 + dx;
            if (inY && sx >= 0 && sx < sw) {
              const si = rowOff + sx * 4;
              dst[di] = rawRgba[si];
              dst[di + 1] = rawRgba[si + 1];
              dst[di + 2] = rawRgba[si + 2];
              dst[di + 3] = 255;
            } else {
              dst[di] = 18;
              dst[di + 1] = 20;
              dst[di + 2] = 26;
              dst[di + 3] = 255;
            }
            di += 4;
          }
        }
        magSrcCtx.putImageData(magSrcImg, 0, 0);
        magCtx.imageSmoothingEnabled = false;
        magCtx.drawImage(magSrcCanvas, 0, 0, 15, 11, 0, 0, 150, 110);
      }

      magCtx.strokeStyle = "rgba(58, 160, 255, 0.95)";
      magCtx.lineWidth = 1.5;
      magCtx.strokeRect(70.5, 50.5, 9, 9);

      if (magCoordEl) magCoordEl.textContent = `${phys.x}, ${phys.y}`;
      if (magSwatchEl) magSwatchEl.style.backgroundColor = `rgb(${r},${g},${b})`;
    }
    if (colorStr !== lastColorStr) {
      lastColorStr = colorStr;
      if (magColorEl) magColorEl.textContent = colorStr;
    }
  }

  return { mount, update, hide };
}
