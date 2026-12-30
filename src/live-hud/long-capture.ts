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

// 平滑微步滚轮与闭环自适应步幅参数
const TARGET_SHIFT_RATIO = 0.31; // 目标位移占视口 25%~38%（保留 62%~75% 重叠带吸收吸顶/吸底栏）
const TARGET_SHIFT_MIN_PX = 64;
const TARGET_SHIFT_MAX_PX = 280;
const MIN_STRIDE_DELTA = 60;
const MAX_STRIDE_DELTA = 240;
const MAX_STRIDE_STEP_UP = 60;
const LEGACY_NOTCH_DELTA = 120; // 经典 Win32 单格滚轮兜底，绝不一次连发 -360
const MICRO_STEP_TARGET = 30; // 单步落在 25~37（24~40 区间），避免触发 Chromium 滚轮加速
const MICRO_STEP_INTERVAL_MS = 24;
const CURSOR_SETTLE_MS = 25;
const GLIDE_CAPTURE_CADENCE_MS = 85;
const MIN_STATIONARY_SETTLE_MS = 155;
const SETTLE_CAP_MIN_MS = 260;
const SETTLE_CAP_MAX_MS = 320;
const DEFAULT_SETTLE_CAP_MS = 280;
const UNMATCHED_RETRY_DELAY_MS = 90;
const UNMATCHED_COOLDOWN_MS = 120;
const MAX_CONSECUTIVE_UNMATCHED = 3;
const MAX_STATIONARY_CYCLES = 3;
const MANUAL_CAPTURE_INTERVAL_MS = 140;
const EMA_ALPHA_NORMAL = 0.35;
const EMA_ALPHA_BRAKE = 0.55;
const GAIN_MIN_PX_PER_UNIT = 0.15;
const GAIN_MAX_PX_PER_UNIT = 8.0;

export type StitchOutcome = "stitched" | "stationary" | "unmatched" | "limit";

export interface StitchFrameResult {
  outcome: StitchOutcome;
  shiftPx: number;
  overlapPx: number;
}

export interface AutoScrollStatusEvent {
  active: boolean;
  message: string | null;
  level: "info" | "warn";
}

interface RawFrameSnapshot {
  rgba: Uint8ClampedArray;
  w: number;
  h: number;
}

/** 计算与视口尺寸匹配的理想单周期滚动位移（目标 25%~38%，安全钳位在 [64, 280]px） */
export function computeTargetShiftPx(viewportDim: number): number {
  const safeCap = Math.max(24, Math.min(TARGET_SHIFT_MAX_PX, Math.round(viewportDim * 0.38)));
  const safeFloor = Math.min(TARGET_SHIFT_MIN_PX, safeCap);
  const ideal = Math.round(viewportDim * TARGET_SHIFT_RATIO);
  return Math.max(safeFloor, Math.min(safeCap, ideal));
}

/** 将总步幅拆分为平滑微步序列（25~37 单位/步），或在经典 Win32 兜底态下仅发单格 120 */
export function planWheelMicroSteps(strideDelta: number, useIntegerNotch: boolean): number[] {
  if (useIntegerNotch) {
    return [LEGACY_NOTCH_DELTA];
  }
  const total = Math.max(MIN_STRIDE_DELTA, Math.min(MAX_STRIDE_DELTA, Math.round(strideDelta)));
  const stepCount = Math.max(2, Math.round(total / MICRO_STEP_TARGET));
  const base = Math.floor(total / stepCount);
  const rem = total - base * stepCount;
  const steps: number[] = [];
  for (let i = 0; i < stepCount; i++) {
    steps.push(base + (i < rem ? 1 : 0));
  }
  return steps;
}

/** 计算避开右侧滚动条（~18px）与中间卡片悬停区的安全光标落点，必要时回退到中心点 */
export function computeSafeCursorPos(rect: AbsRect, useCenter: boolean): { x: number; y: number } {
  const centerX = rect.x + Math.round(rect.w / 2);
  const centerY = rect.y + Math.round(rect.h / 2);
  if (useCenter || rect.w < 64) {
    return { x: centerX, y: centerY };
  }
  const insetRight = Math.max(36, Math.min(56, Math.round(rect.w * 0.1)));
  const rawX = rect.x + Math.max(24, rect.w - insetRight);
  const minX = rect.x + 12;
  const maxX = Math.max(minX, rect.x + rect.w - 24);
  return {
    x: Math.max(minX, Math.min(maxX, rawX)),
    y: centerY,
  };
}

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
  onAutoScrollStatus?: (status: AutoScrollStatusEvent) => void;
}

export interface LongCaptureController {
  bindUi: (els: LongCaptureUiEls) => void;
  isReady: () => boolean;
  updateUi: () => void;
  setDirection: (nextDir: "vertical" | "horizontal") => void;
  setAutoScroll: (enabled: boolean, reason?: string) => void;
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
  let statusHint: string | null = null;

  // 闭环自适应自动滚状态
  let pxPerWheelUnit = 1.0;
  let hasCalibratedGain = false;
  let strideDelta = LEGACY_NOTCH_DELTA;
  let cursorFallbackToCenter = false;
  let hasEverMovedThisRun = false;
  let confirmedIntegerNotchApp = false;
  let useIntegerNotch = false;
  let pendingNotchProbe = false;
  let triedNotchAtThisStop = false;
  let consecutiveSubNotchZeroGlides = 0;
  let consecutiveStationaryGlides = 0;
  let consecutiveUnmatched = 0;

  // 世代令牌 + 可取消休眠 + 单飞锁，杜绝定时竞态与并发滚轮叠加
  let loopToken = 0;
  const activeSleepCancels = new Set<() => void>();
  let inFlightLoop: Promise<void> | null = null;
  let inFlightCapture: Promise<StitchFrameResult> | null = null;

  // 零拷贝条带存储：每帧 O(1) 裁剪/追加条带索引，彻底消除 O(N²) 全图重分配与百 MB WASM 堆膨胀
  let vStrips: VerticalStrip[] = [];
  let hStrips: HorizontalStrip[] = [];
  let stitchedW = 0;
  let stitchedH = 0;
  let lastFrameRgba: Uint8ClampedArray | null = null;
  let lastFrameW = 0;
  let lastFrameH = 0;
  let latestCapturedRaw: RawFrameSnapshot | null = null;
  let captureSeq = 0;
  let frameCount = 0;

  let ui: LongCaptureUiEls | null = null;

  function isTokenActive(token: number): boolean {
    return token === loopToken && deps.isAlive() && !finishing && status === "capturing";
  }

  function cancelAllSleeps(): void {
    if (activeSleepCancels.size === 0) return;
    const fns = Array.from(activeSleepCancels);
    activeSleepCancels.clear();
    for (const fn of fns) {
      fn();
    }
  }

  function sleep(ms: number, token: number): Promise<boolean> {
    if (!isTokenActive(token)) return Promise.resolve(false);
    if (ms <= 0) return Promise.resolve(true);
    return new Promise<boolean>((resolve) => {
      let settled = false;
      const done = (ok: boolean) => {
        if (settled) return;
        settled = true;
        activeSleepCancels.delete(cancel);
        resolve(ok);
      };
      const id = window.setTimeout(() => done(isTokenActive(token)), ms);
      const cancel = () => {
        window.clearTimeout(id);
        done(false);
      };
      activeSleepCancels.add(cancel);
    });
  }

  function stopLoop(): void {
    loopToken++;
    cancelAllSleeps();
  }

  function emitAutoScrollStatus(
    active: boolean,
    message: string | null,
    level: "info" | "warn" = "info"
  ): void {
    statusHint = message;
    deps.onAutoScrollStatus?.({ active, message, level });
  }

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
      ui.statEl.title = ui.statEl.textContent;
      return;
    }
    if (isReady) {
      const rect = deps.getRect();
      const dirName = direction === "vertical" ? "竖向" : "横向";
      ui.statEl.textContent = `长截图(${dirName}) · 就绪 ${rect.w}×${rect.h}`;
      ui.statEl.title = ui.statEl.textContent;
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
    if (reachedLimit) {
      ui.statEl.textContent = `长截图${dirTag} · ${frameCount} 帧 · ${dimText} · 已达上限`;
    } else if (statusHint) {
      ui.statEl.textContent = `${statusHint} · ${frameCount} 帧 · ${dimText}`;
    } else {
      ui.statEl.textContent = `长截图${dirTag} · ${frameCount} 帧 · ${dimText}`;
    }
    ui.statEl.title = ui.statEl.textContent;
  }

  function resetAutoScrollRunState(): void {
    const rect = deps.getRect();
    const viewportDim = direction === "vertical" ? rect.h : rect.w;
    const dpr = Math.max(1, Math.min(3, window.devicePixelRatio || 1));
    pxPerWheelUnit = 1.0 * dpr;
    hasCalibratedGain = false;
    const initialTarget = computeTargetShiftPx(viewportDim);
    strideDelta = Math.max(
      MIN_STRIDE_DELTA,
      Math.min(MAX_STRIDE_DELTA, Math.round(initialTarget / pxPerWheelUnit))
    );
    autoPositioned = false;
    cursorFallbackToCenter = rect.w < 64;
    hasEverMovedThisRun = false;
    useIntegerNotch = confirmedIntegerNotchApp;
    pendingNotchProbe = false;
    triedNotchAtThisStop = false;
    consecutiveSubNotchZeroGlides = 0;
    consecutiveStationaryGlides = 0;
    consecutiveUnmatched = 0;
  }

  function clearBuffers(): void {
    vStrips = [];
    hStrips = [];
    lastFrameRgba = null;
    lastFrameW = 0;
    lastFrameH = 0;
    latestCapturedRaw = null;
    frameCount = 0;
    stitchedW = 0;
    stitchedH = 0;
    reachedLimit = false;
    polarity = "auto";
    confirmedIntegerNotchApp = false;
    statusHint = null;
  }

  function setDirection(nextDir: "vertical" | "horizontal"): void {
    if (direction === nextDir) return;
    if (autoScroll) {
      autoScroll = false;
      emitAutoScrollStatus(false, null, "info");
    }
    direction = nextDir;
    clearBuffers();
    updateUi();
    if (status === "capturing" && deps.isAlive() && !finishing) {
      startLoop();
    }
  }

  function pauseAutoScrollWithHint(
    message: string | null,
    level: "info" | "warn" = "info"
  ): void {
    autoScroll = false;
    emitAutoScrollStatus(false, message, level);
    updateUi();
  }

  async function captureAndStitchOneFrame(): Promise<StitchFrameResult> {
    if (!deps.isAlive() || finishing) {
      return { outcome: "stationary", shiftPx: 0, overlapPx: 0 };
    }
    if (reachedLimit) {
      return { outcome: "limit", shiftPx: 0, overlapPx: 0 };
    }
    try {
      const frame = await captureRegionRawRgbaAbs(deps.lukit, deps.getRect());
      if (!deps.isAlive() || finishing) {
        return { outcome: "stationary", shiftPx: 0, overlapPx: 0 };
      }

      latestCapturedRaw = frame;
      captureSeq++;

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
        return { outcome: "stitched", shiftPx: 0, overlapPx: 0 };
      }

      const viewportDim = direction === "vertical" ? frame.h : frame.w;

      if (
        lastFrameRgba &&
        frame.w === lastFrameW &&
        frame.h === lastFrameH &&
        isFrameNearlyIdentical(lastFrameRgba, frame.rgba, frame.w, frame.h)
      ) {
        return { outcome: "stationary", shiftPx: 0, overlapPx: viewportDim };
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
        if (match.status === "stationary") {
          return { outcome: "stationary", shiftPx: 0, overlapPx: frame.h };
        }
        if (
          (match.status === "forward" || match.status === "backward") &&
          match.overlap > 0 &&
          match.overlap <= frame.h - 4
        ) {
          const shiftPx = frame.h - match.overlap;
          const nextH = stitchedH + shiftPx;
          if (nextH > MAX_LONG_DIM) {
            reachedLimit = true;
            if (autoScroll) {
              autoScroll = false;
              emitAutoScrollStatus(false, "已达上限", "info");
            }
            updateUi();
            return { outcome: "limit", shiftPx: 0, overlapPx: match.overlap };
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
          if (statusHint !== null) {
            emitAutoScrollStatus(autoScroll, null, "info");
          }
          updateUi();
          return { outcome: "stitched", shiftPx, overlapPx: match.overlap };
        }
        return { outcome: "unmatched", shiftPx: 0, overlapPx: 0 };
      }

      if (direction === "horizontal" && lastFrameRgba && frame.h === stitchedH) {
        const match = await wasmFindHorizontalOverlapBidirectional(
          lastFrameRgba,
          lastFrameW,
          frame.h,
          frame.rgba,
          frame.w,
          dirMode
        );
        if (match.status === "stationary") {
          return { outcome: "stationary", shiftPx: 0, overlapPx: frame.w };
        }
        if (
          (match.status === "forward" || match.status === "backward") &&
          match.overlap > 0 &&
          match.overlap <= frame.w - 4
        ) {
          const shiftPx = frame.w - match.overlap;
          const nextW = stitchedW + shiftPx;
          if (nextW > MAX_LONG_DIM) {
            reachedLimit = true;
            if (autoScroll) {
              autoScroll = false;
              emitAutoScrollStatus(false, "已达上限", "info");
            }
            updateUi();
            return { outcome: "limit", shiftPx: 0, overlapPx: match.overlap };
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
          if (statusHint !== null) {
            emitAutoScrollStatus(autoScroll, null, "info");
          }
          updateUi();
          return { outcome: "stitched", shiftPx, overlapPx: match.overlap };
        }
        return { outcome: "unmatched", shiftPx: 0, overlapPx: 0 };
      }

      return { outcome: "unmatched", shiftPx: 0, overlapPx: 0 };
    } catch {
      return { outcome: "unmatched", shiftPx: 0, overlapPx: 0 };
    }
  }

  async function captureAndStitchSingleFlight(): Promise<StitchFrameResult> {
    if (inFlightCapture) {
      return inFlightCapture;
    }
    const p = captureAndStitchOneFrame();
    inFlightCapture = p;
    try {
      return await p;
    } finally {
      if (inFlightCapture === p) inFlightCapture = null;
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

  function applyCalibratedStride(
    cycleShiftPx: number,
    sentDelta: number,
    targetShiftPx: number,
    usedNotchThisGlide: boolean
  ): void {
    if (cycleShiftPx <= 0 || sentDelta <= 0) return;
    const observedGain = Math.max(
      GAIN_MIN_PX_PER_UNIT,
      Math.min(GAIN_MAX_PX_PER_UNIT, cycleShiftPx / sentDelta)
    );
    if (!hasCalibratedGain) {
      pxPerWheelUnit = observedGain;
      hasCalibratedGain = true;
    } else {
      const alpha = cycleShiftPx > targetShiftPx * 1.35 ? EMA_ALPHA_BRAKE : EMA_ALPHA_NORMAL;
      pxPerWheelUnit = pxPerWheelUnit * (1 - alpha) + observedGain * alpha;
    }
    if (!usedNotchThisGlide) {
      const idealNext = Math.round(targetShiftPx / Math.max(GAIN_MIN_PX_PER_UNIT, pxPerWheelUnit));
      const clampedNext = Math.max(MIN_STRIDE_DELTA, Math.min(MAX_STRIDE_DELTA, idealNext));
      strideDelta =
        clampedNext > strideDelta
          ? Math.min(clampedNext, strideDelta + MAX_STRIDE_STEP_UP)
          : clampedNext;
    }
  }

  function handleStationaryGlide(usedNotchThisGlide: boolean): void {
    consecutiveStationaryGlides++;
    consecutiveUnmatched = 0;

    // 首次内侧边缘落点无位移（如居中独立滚动列未覆盖右边缘），自动回退到中心落点
    if (!hasEverMovedThisRun && !cursorFallbackToCenter) {
      cursorFallbackToCenter = true;
      autoPositioned = false;
    }

    if (!usedNotchThisGlide) {
      consecutiveSubNotchZeroGlides++;
      if (consecutiveSubNotchZeroGlides >= 2) {
        if (!hasEverMovedThisRun) {
          useIntegerNotch = true;
        } else if (!triedNotchAtThisStop) {
          pendingNotchProbe = true;
        }
      }
    } else {
      triedNotchAtThisStop = true;
    }

    const reachedEdge =
      (consecutiveStationaryGlides >= MAX_STATIONARY_CYCLES && triedNotchAtThisStop) ||
      consecutiveStationaryGlides >= MAX_STATIONARY_CYCLES + 1;
    if (reachedEdge) {
      const edgeHint = direction === "vertical" ? "已到达底部" : "已到达右侧边缘";
      pauseAutoScrollWithHint(edgeHint, "info");
    }
  }

  function handleMovedCycle(
    cycleShiftPx: number,
    sentDelta: number,
    targetShiftPx: number,
    usedNotchThisGlide: boolean
  ): void {
    if (usedNotchThisGlide && consecutiveSubNotchZeroGlides >= 2) {
      confirmedIntegerNotchApp = true;
      useIntegerNotch = true;
    }
    hasEverMovedThisRun = true;
    consecutiveStationaryGlides = 0;
    consecutiveSubNotchZeroGlides = 0;
    consecutiveUnmatched = 0;
    triedNotchAtThisStop = false;
    pendingNotchProbe = false;
    applyCalibratedStride(cycleShiftPx, sentDelta, targetShiftPx, usedNotchThisGlide);
  }

  async function runAutoScrollCycle(token: number): Promise<void> {
    if (!isTokenActive(token) || !autoScroll || reachedLimit) return;

    // 1. 确保已建立首帧基准
    if (frameCount === 0) {
      await captureAndStitchSingleFlight();
      if (!isTokenActive(token) || !autoScroll || reachedLimit) return;
      if (frameCount === 0) {
        await sleep(100, token);
        return;
      }
    }

    // 2. 光标悬停在悬浮条上时让出滚轮控制，避免与用户点击暂停/保存/复制抢鼠标
    if (autoPositioned && deps.isHoveringHud()) {
      await captureAndStitchSingleFlight();
      await sleep(MANUAL_CAPTURE_INTERVAL_MS, token);
      return;
    }

    // 3. 若上一周期刚发生未匹配，先尝试复采一帧（等待页面重绘/懒加载完成后可直接恢复，绝不盲滚）
    if (consecutiveUnmatched > 0) {
      const preRes = await captureAndStitchSingleFlight();
      if (!isTokenActive(token) || !autoScroll || reachedLimit) return;
      if (preRes.outcome === "limit") return;
      if (preRes.outcome === "stitched" && preRes.shiftPx > 0) {
        consecutiveUnmatched = 0;
        consecutiveStationaryGlides = 0;
        hasEverMovedThisRun = true;
      }
    }

    const settings = deps.getSettings();
    const verticalSign = settings.longScrollDeltaY > 0 ? 1 : -1;
    const settleCapMs = Math.max(
      SETTLE_CAP_MIN_MS,
      Math.min(SETTLE_CAP_MAX_MS, settings.longScrollIntervalMs || DEFAULT_SETTLE_CAP_MS)
    );
    const rect = deps.getRect();
    const viewportDim = direction === "vertical" ? rect.h : rect.w;
    const targetShiftPx = computeTargetShiftPx(viewportDim);

    // 4. 首次或切换落点时先定位光标并等待 25ms 让目标窗口更新悬停路由
    // 注意：宿主 input.sendWheel 在 dy===0 && dx===0 时会提前返回，需带 1 单位极微探针触发 SetCursorPos
    if (!autoPositioned) {
      const pos = computeSafeCursorPos(rect, cursorFallbackToCenter);
      autoPositioned = true;
      deps.setHoveringHud(false);
      try {
        await deps.lukit.mouse.sendWheel({
          x: pos.x,
          y: pos.y,
          deltaY: direction === "vertical" ? verticalSign : 0,
          deltaX: direction === "horizontal" ? 1 : 0,
        });
      } catch {
        // ignore cursor prime error
      }
      if (!(await sleep(CURSOR_SETTLE_MS, token))) return;
      if (!autoScroll || reachedLimit) return;
    }

    // 5. 平滑微步滑行 + 并发高频中间帧采集与停稳检测（杜绝 Chromium 惯性速度叠加）
    const usedNotchThisGlide = useIntegerNotch || pendingNotchProbe;
    pendingNotchProbe = false;
    const microSteps = planWheelMicroSteps(strideDelta, usedNotchThisGlide);

    let sentDelta = 0;
    let glideEndAt: number | null = null;
    let glideAbortedByHover = false;

    const glidePromise = (async () => {
      for (let i = 0; i < microSteps.length; i++) {
        if (!isTokenActive(token) || !autoScroll || reachedLimit) break;
        if (i > 0 && deps.isHoveringHud()) {
          glideAbortedByHover = true;
          break;
        }
        const step = microSteps[i];
        const stepStart = performance.now();
        try {
          if (direction === "vertical") {
            await deps.lukit.mouse.sendWheel({
              deltaY: verticalSign * step,
              deltaX: 0,
            });
          } else {
            await deps.lukit.mouse.sendWheel({
              deltaY: 0,
              deltaX: step,
            });
          }
          sentDelta += step;
        } catch {
          // ignore transient wheel error
        }
        if (i + 1 < microSteps.length) {
          const elapsed = performance.now() - stepStart;
          const waitMs = Math.max(0, MICRO_STEP_INTERVAL_MS - elapsed);
          if (!(await sleep(waitMs, token))) break;
        }
      }
      glideEndAt = performance.now();
    })();

    const samplerPromise = (async (): Promise<{
      cycleShiftPx: number;
      cycleHitLimit: boolean;
      lastPostOutcome: StitchOutcome;
    }> => {
      let cycleShiftPx = 0;
      let cycleHitLimit = false;
      let lastPostOutcome: StitchOutcome = "stationary";
      let postGlideSamples = 0;
      let prevPostRaw: RawFrameSnapshot | null = null;
      let prevPostSeq = -1;

      if (!(await sleep(GLIDE_CAPTURE_CADENCE_MS, token))) {
        return { cycleShiftPx, cycleHitLimit, lastPostOutcome };
      }

      while (isTokenActive(token) && autoScroll && !reachedLimit) {
        if (glideEndAt !== null && sentDelta === 0) break;

        const sampleStartedAt = performance.now();
        const isPostGlide = glideEndAt !== null && sampleStartedAt >= glideEndAt;
        const seqBefore = captureSeq;
        const res = await captureAndStitchSingleFlight();
        if (!isTokenActive(token) || !autoScroll) break;

        if (res.outcome === "limit") {
          cycleHitLimit = true;
          break;
        }
        if (res.outcome === "stitched" && res.shiftPx > 0) {
          cycleShiftPx += res.shiftPx;
        }

        if (isPostGlide && glideEndAt !== null) {
          postGlideSamples++;
          lastPostOutcome = res.outcome;
          const curSeq = captureSeq;
          const curRaw = latestCapturedRaw;
          const settledElapsed = performance.now() - glideEndAt;

          if (
            curRaw &&
            curSeq !== seqBefore &&
            prevPostRaw &&
            prevPostSeq !== curSeq &&
            prevPostRaw.w === curRaw.w &&
            prevPostRaw.h === curRaw.h &&
            isFrameNearlyIdentical(prevPostRaw.rgba, curRaw.rgba, curRaw.w, curRaw.h)
          ) {
            if (cycleShiftPx > 0 || settledElapsed >= MIN_STATIONARY_SETTLE_MS) {
              break;
            }
          }

          if (curRaw && curSeq !== seqBefore) {
            prevPostRaw = curRaw;
            prevPostSeq = curSeq;
          }

          if (
            settledElapsed >= settleCapMs &&
            (postGlideSamples >= 2 || sampleStartedAt - glideEndAt >= MIN_STATIONARY_SETTLE_MS)
          ) {
            break;
          }
        }

        const sampleElapsed = performance.now() - sampleStartedAt;
        const nextWait = Math.max(16, GLIDE_CAPTURE_CADENCE_MS - sampleElapsed);
        if (!(await sleep(nextWait, token))) break;
      }

      return { cycleShiftPx, cycleHitLimit, lastPostOutcome };
    })();

    const [, sampleResult] = await Promise.all([glidePromise, samplerPromise]);

    if (!isTokenActive(token) || !autoScroll || reachedLimit || sampleResult.cycleHitLimit) return;
    if (sentDelta <= 0) return;

    // 6. 闭环结果判定与自适应调步 / 异常恢复 / 触底自动停止
    if (sampleResult.cycleShiftPx > 0) {
      handleMovedCycle(sampleResult.cycleShiftPx, sentDelta, targetShiftPx, usedNotchThisGlide);
      return;
    }

    if (glideAbortedByHover) return;

    if (sampleResult.lastPostOutcome === "unmatched") {
      // 严禁未匹配时立刻继续滚：先等待 90ms 复采，防重绘中/旧帧干扰
      if (!(await sleep(UNMATCHED_RETRY_DELAY_MS, token))) return;
      if (!autoScroll || reachedLimit) return;

      const retry = await captureAndStitchSingleFlight();
      if (!isTokenActive(token) || !autoScroll || reachedLimit) return;
      if (retry.outcome === "limit") return;

      if (retry.outcome === "stitched" && retry.shiftPx > 0) {
        handleMovedCycle(retry.shiftPx, sentDelta, targetShiftPx, usedNotchThisGlide);
        return;
      }
      if (retry.outcome === "stationary") {
        handleStationaryGlide(usedNotchThisGlide);
        return;
      }

      // 仍未匹配：步幅减半（下限 60），连续 3 周期未匹配则自动暂停并提示 HUD
      consecutiveUnmatched++;
      strideDelta = Math.max(MIN_STRIDE_DELTA, Math.round(strideDelta * 0.5));
      if (consecutiveUnmatched >= MAX_CONSECUTIVE_UNMATCHED) {
        pauseAutoScrollWithHint("内容变化过大，已暂停自动滚动", "warn");
        return;
      }
      await sleep(UNMATCHED_COOLDOWN_MS, token);
      return;
    }

    handleStationaryGlide(usedNotchThisGlide);
  }

  async function runLoop(token: number): Promise<void> {
    while (isTokenActive(token) && !reachedLimit) {
      if (autoScroll) {
        await runAutoScrollCycle(token);
      } else {
        await captureAndStitchSingleFlight();
        if (!isTokenActive(token) || reachedLimit) return;
        if (!autoScroll) {
          await sleep(MANUAL_CAPTURE_INTERVAL_MS, token);
        }
      }
    }
  }

  function startLoop(): void {
    const myToken = ++loopToken;
    cancelAllSleeps();
    const prevLoop = inFlightLoop;
    const runner = (async () => {
      if (prevLoop) {
        await prevLoop.catch(() => {});
      }
      if (!isTokenActive(myToken)) return;
      await runLoop(myToken);
    })();
    inFlightLoop = runner;
    void runner.finally(() => {
      if (inFlightLoop === runner) inFlightLoop = null;
    });
  }

  function setAutoScroll(enabled: boolean, reason?: string): void {
    if (enabled) {
      if (status !== "capturing" || finishing || reachedLimit) return;
      const settings = deps.getSettings();
      const verticalSign = settings.longScrollDeltaY > 0 ? 1 : -1;
      autoScroll = true;
      // 启动自动滚时重置极性为自动滚方向，避免早先手动反向滚动锁死匹配方向
      polarity = direction === "vertical" && verticalSign > 0 ? "backward" : "forward";
      resetAutoScrollRunState();
      deps.setHoveringHud(false);
      emitAutoScrollStatus(true, null, "info");
      updateUi();
      if (deps.isAlive() && !finishing) {
        startLoop();
      }
      return;
    }

    pauseAutoScrollWithHint(reason ?? null, "info");
    if (deps.isAlive() && !finishing && status === "capturing" && !reachedLimit) {
      startLoop();
    }
  }

  function toggleAutoScroll(): void {
    setAutoScroll(!autoScroll);
  }

  async function begin(): Promise<void> {
    if (status !== "ready" || finishing) return;
    status = "capturing";
    updateUi();
    await deps.frameCtrl.transitionToRecordingBorder();
    if (deps.isAlive() && !finishing && status === "capturing") {
      startLoop();
    }
  }

  async function finish(action: "copy" | "save"): Promise<void> {
    if (finishing) return;
    finishing = true;
    autoScroll = false;
    stopLoop();
    updateUi();
    await deps.frameCtrl.closeAll();

    if (inFlightLoop) {
      await inFlightLoop.catch(() => {});
    }
    if (inFlightCapture) {
      await inFlightCapture.catch(() => {});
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
      latestCapturedRaw = null;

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
    setAutoScroll,
    toggleAutoScroll,
    begin,
    finish,
    stop() {
      autoScroll = false;
      stopLoop();
    },
  };
}
