import type { LukitClient } from "@taolito/lukit-plugin-sdk";
import {
  buildTimestampName,
  canvasToPngBase64,
  notifyUser,
  type PluginSettings,
} from "../sdk";
import {
  wasmFindHorizontalOverlapBidirectional,
  wasmFindVerticalOverlapBidirectional,
} from "../wasm-bridge";
import { captureRegionRawRgbaAbs } from "./capture";
import type { BorderFrameController } from "./frame-window";
import type { AbsRect } from "./geometry";

const MAX_LONG_DIM = 16000;

interface VerticalStrip {
  rgba: Uint8ClampedArray;
  w: number;
  yStart: number;
  h: number;
}

interface HorizontalStrip {
  rgba: Uint8ClampedArray;
  srcW: number;
  h: number;
  xStart: number;
  w: number;
}

function isFrameNearlyIdentical(
  a: Uint8ClampedArray,
  b: Uint8ClampedArray,
  w: number,
  h: number
): boolean {
  if (a.byteLength !== b.byteLength || w < 16 || h < 16) return false;
  const marginX = Math.min(40, Math.floor(w / 14));
  const marginY = Math.min(40, Math.floor(h / 14));
  const x0 = marginX;
  const x1 = Math.max(x0 + 8, w - marginX);
  const y0 = marginY;
  const y1 = Math.max(y0 + 8, h - marginY);
  const stepX = Math.max(1, Math.floor((x1 - x0) / 80));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 64));

  let diffSum = 0;
  let changedPx = 0;
  let totalPx = 0;
  for (let y = y0; y < y1; y += stepY) {
    const rowOff = y * w * 4;
    for (let x = x0; x < x1; x += stepX) {
      const idx = rowOff + x * 4;
      const d =
        Math.abs(a[idx] - b[idx]) +
        Math.abs(a[idx + 1] - b[idx + 1]) +
        Math.abs(a[idx + 2] - b[idx + 2]);
      diffSum += d;
      if (d > 20) changedPx++;
      totalPx++;
    }
  }
  if (totalPx === 0) return true;
  return diffSum / (totalPx * 3) < 0.35 && changedPx / totalPx < 0.002;
}

/** 在垂直重叠带中部 [20%..80%] 寻找最小像素差 + 低梯度空白间隙行，O(overlap × 64) 零内存分配 */
function findBestVerticalSeamCut(
  top: Uint8ClampedArray,
  topH: number,
  bot: Uint8ClampedArray,
  botH: number,
  w: number,
  overlap: number
): number {
  const ov = Math.min(overlap, topH, botH);
  const cutLo = Math.floor((ov * 20) / 100);
  const cutHi = Math.max(cutLo, Math.floor((ov * 80) / 100));
  const marginX = Math.min(64, Math.floor(w / 10));
  const xStart = marginX;
  const xEnd = Math.max(xStart + 8, w - marginX);
  const xStep = Math.max(1, Math.floor((xEnd - xStart) / 64));
  const rowBytes = w * 4;
  const topBase = topH - ov;

  let bestCut = (cutLo + cutHi) >> 1;
  let bestCost = Number.MAX_SAFE_INTEGER;

  for (let r = cutLo; r <= cutHi; r++) {
    const ty = topBase + r;
    const by = r;
    if (ty >= topH || by >= botH) continue;
    const tOff = ty * rowBytes;
    const bOff = by * rowBytes;
    let diff = 0;
    let grad = 0;
    let prevLuma = -1;
    for (let x = xStart; x < xEnd; x += xStep) {
      const ti = tOff + x * 4;
      const bi = bOff + x * 4;
      diff +=
        Math.abs(top[ti] - bot[bi]) +
        Math.abs(top[ti + 1] - bot[bi + 1]) +
        Math.abs(top[ti + 2] - bot[bi + 2]);
      const luma = (top[ti] + top[ti + 1] + top[ti + 2]) / 3;
      if (prevLuma >= 0) grad += Math.abs(luma - prevLuma);
      prevLuma = luma;
    }
    const cost = diff * 16 + grad;
    if (cost < bestCost) {
      bestCost = cost;
      bestCut = r;
    }
  }
  return bestCut;
}

/** 在水平重叠带中部 [20%..80%] 寻找最小像素差 + 低梯度空白间隙列，O(overlap × 64) 零内存分配 */
function findBestHorizontalSeamCut(
  left: Uint8ClampedArray,
  leftW: number,
  right: Uint8ClampedArray,
  rightW: number,
  h: number,
  overlap: number
): number {
  const ov = Math.min(overlap, leftW, rightW);
  const cutLo = Math.floor((ov * 20) / 100);
  const cutHi = Math.max(cutLo, Math.floor((ov * 80) / 100));
  const marginY = Math.min(64, Math.floor(h / 10));
  const yStart = marginY;
  const yEnd = Math.max(yStart + 8, h - marginY);
  const yStep = Math.max(1, Math.floor((yEnd - yStart) / 64));
  const leftBase = leftW - ov;

  let bestCut = (cutLo + cutHi) >> 1;
  let bestCost = Number.MAX_SAFE_INTEGER;

  for (let c = cutLo; c <= cutHi; c++) {
    const lx = leftBase + c;
    const rx = c;
    if (lx >= leftW || rx >= rightW) continue;
    let diff = 0;
    let grad = 0;
    let prevLuma = -1;
    for (let y = yStart; y < yEnd; y += yStep) {
      const li = (y * leftW + lx) * 4;
      const ri = (y * rightW + rx) * 4;
      diff +=
        Math.abs(left[li] - right[ri]) +
        Math.abs(left[li + 1] - right[ri + 1]) +
        Math.abs(left[li + 2] - right[ri + 2]);
      const luma = (left[li] + left[li + 1] + left[li + 2]) / 3;
      if (prevLuma >= 0) grad += Math.abs(luma - prevLuma);
      prevLuma = luma;
    }
    const cost = diff * 16 + grad;
    if (cost < bestCost) {
      bestCost = cost;
      bestCut = c;
    }
  }
  return bestCut;
}

function trimVerticalTail(strips: VerticalStrip[], rows: number): void {
  let rem = rows;
  while (rem > 0 && strips.length > 0) {
    const tail = strips[strips.length - 1];
    if (tail.h <= rem) {
      rem -= tail.h;
      strips.pop();
    } else {
      tail.h -= rem;
      rem = 0;
    }
  }
}

function trimVerticalHead(strips: VerticalStrip[], rows: number): void {
  let rem = rows;
  while (rem > 0 && strips.length > 0) {
    const head = strips[0];
    if (head.h <= rem) {
      rem -= head.h;
      strips.shift();
    } else {
      head.yStart += rem;
      head.h -= rem;
      rem = 0;
    }
  }
}

function trimHorizontalTail(strips: HorizontalStrip[], cols: number): void {
  let rem = cols;
  while (rem > 0 && strips.length > 0) {
    const tail = strips[strips.length - 1];
    if (tail.w <= rem) {
      rem -= tail.w;
      strips.pop();
    } else {
      tail.w -= rem;
      rem = 0;
    }
  }
}

function trimHorizontalHead(strips: HorizontalStrip[], cols: number): void {
  let rem = cols;
  while (rem > 0 && strips.length > 0) {
    const head = strips[0];
    if (head.w <= rem) {
      rem -= head.w;
      strips.shift();
    } else {
      head.xStart += rem;
      head.w -= rem;
      rem = 0;
    }
  }
}

export interface LongCaptureUiEls {
  statEl: HTMLSpanElement;
  btnStart: HTMLButtonElement;
  btnSave: HTMLButtonElement;
  btnCopy: HTMLButtonElement;
  btnVert: HTMLButtonElement;
  btnHoriz: HTMLButtonElement;
  btnAuto: HTMLButtonElement;
}

export interface LongCaptureControllerDeps {
  lukit: LukitClient;
  frameCtrl: BorderFrameController;
  getSettings: () => PluginSettings;
  getRect: () => AbsRect;
  isAlive: () => boolean;
  isHoveringHud: () => boolean;
  setHoveringHud: (v: boolean) => void;
  closeAll: () => Promise<void>;
}

export interface LongCaptureController {
  bindUi: (els: LongCaptureUiEls) => void;
  isReady: () => boolean;
  updateUi: () => void;
  setDirection: (nextDir: "vertical" | "horizontal") => void;
  toggleAutoScroll: () => void;
  begin: () => Promise<void>;
  finish: (action: "copy" | "save") => Promise<void>;
  stop: () => void;
}

export function createLongCaptureController(
  deps: LongCaptureControllerDeps
): LongCaptureController {
  let status: "ready" | "capturing" = "ready";
  let direction: "vertical" | "horizontal" = "vertical";
  let polarity: "auto" | "forward" | "backward" = "auto";
  let autoScroll = false;
  let autoPositioned = false;
  let finishing = false;
  let reachedLimit = false;
  let timer: number | null = null;
  let inFlightStep: Promise<void> | null = null;

  // 零拷贝条带存储：每帧 O(1) 裁剪/追加条带索引，彻底消除 O(N²) 全图重分配与百 MB WASM 堆膨胀
  let vStrips: VerticalStrip[] = [];
  let hStrips: HorizontalStrip[] = [];
  let stitchedW = 0;
  let stitchedH = 0;
  let lastFrameRgba: Uint8ClampedArray | null = null;
  let lastFrameW = 0;
  let lastFrameH = 0;
  let frameCount = 0;

  let ui: LongCaptureUiEls | null = null;

  function updateUi(): void {
    if (!ui) return;
    const isReady = status === "ready";
    ui.btnVert.classList.toggle("active", direction === "vertical");
    ui.btnHoriz.classList.toggle("active", direction === "horizontal");
    ui.btnStart.style.display = isReady ? "" : "none";
    ui.btnAuto.style.display = isReady ? "none" : "";
    ui.btnAuto.textContent = autoScroll ? "暂停自动滚" : "自动滚";
    ui.btnAuto.classList.toggle("active", autoScroll);
    ui.btnSave.style.display = isReady ? "none" : "";
    ui.btnCopy.style.display = isReady ? "none" : "";

    if (finishing) {
      ui.statEl.textContent = "正在生成长图...";
      return;
    }
    if (isReady) {
      const rect = deps.getRect();
      const dirName = direction === "vertical" ? "竖向" : "横向";
      ui.statEl.textContent = `长截图(${dirName}) · 就绪 ${rect.w}×${rect.h}`;
      return;
    }
    const dimText = direction === "vertical" ? `${stitchedH}px 高` : `${stitchedW}px 宽`;
    const dirTag =
      polarity === "forward"
        ? direction === "vertical"
          ? "↓"
          : "→"
        : polarity === "backward"
          ? direction === "vertical"
            ? "↑"
            : "←"
          : "";
    const suffix = reachedLimit ? " · 已达上限" : "";
    ui.statEl.textContent = `长截图${dirTag} · ${frameCount} 帧 · ${dimText}${suffix}`;
  }

  function clearBuffers(): void {
    vStrips = [];
    hStrips = [];
    lastFrameRgba = null;
    lastFrameW = 0;
    lastFrameH = 0;
    frameCount = 0;
    stitchedW = 0;
    stitchedH = 0;
    reachedLimit = false;
    polarity = "auto";
  }

  function setDirection(nextDir: "vertical" | "horizontal"): void {
    if (direction === nextDir) return;
    direction = nextDir;
    clearBuffers();
    updateUi();
  }

  function clearStepTimer(): void {
    if (timer !== null) {
      window.clearTimeout(timer);
      timer = null;
    }
  }

  async function captureAndStitchOneFrame(): Promise<void> {
    if (!deps.isAlive() || finishing || reachedLimit) return;
    try {
      const frame = await captureRegionRawRgbaAbs(deps.lukit, deps.getRect());
      if (!deps.isAlive() || finishing) return;

      if (frameCount === 0) {
        stitchedW = frame.w;
        stitchedH = frame.h;
        if (direction === "vertical") {
          vStrips = [{ rgba: frame.rgba, w: frame.w, yStart: 0, h: frame.h }];
        } else {
          hStrips = [{ rgba: frame.rgba, srcW: frame.w, h: frame.h, xStart: 0, w: frame.w }];
        }
        lastFrameRgba = frame.rgba;
        lastFrameW = frame.w;
        lastFrameH = frame.h;
        frameCount = 1;
        updateUi();
        return;
      }

      if (
        lastFrameRgba &&
        frame.w === lastFrameW &&
        frame.h === lastFrameH &&
        isFrameNearlyIdentical(lastFrameRgba, frame.rgba, frame.w, frame.h)
      ) {
        return;
      }

      const dirMode: 0 | 1 | 2 = polarity === "forward" ? 1 : polarity === "backward" ? 2 : 0;

      if (direction === "vertical" && lastFrameRgba && frame.w === stitchedW) {
        const match = await wasmFindVerticalOverlapBidirectional(
          lastFrameRgba,
          frame.w,
          lastFrameH,
          frame.rgba,
          frame.h,
          dirMode
        );
        if (
          (match.status === "forward" || match.status === "backward") &&
          match.overlap > 0 &&
          match.overlap <= frame.h - 4
        ) {
          const nextH = stitchedH + frame.h - match.overlap;
          if (nextH > MAX_LONG_DIM) {
            reachedLimit = true;
            autoScroll = false;
            updateUi();
            return;
          }
          if (match.status === "forward") {
            const bestCut = findBestVerticalSeamCut(
              lastFrameRgba,
              lastFrameH,
              frame.rgba,
              frame.h,
              frame.w,
              match.overlap
            );
            trimVerticalTail(vStrips, match.overlap - bestCut);
            const keepH = frame.h - bestCut;
            if (keepH > 0) {
              vStrips.push({ rgba: frame.rgba, w: frame.w, yStart: bestCut, h: keepH });
            }
          } else {
            const bestCut = findBestVerticalSeamCut(
              frame.rgba,
              frame.h,
              lastFrameRgba,
              lastFrameH,
              frame.w,
              match.overlap
            );
            trimVerticalHead(vStrips, bestCut);
            const keepH = frame.h - match.overlap + bestCut;
            if (keepH > 0) {
              vStrips.unshift({ rgba: frame.rgba, w: frame.w, yStart: 0, h: keepH });
            }
          }
          polarity = match.status;
          stitchedH = nextH;
          lastFrameRgba = frame.rgba;
          lastFrameW = frame.w;
          lastFrameH = frame.h;
          frameCount++;
          updateUi();
        }
      } else if (direction === "horizontal" && lastFrameRgba && frame.h === stitchedH) {
        const match = await wasmFindHorizontalOverlapBidirectional(
          lastFrameRgba,
          lastFrameW,
          frame.h,
          frame.rgba,
          frame.w,
          dirMode
        );
        if (
          (match.status === "forward" || match.status === "backward") &&
          match.overlap > 0 &&
          match.overlap <= frame.w - 4
        ) {
          const nextW = stitchedW + frame.w - match.overlap;
          if (nextW > MAX_LONG_DIM) {
            reachedLimit = true;
            autoScroll = false;
            updateUi();
            return;
          }
          if (match.status === "forward") {
            const bestCut = findBestHorizontalSeamCut(
              lastFrameRgba,
              lastFrameW,
              frame.rgba,
              frame.w,
              frame.h,
              match.overlap
            );
            trimHorizontalTail(hStrips, match.overlap - bestCut);
            const keepW = frame.w - bestCut;
            if (keepW > 0) {
              hStrips.push({ rgba: frame.rgba, srcW: frame.w, h: frame.h, xStart: bestCut, w: keepW });
            }
          } else {
            const bestCut = findBestHorizontalSeamCut(
              frame.rgba,
              frame.w,
              lastFrameRgba,
              lastFrameW,
              frame.h,
              match.overlap
            );
            trimHorizontalHead(hStrips, bestCut);
            const keepW = frame.w - match.overlap + bestCut;
            if (keepW > 0) {
              hStrips.unshift({ rgba: frame.rgba, srcW: frame.w, h: frame.h, xStart: 0, w: keepW });
            }
          }
          polarity = match.status;
          stitchedW = nextW;
          lastFrameRgba = frame.rgba;
          lastFrameW = frame.w;
          lastFrameH = frame.h;
          frameCount++;
          updateUi();
        }
      }
    } catch {
      // ignore transient frame error
    }
  }

  function composeStitchedCanvas(): HTMLCanvasElement | null {
    if (stitchedW <= 0 || stitchedH <= 0) return null;
    if (direction === "vertical" && vStrips.length === 0) return null;
    if (direction === "horizontal" && hStrips.length === 0) return null;

    const srcCanvas = document.createElement("canvas");
    srcCanvas.width = stitchedW;
    srcCanvas.height = stitchedH;
    const srcCtx = srcCanvas.getContext("2d");
    if (!srcCtx) {
      throw new Error("无法创建画布上下文");
    }

    if (direction === "vertical") {
      let dstY = 0;
      for (const s of vStrips) {
        if (s.h <= 0) continue;
        const view = new Uint8ClampedArray(
          s.rgba.buffer as ArrayBuffer,
          s.rgba.byteOffset + s.yStart * s.w * 4,
          s.h * s.w * 4
        );
        srcCtx.putImageData(new ImageData(view, s.w, s.h), 0, dstY);
        dstY += s.h;
      }
    } else {
      let dstX = 0;
      for (const s of hStrips) {
        if (s.w <= 0) continue;
        const view = new Uint8ClampedArray(
          s.rgba.buffer as ArrayBuffer,
          s.rgba.byteOffset,
          s.rgba.byteLength
        );
        srcCtx.putImageData(new ImageData(view, s.srcW, s.h), dstX - s.xStart, 0, s.xStart, 0, s.w, s.h);
        dstX += s.w;
      }
    }

    if (stitchedW <= MAX_LONG_DIM && stitchedH <= MAX_LONG_DIM) {
      return srcCanvas;
    }

    const ratio = Math.min(MAX_LONG_DIM / stitchedW, MAX_LONG_DIM / stitchedH);
    const dst = document.createElement("canvas");
    dst.width = Math.max(1, Math.round(stitchedW * ratio));
    dst.height = Math.max(1, Math.round(stitchedH * ratio));
    const dctx = dst.getContext("2d");
    if (dctx) {
      dctx.drawImage(srcCanvas, 0, 0, dst.width, dst.height);
      return dst;
    }
    return srcCanvas;
  }

  async function runStep(): Promise<void> {
    clearStepTimer();
    if (!deps.isAlive() || finishing || inFlightStep) return;

    const p = captureAndStitchOneFrame();
    inFlightStep = p;
    try {
      await p;
    } finally {
      if (inFlightStep === p) inFlightStep = null;
    }

    if (!deps.isAlive() || finishing) return;

    const settings = deps.getSettings();
    if (autoScroll && !reachedLimit) {
      const shouldScroll = !autoPositioned || !deps.isHoveringHud();
      if (shouldScroll) {
        const rect = deps.getRect();
        const centerAbsX = rect.x + Math.round(rect.w / 2);
        const centerAbsY = rect.y + Math.round(rect.h / 2);
        const moveCoords = autoPositioned ? {} : { x: centerAbsX, y: centerAbsY };
        autoPositioned = true;
        deps.setHoveringHud(false);
        try {
          if (direction === "vertical") {
            await deps.lukit.mouse.sendWheel({
              ...moveCoords,
              deltaY: settings.longScrollDeltaY,
              deltaX: 0,
            });
          } else {
            await deps.lukit.mouse.sendWheel({
              ...moveCoords,
              deltaY: 0,
              deltaX: Math.abs(settings.longScrollDeltaY),
            });
          }
        } catch {
          // ignore wheel error
        }
      }
      if (deps.isAlive() && !finishing) {
        timer = window.setTimeout(() => void runStep(), settings.longScrollIntervalMs);
      }
    } else if (!reachedLimit) {
      timer = window.setTimeout(() => void runStep(), 140);
    }
  }

  function toggleAutoScroll(): void {
    autoScroll = !autoScroll;
    if (autoScroll) {
      autoPositioned = false;
      deps.setHoveringHud(false);
    }
    updateUi();
    if (deps.isAlive() && !finishing && status === "capturing") {
      clearStepTimer();
      void runStep();
    }
  }

  async function begin(): Promise<void> {
    if (status !== "ready" || finishing) return;
    status = "capturing";
    updateUi();
    await deps.frameCtrl.transitionToRecordingBorder();
    if (deps.isAlive() && !finishing && status === "capturing") {
      void runStep();
    }
  }

  async function finish(action: "copy" | "save"): Promise<void> {
    if (finishing) return;
    finishing = true;
    clearStepTimer();
    updateUi();
    await deps.frameCtrl.closeAll();

    if (inFlightStep) {
      await inFlightStep.catch(() => {});
    }

    const settings = deps.getSettings();
    try {
      const outCanvas = composeStitchedCanvas();
      if (!outCanvas) return;
      const srcW = stitchedW;
      const srcH = stitchedH;

      // 合成到画布后立即释放原始条带 RGBA 内存，降低 PNG 编码阶段峰值占用
      vStrips = [];
      hStrips = [];
      lastFrameRgba = null;

      const dirLabel = direction === "vertical" ? "竖向" : "横向";
      const fileName = buildTimestampName(`${settings.filePrefix}_Long`, "png");

      if (action === "save") {
        const hasTwoStageSave =
          typeof deps.lukit.dialog.pickSavePath === "function" &&
          typeof deps.lukit.dialog.writeSaveTarget === "function";
        if (hasTwoStageSave) {
          const b64Promise = canvasToPngBase64(outCanvas);
          const picked = await deps.lukit.dialog.pickSavePath({
            title: "保存长截图",
            defaultName: fileName,
            filters: [{ name: "PNG 图像", extensions: ["png"] }],
          });
          if (!picked.canceled && picked.saveToken) {
            const base64 = await b64Promise;
            if (!base64 || base64.length < 32) {
              throw new Error(`长图尺寸过大（${srcW}×${srcH}），画布编码失败`);
            }
            const written = await deps.lukit.dialog.writeSaveTarget({
              saveToken: picked.saveToken,
              base64,
            });
            if (written.ok) {
              await notifyUser(
                deps.lukit,
                `${dirLabel}长截图已保存`,
                `${frameCount} 帧 · ${outCanvas.width} × ${outCanvas.height} px`,
                settings.showNotification
              );
            }
          }
        } else {
          const base64 = await canvasToPngBase64(outCanvas);
          if (!base64 || base64.length < 32) {
            throw new Error(`长图尺寸过大（${srcW}×${srcH}），画布编码失败`);
          }
          const saved = await deps.lukit.dialog.saveFile({
            title: "保存长截图",
            defaultName: fileName,
            filters: [{ name: "PNG 图像", extensions: ["png"] }],
            base64,
          });
          if (!saved.canceled && saved.path) {
            await notifyUser(
              deps.lukit,
              `${dirLabel}长截图已保存`,
              `${frameCount} 帧 · ${outCanvas.width} × ${outCanvas.height} px`,
              settings.showNotification
            );
          }
        }
      } else {
        const base64 = await canvasToPngBase64(outCanvas);
        if (!base64 || base64.length < 32) {
          throw new Error(`长图尺寸过大（${srcW}×${srcH}），画布编码失败`);
        }
        try {
          await deps.lukit.clipboard.writeImage({ base64 });
          await notifyUser(
            deps.lukit,
            `${dirLabel}长截图已复制`,
            `共拼接 ${frameCount} 帧 · ${outCanvas.width} × ${outCanvas.height} px`,
            settings.showNotification
          );
        } catch {
          await deps.lukit.clipboard.writeImageFile({ base64, fileName });
          await notifyUser(
            deps.lukit,
            `${dirLabel}长截图已复制为图片文件`,
            `共拼接 ${frameCount} 帧 · ${outCanvas.width} × ${outCanvas.height} px`,
            settings.showNotification
          );
        }
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (!(action === "save" && /cancel|取消/i.test(msg))) {
        await notifyUser(
          deps.lukit,
          action === "save" ? "长截图保存失败" : "长截图复制失败",
          msg,
          true
        );
      }
    } finally {
      clearBuffers();
      await deps.closeAll();
    }
  }

  return {
    bindUi(els) {
      ui = els;
      updateUi();
    },
    isReady: () => status === "ready",
    updateUi,
    setDirection,
    toggleAutoScroll,
    begin,
    finish,
    stop: clearStepTimer,
  };
}
